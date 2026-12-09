import { createHash, randomUUID } from 'crypto';
import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import {
  CorrelationContext,
  SECURITY_AUDIT_SERVICE,
  SecurityAuditService,
} from '../../platform/audit';
import {
  IKnowledgeDocumentRepositoryPort,
  IIngestionJobRepositoryPort,
  IngestionJob,
  IngestionStatus,
  DocumentLifecycleStatus,
  KnowledgeApprovalStatus,
  IDocumentIndexingPort,
  DOCUMENT_INDEXING_PORT,
  UnauthorizedDocumentAccessException,
  DocumentSecurityRiskException,
} from '@kinergy-platform/core';
import {
  ObjectStoragePort,
  OBJECT_STORAGE_PORT,
} from '../../platform/storage/ports/object-storage.port';
import {
  KNOWLEDGE_DOCUMENT_REPOSITORY,
  INGESTION_JOB_REPOSITORY,
  DOCUMENT_CONTENT_VALIDATOR,
} from '../ai.tokens';
import { IngestionRetryPolicy, IngestionErrorCode } from './ingestion-retry.policy';
import { classifyAiException } from '../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../observability/ai-tracing.service';
import { AiActiveSpan, AiSpanLink } from '../observability/ai-tracing.types';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../observability/structured-ai-logger.service';
import { DocumentProcessingPipelineService } from './document-processing-pipeline.service';
import { DocumentContentValidatorService } from './document-content-validator.service';
import { SensitiveContentDetectorService } from './sensitive-content-detector.service';
import {
  IMalwareScannerPort,
  MALWARE_SCANNER_PORT,
  MalwareScanStatus,
} from '../ports/malware-scanner.port';

/**
 * Ingestion Orchestrator Service.
 * Manages the asynchronous lifecycle execution of IngestionJob aggregates:
 * UPLOADED -> VALIDATING -> PROCESSING -> INDEXING -> READY.
 * Handles retries with exponential backoff and jitter, crash recovery, and cooperative cancellation.
 */
@Injectable()
export class IngestionOrchestratorService {
  private readonly logger = new Logger(IngestionOrchestratorService.name);
  private readonly inFlightJobs = new Set<string>();
  private readonly jobOriginContext = new Map<
    string,
    { readonly correlationId: string; readonly traceId?: string; readonly spanId?: string }
  >();
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;

  constructor(
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly jobRepo: IIngestionJobRepositoryPort,
    @Inject(OBJECT_STORAGE_PORT)
    private readonly storagePort: ObjectStoragePort,
    @Inject(DOCUMENT_INDEXING_PORT)
    @Optional()
    private readonly indexingPort?: IDocumentIndexingPort,
    @Optional()
    private readonly pipeline?: DocumentProcessingPipelineService,
    @Optional()
    @Inject(DOCUMENT_CONTENT_VALIDATOR)
    private readonly contentValidator?: DocumentContentValidatorService,
    @Optional()
    @Inject(MALWARE_SCANNER_PORT)
    private readonly malwareScanner?: IMalwareScannerPort,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
    @Optional()
    private readonly sensitiveContentDetector?: SensitiveContentDetectorService,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
  ) {
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
  }

  /**
   * Orchestrates the complete processing pipeline for an ingestion job asynchronously.
   * Idempotent: If the job is already completed, cancelled, or currently processing, returns safely.
   */
  public async processJob(
    jobId: string,
    tenantId?: string,
    correlationId?: string,
    originTrace?: { readonly traceId: string; readonly spanId: string } | null,
  ): Promise<IngestionJob> {
    if (this.inFlightJobs.has(jobId)) {
      this.logger.debug(
        `Job '${jobId}' is already being processed by this worker. Skipping redundant invocation.`,
      );
      const existing = tenantId ? await this.jobRepo.findById(tenantId, jobId) : null;
      if (existing) return existing;
    }

    this.inFlightJobs.add(jobId);

    const priorOrigin = this.jobOriginContext.get(jobId);
    const resolvedCorrelationId =
      correlationId ??
      priorOrigin?.correlationId ??
      CorrelationContext.current()?.correlationId ??
      randomUUID();

    const validOriginTrace = this.isValidOriginTrace(originTrace)
      ? originTrace!
      : priorOrigin?.traceId && priorOrigin?.spanId
        ? { traceId: priorOrigin.traceId, spanId: priorOrigin.spanId }
        : null;

    this.rememberJobOriginContext(jobId, {
      correlationId: resolvedCorrelationId,
      traceId: validOriginTrace?.traceId,
      spanId: validOriginTrace?.spanId,
    });

    const links: AiSpanLink[] = validOriginTrace
      ? [
          {
            traceId: validOriginTrace.traceId,
            spanId: validOriginTrace.spanId,
            correlationId: resolvedCorrelationId,
          },
        ]
      : [];

    try {
      return await CorrelationContext.run(
        {
          correlationId: resolvedCorrelationId,
          requestId: resolvedCorrelationId,
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'WORKER',
        },
        () =>
          this.tracingService.startSpan(
            {
              name: 'ai.ingestion.job',
              kind: 'INTERNAL',
              parentContext: null,
              links,
              attributes: {
                component: IngestionOrchestratorService.name,
                operation: 'ingestion.job',
                'ingestion.job_id': jobId,
              },
            },
            (workerSpan) => this.executePipeline(jobId, tenantId, workerSpan),
          ),
      );
    } finally {
      this.inFlightJobs.delete(jobId);
    }
  }

  private isValidOriginTrace(
    origin?: { readonly traceId?: string; readonly spanId?: string } | null,
  ): origin is { readonly traceId: string; readonly spanId: string } {
    if (!origin?.traceId || !origin?.spanId) {
      return false;
    }
    const traceHex = /^[0-9a-f]{32}$/i;
    const spanHex = /^[0-9a-f]{16}$/i;
    if (!traceHex.test(origin.traceId) || !spanHex.test(origin.spanId)) {
      return false;
    }
    return (
      origin.traceId !== '00000000000000000000000000000000' && origin.spanId !== '0000000000000000'
    );
  }

  private rememberJobOriginContext(
    jobId: string,
    ctx: { readonly correlationId: string; readonly traceId?: string; readonly spanId?: string },
  ): void {
    if (!this.jobOriginContext.has(jobId) && this.jobOriginContext.size >= 5000) {
      const oldestKey = this.jobOriginContext.keys().next().value;
      if (oldestKey !== undefined) {
        this.jobOriginContext.delete(oldestKey);
      }
    }
    this.jobOriginContext.set(jobId, ctx);
  }

  /**
   * Pipeline execution with state checkpoints and failure recovery.
   */
  private async executePipeline(
    jobId: string,
    tenantId?: string,
    workerSpan?: AiActiveSpan,
  ): Promise<IngestionJob> {
    // 1. Fetch current job state from authoritative persistence
    let job: IngestionJob | null;

    if (tenantId) {
      job = await this.jobRepo.findById(tenantId, jobId);
    } else {
      // Background recovery without explicit caller tenant:
      // Search pending retries first, then pending uploads
      const pending = await this.jobRepo.findPendingRetries(100);
      const foundPending = pending.find((j) => j.id === jobId);
      if (foundPending) {
        job = foundPending;
      } else {
        const pendingUploads = await this.jobRepo.findPendingUploads(100);
        job = pendingUploads.find((j) => j.id === jobId) ?? null;
      }
    }

    if (!job) {
      this.logger.warn(`Ingestion job '${jobId}' not found for execution.`);
      throw new Error(`Ingestion job '${jobId}' not found.`);
    }

    // Authoritative tenant derived strictly from the persisted IngestionJob record
    const authoritativeTenantId = job.tenantId;

    // Fail-closed verification: If caller provided a mismatched tenantId, reject immediately (Anti-BOLA / payload tampering)
    if (tenantId && tenantId.trim() !== authoritativeTenantId) {
      this.logger.error(
        `[SECURITY] Tenant mismatch detected for job '${jobId}'. Supplied: '${tenantId}', Authoritative: '${authoritativeTenantId}'.`,
      );
      throw new UnauthorizedDocumentAccessException(
        `Cross-tenant job execution rejected for job '${jobId}'.`,
      );
    }

    const tId = authoritativeTenantId;

    // 2. Terminal state check (Idempotency)
    if (job.isTerminal()) {
      this.logger.debug(
        `Job '${jobId}' is already in terminal state '${job.status}'. Skipping execution.`,
      );
      return job;
    }

    const jobStartPerf = performance.now();
    let stageStartPerf = jobStartPerf;
    if (job.attemptCount === 1) {
      this.metricsService.recordIngestionQueueWait(
        tenantId ? 'IMMEDIATE' : 'RECOVERY_POLL',
        Math.max(0, Date.now() - job.createdAt.getTime()),
      );
    }
    const attemptId = `${job.id}:attempt:${job.attemptCount}`;
    workerSpan?.setAttribute('ingestion.job_id', job.id);
    workerSpan?.setAttribute('ingestion.document_id', job.documentId);
    workerSpan?.setAttribute('ingestion.version_id', job.documentVersionId);
    workerSpan?.setAttribute('ingestion.stage', job.status);
    workerSpan?.setAttribute('ingestion.attempt', job.attemptCount);
    workerSpan?.setAttribute('ingestion.attempt_id', attemptId);
    if (job.attemptCount > 1) {
      this.structuredLogger.info({
        event: 'ai.ingestion.retry_started',
        component: 'IngestionOrchestratorService',
        operation: 'ingestion_worker',
        stage: job.status,
        attempt: job.attemptCount,
        attemptId,
        ingestionJobId: job.id,
        documentId: job.documentId,
        documentVersionId: job.documentVersionId,
        errorCode: job.lastErrorCode ?? undefined,
      });
    }
    this.structuredLogger.info({
      event: 'ai.ingestion.started',
      component: IngestionOrchestratorService.name,
      operation: 'ingestion.job',
      stage: job.status,
      attempt: job.attemptCount,
      attemptId,
      ingestionJobId: job.id,
      documentId: job.documentId,
      documentVersionId: job.documentVersionId,
    });

    try {
      // =========================================================================
      // Stage 1: VALIDATING
      // =========================================================================
      job = await this.checkCancellationOrRefresh(tId, jobId, job);
      if (job.status === IngestionStatus.CANCELLED) {
        workerSpan?.setOutcome('CANCELLED');
        return job;
      }

      if (job.status === IngestionStatus.UPLOADED) {
        job.startValidation();
        job = await this.jobRepo.save(job);
        workerSpan?.setAttribute('ingestion.attempt', job.attemptCount);
        this.logger.log(
          `Job '${jobId}' transitioned to VALIDATING (attempt ${job.attemptCount}/${job.maxAttempts}).`,
        );
      }

      const validationStage = await this.tracingService.startSpan(
        {
          name: 'ai.ingestion.validate',
          kind: 'INTERNAL',
          attributes: {
            component: IngestionOrchestratorService.name,
            operation: 'ingestion.validate',
            'ingestion.stage': 'VALIDATING',
            'ingestion.attempt': job.attemptCount,
          },
        },
        async () => {
          // Authoritative ownership & state validation: Verify document and version exist in DB under same tenant
          const document = await this.documentRepo.findById(tId, job!.documentId);
          if (!document || document.isDeleted()) {
            throw new Error(
              `Referenced document '${job!.documentId}' does not exist or was deleted.`,
            );
          }

          // Invariant: Verify parent document tenant matches job tenant
          if (document.tenantId !== tId) {
            throw new UnauthorizedDocumentAccessException(
              `Document tenant '${document.tenantId}' does not match job tenant '${tId}'.`,
            );
          }

          const version = document.getVersionById(job!.documentVersionId);
          if (!version) {
            throw new Error(
              `Referenced document version '${job!.documentVersionId}' does not exist.`,
            );
          }

          // Verify file exists in object storage
          const fileExists = await this.storagePort.exists(tId, version.storageKey);
          if (!fileExists) {
            throw new Error(
              `Storage object '${version.storageKey}' was not found in storage repository.`,
            );
          }

          // =========================================================================
          // Stage 2: PROCESSING
          // =========================================================================
          job = await this.checkCancellationOrRefresh(tId, jobId, job!);
          if (job.status === IngestionStatus.CANCELLED) {
            return { cancelled: true as const, version, refreshedDoc: document };
          }

          // Authoritative checkpoint: Re-validate document state prior to text extraction and chunk persistence
          const docProcessing = await this.documentRepo.findById(tId, job.documentId);
          if (!docProcessing || docProcessing.isDeleted()) {
            throw new Error(
              `Referenced document '${job.documentId}' does not exist or was deleted.`,
            );
          }
          if (docProcessing.tenantId !== tId) {
            throw new UnauthorizedDocumentAccessException(
              `Document tenant '${docProcessing.tenantId}' does not match job tenant '${tId}'.`,
            );
          }

          // In PROCESSING stage: verify file is accessible, matches checksum, and passes security validation
          const streamMeta = await this.storagePort.download(tId, version.storageKey);
          if (!streamMeta || !streamMeta.data) {
            throw new Error(
              `Failed to read content stream for storage key '${version.storageKey}'.`,
            );
          }

          const buffer = await this.readStreamToBuffer(streamMeta.data);

          // Checksum integrity verification: Ensure stored file exactly matches authoritative version hash
          const actualHash = createHash('sha256').update(buffer).digest('hex');
          if (version.checksum && actualHash.toLowerCase() !== version.checksum.toLowerCase()) {
            this.logger.error(
              `[SECURITY] Checksum mismatch on doc '${job.documentId}' v'${version.id}': expected '${version.checksum}', computed '${actualHash}'.`,
            );
            throw new Error(
              `Document checksum validation failed against stored object: expected ${version.checksum}, actual ${actualHash}`,
            );
          }

          // Content & structural format validation
          if (this.contentValidator) {
            this.contentValidator.validate({
              buffer,
              originalFileName: version.originalFileName,
              declaredMimeType: version.mimeType,
            });
          }

          // Malware scanning and threat defense
          if (this.malwareScanner) {
            const scan = await this.malwareScanner.scanBuffer(buffer, {
              versionId: version.id,
              checksum: version.checksum,
            });

            if (
              scan.status === MalwareScanStatus.INFECTED ||
              scan.status === MalwareScanStatus.SUSPICIOUS
            ) {
              this.logger.warn(
                `[SECURITY] Malware detected in document '${job.documentId}' v'${version.id}': ${scan.threatFound}. Quarantining document.`,
              );
              docProcessing.softDelete('SYSTEM_MALWARE_QUARANTINE');
              await this.documentRepo.save(docProcessing);
              throw new DocumentSecurityRiskException(
                `Document quarantined due to detected malware threat: ${scan.threatFound ?? 'suspicious payload'}`,
              );
            }

            if (
              scan.status === MalwareScanStatus.UNSCANNABLE ||
              scan.status === MalwareScanStatus.ERROR
            ) {
              this.logger.warn(
                `[SECURITY] Malware scanner failed closed for document '${job.documentId}': ${scan.status}.`,
              );
              throw new DocumentSecurityRiskException(
                `Malware scanner failed closed: file is unscannable or scanner daemon error.`,
              );
            }
          }

          // Re-verify document state after security evaluation
          const refreshedDoc = await this.documentRepo.findById(tId, job.documentId);
          if (!refreshedDoc || refreshedDoc.isDeleted()) {
            throw new Error(
              `Referenced document '${job.documentId}' does not exist or was deleted.`,
            );
          }

          return { cancelled: false as const, version, buffer, refreshedDoc };
        },
      );

      if (validationStage.cancelled) {
        workerSpan?.setOutcome('CANCELLED');
        return job;
      }

      const { version, buffer, refreshedDoc } = validationStage;

      if (job.status === IngestionStatus.VALIDATING) {
        this.structuredLogger.info({
          event: 'ai.ingestion.stage_completed',
          component: IngestionOrchestratorService.name,
          operation: 'ingestion.validate',
          stage: 'VALIDATING',
          status: 'SUCCESS',
          attempt: job.attemptCount,
          durationMs: performance.now() - stageStartPerf,
        });
        stageStartPerf = performance.now();
        job.startProcessing();
        job = await this.jobRepo.save(job);
        this.logger.log(`Job '${jobId}' transitioned to PROCESSING.`);
      }

      // Execute document processing pipeline (extraction, normalization, language detection, chunking, persistence)
      await this.tracingService.startSpan(
        {
          name: 'ai.ingestion.process',
          kind: 'INTERNAL',
          attributes: {
            component: IngestionOrchestratorService.name,
            operation: 'ingestion.process',
            'ingestion.stage': 'PROCESSING',
            'ingestion.attempt': job.attemptCount,
          },
        },
        async () => {
          if (this.pipeline) {
            await this.checkCancellationOrRefresh(tId, jobId, job!);

            const docIdForCancellation = job!.documentId;
            await this.pipeline.processDocument({
              tenantId: tId,
              documentId: job!.documentId,
              versionId: job!.documentVersionId,
              versionNumber: version.versionNumber,
              mimeType: version.mimeType,
              buffer: buffer!,
              isCancelled: async () => {
                const [refreshed, latestDoc] = await Promise.all([
                  this.jobRepo.findById(tId, jobId),
                  this.documentRepo.findById(tId, docIdForCancellation),
                ]);
                return (
                  refreshed?.status === IngestionStatus.CANCELLED ||
                  !latestDoc ||
                  latestDoc.isDeleted() ||
                  latestDoc.lifecycleStatus !== DocumentLifecycleStatus.ACTIVE ||
                  latestDoc.approvalStatus === KnowledgeApprovalStatus.QUARANTINED ||
                  latestDoc.approvalStatus === KnowledgeApprovalStatus.REJECTED
                );
              },
              screenExtractedContent: async (extractedText: string) => {
                await this.screenAndPersistApproval(
                  tId,
                  docIdForCancellation,
                  version.originalFileName,
                  extractedText,
                  CorrelationContext.current()?.correlationId ?? randomUUID(),
                );
              },
            });
          } else if (
            refreshedDoc.approvalStatus === KnowledgeApprovalStatus.PENDING_CLASSIFICATION
          ) {
            // When DocumentProcessingPipelineService is omitted (e.g. isolated orchestrator test harnesses),
            // still enforce category/classification & metadata screening before allowing retrieval readiness.
            const detector = this.sensitiveContentDetector ?? new SensitiveContentDetectorService();
            const scopeCheck = detector.validateCategoryAndClassification(
              refreshedDoc.category,
              refreshedDoc.dataClassification,
            );
            if (!scopeCheck.valid) {
              refreshedDoc.quarantine(scopeCheck.reasonCode!);
              await this.documentRepo.save(refreshedDoc);
              throw new DocumentSecurityRiskException(
                `Document quarantined by scope policy: ${scopeCheck.reasonCode}`,
              );
            }
            refreshedDoc.approveForRag(null);
            await this.documentRepo.save(refreshedDoc);
          }
        },
      );

      // =========================================================================
      // Stage 3: INDEXING
      // =========================================================================
      job = await this.checkCancellationOrRefresh(tId, jobId, job);
      if (job.status === IngestionStatus.CANCELLED) {
        this.metricsService.recordIngestionJobEvent('CANCELLED', performance.now() - jobStartPerf);
        workerSpan?.setOutcome('CANCELLED');
        return job;
      }

      // Authoritative checkpoint: Re-validate document state prior to vector generation and persistence
      const docIndexing = await this.documentRepo.findById(tId, job.documentId);
      if (!docIndexing || docIndexing.isDeleted()) {
        throw new Error(`Referenced document '${job.documentId}' does not exist or was deleted.`);
      }
      if (docIndexing.tenantId !== tId) {
        throw new UnauthorizedDocumentAccessException(
          `Document tenant '${docIndexing.tenantId}' does not match job tenant '${tId}'.`,
        );
      }

      if (job.status === IngestionStatus.PROCESSING) {
        const processingStageDurationMs = performance.now() - stageStartPerf;
        this.metricsService.recordIngestionStageDuration({
          stage: 'PROCESSING',
          outcome: 'SUCCESS',
          durationMs: processingStageDurationMs,
        });
        this.structuredLogger.info({
          event: 'ai.ingestion.stage_completed',
          component: IngestionOrchestratorService.name,
          operation: 'ingestion.process',
          stage: 'PROCESSING',
          status: 'SUCCESS',
          attempt: job.attemptCount,
          durationMs: processingStageDurationMs,
        });
        stageStartPerf = performance.now();
        job.startIndexing();
        job = await this.jobRepo.save(job);
        this.logger.log(`Job '${jobId}' transitioned to INDEXING.`);
      }

      // Invoke downstream indexing port
      if (this.indexingPort) {
        await this.tracingService.startSpan(
          {
            name: 'ai.ingestion.index',
            kind: 'INTERNAL',
            attributes: {
              component: IngestionOrchestratorService.name,
              operation: 'ingestion.index',
              'ingestion.stage': 'INDEXING',
              'ingestion.attempt': job.attemptCount,
            },
          },
          () =>
            this.indexingPort!.indexDocument({
              tenantId: tId,
              documentId: job!.documentId,
              versionId: job!.documentVersionId,
              versionNumber: version.versionNumber,
              mimeType: version.mimeType,
              storageKey: version.storageKey,
            }),
        );
      }

      // =========================================================================
      // Stage 4: READY
      // =========================================================================
      job = await this.checkCancellationOrRefresh(tId, jobId, job);
      if (job.status === IngestionStatus.CANCELLED) {
        this.metricsService.recordIngestionJobEvent('CANCELLED', performance.now() - jobStartPerf);
        workerSpan?.setOutcome('CANCELLED');
        return job;
      }

      await this.tracingService.startSpan(
        {
          name: 'ai.ingestion.publish',
          kind: 'INTERNAL',
          attributes: {
            component: IngestionOrchestratorService.name,
            operation: 'ingestion.publish',
            'ingestion.stage': 'READY',
            'ingestion.attempt': job!.attemptCount,
          },
        },
        async () => {
          // Final state check: Ensure document was not deleted or archived during vector indexing
          const docReady = await this.documentRepo.findById(tId, job!.documentId);
          if (!docReady || docReady.isDeleted() || !docReady.isEligibleForRetrieval()) {
            throw new Error(
              `Referenced document '${job!.documentId}' is no longer eligible for activation (deleted or archived).`,
            );
          }

          // Atomically promote this fully indexed version to ACTIVE for retrieval
          if (docReady.activeVersionId !== version.id) {
            docReady.activateVersion(version.id);
            await this.documentRepo.save(docReady);
          }

          if (job!.status === IngestionStatus.INDEXING) {
            const indexingStageDurationMs = performance.now() - stageStartPerf;
            this.metricsService.recordIngestionStageDuration({
              stage: 'INDEXING',
              outcome: 'SUCCESS',
              durationMs: indexingStageDurationMs,
            });
            this.structuredLogger.info({
              event: 'ai.ingestion.stage_completed',
              component: IngestionOrchestratorService.name,
              operation: 'ingestion.index',
              stage: 'INDEXING',
              status: 'SUCCESS',
              attempt: job!.attemptCount,
              durationMs: indexingStageDurationMs,
            });
            job!.markReady();
            job = await this.jobRepo.save(job!);
            const totalDurationMs = performance.now() - jobStartPerf;
            this.logger.log(`Job '${jobId}' successfully completed: READY.`);

            this.metricsService.recordIngestionJobEvent('READY', totalDurationMs);
            this.metricsService.recordDocumentIndexed('READY');
            if (job!.attemptCount > 1) {
              this.structuredLogger.info({
                event: 'ai.ingestion.retry_completed',
                component: 'IngestionOrchestratorService',
                operation: 'ingestion_worker',
                stage: 'READY',
                status: 'SUCCESS',
                attempt: job!.attemptCount,
                attemptId,
                ingestionJobId: job!.id,
                documentId: job!.documentId,
                documentVersionId: job!.documentVersionId,
                durationMs: totalDurationMs,
              });
            }

            this.structuredLogger.info({
              event: 'ai.ingestion.completed',
              component: IngestionOrchestratorService.name,
              operation: 'ingestion.job',
              stage: 'READY',
              status: 'SUCCESS',
              attempt: job!.attemptCount,
              attemptId,
              ingestionJobId: job!.id,
              documentId: job!.documentId,
              documentVersionId: job!.documentVersionId,
              durationMs: totalDurationMs,
            });
            this.jobOriginContext.delete(job!.id);

            workerSpan?.setAttribute('ingestion.stage', 'READY');
            workerSpan?.setAttribute('ingestion.is_terminal', true);
            workerSpan?.setOutcome('SUCCESS');

            await this.safeRecordWorkerAudit({
              tenantId: authoritativeTenantId,
              documentId: job!.documentId,
              eventType: 'DOCUMENT_REPROCESSING_COMPLETED',
              outcome: 'SUCCESS',
              reasonCode: 'OK',
              processingStage: 'READY',
              attemptNumber: job!.attemptCount,
            });
          }
        },
      );

      return job;
    } catch (error: unknown) {
      return await this.handlePipelineFailure(tId, jobId, job, error, jobStartPerf, workerSpan);
    }
  }

  /**
   * Cooperative cancellation check: Refreshes job from database to detect out-of-band user cancellation.
   */
  private async checkCancellationOrRefresh(
    tenantId: string,
    jobId: string,
    inMemoryJob: IngestionJob,
  ): Promise<IngestionJob> {
    const refreshed = await this.jobRepo.findById(tenantId, jobId);
    if (!refreshed) return inMemoryJob;

    if (refreshed.status === IngestionStatus.CANCELLED) {
      this.logger.log(
        `Job '${jobId}' was cancelled cooperatively. Aborting further execution stages.`,
      );
      return refreshed;
    }

    return inMemoryJob;
  }

  /**
   * Resilient failure handling:
   * - Never overwrites a CANCELLED job.
   * - Classifies error into retryable vs non-retryable.
   * - Retries with exponential backoff if retryable and attempts remain.
   * - Fails permanently if non-retryable or max attempts exhausted.
   * - STRICT INVARIANT: Source document and version are NEVER touched or deleted on failure.
   */
  private async handlePipelineFailure(
    tenantId: string,
    jobId: string,
    currentJob: IngestionJob,
    error: unknown,
    jobStartPerf = performance.now(),
    workerSpan?: AiActiveSpan,
  ): Promise<IngestionJob> {
    const durationMs = performance.now() - jobStartPerf;
    // 1. Check if job was cancelled in the database during processing
    const refreshed = await this.jobRepo.findById(tenantId, jobId);
    if (refreshed && refreshed.status === IngestionStatus.CANCELLED) {
      this.logger.log(
        `Job '${jobId}' was cancelled during step execution. Preserving CANCELLED state.`,
      );
      workerSpan?.setAttribute('ingestion.is_terminal', true);
      workerSpan?.setOutcome('CANCELLED');
      this.metricsService.recordIngestionJobEvent('CANCELLED', durationMs);
      this.structuredLogger.warn({
        event: 'ai.ingestion.failed',
        component: IngestionOrchestratorService.name,
        operation: 'ingestion.job',
        stage: currentJob.status,
        status: 'CANCELLED',
        attempt: currentJob.attemptCount,
        isTerminal: true,
        durationMs,
        errorCategory: 'CANCELLED',
        errorCode: IngestionErrorCode.CANCELLED_BY_USER,
      });
      return refreshed;
    }

    const classification = IngestionRetryPolicy.classifyError(error);
    const classified = classifyAiException(error);

    // 2. Retryable failure handling
    if (classification.isRetryable && currentJob.attemptCount < currentJob.maxAttempts) {
      const failedAttempt = currentJob.attemptCount;
      const nextRetryAt = IngestionRetryPolicy.computeNextRetryAt(failedAttempt);

      // In our domain model, retry() transitions FAILED -> VALIDATING.
      // We first fail this attempt with transient error, then mark retry with nextRetryAt
      currentJob.fail(classification.code, classification.message);
      currentJob.retry(nextRetryAt);

      const saved = await this.jobRepo.save(currentJob);
      this.logger.warn(
        `Job '${jobId}' transient failure (${classification.code}). Scheduled retry ${saved.attemptCount}/${saved.maxAttempts} for ${nextRetryAt.toISOString()}.`,
      );
      const failureStage = this.resolveFailureStage(currentJob.status, error);
      const scheduledAttemptId = `${currentJob.id}:attempt:${saved.attemptCount}`;
      workerSpan?.setAttribute('ingestion.job_id', currentJob.id);
      workerSpan?.setAttribute('ingestion.document_id', currentJob.documentId);
      workerSpan?.setAttribute('ingestion.version_id', currentJob.documentVersionId);
      workerSpan?.setAttribute('ingestion.stage', failureStage);
      workerSpan?.setAttribute('ingestion.attempt', failedAttempt);
      workerSpan?.setAttribute('ingestion.attempt_id', `${currentJob.id}:attempt:${failedAttempt}`);
      workerSpan?.setAttribute('ingestion.is_terminal', false);
      workerSpan?.recordSafeException(error);
      this.structuredLogger.warn({
        event: 'ai.ingestion.retry_scheduled',
        component: IngestionOrchestratorService.name,
        operation: 'ingestion.job',
        stage: failureStage,
        status: 'RETRY_SCHEDULED',
        attempt: saved.attemptCount,
        attemptId: scheduledAttemptId,
        ingestionJobId: currentJob.id,
        documentId: currentJob.documentId,
        documentVersionId: currentJob.documentVersionId,
        isTerminal: false,
        durationMs,
        errorCategory: classified.errorCategory,
        errorCode: classification.code,
      });
      this.metricsService.recordIngestionStageFailure({
        stage: failureStage,
        errorCategory: classified.errorCategory,
      });
      this.metricsService.recordIngestionRetry({
        stage: failureStage,
        errorCategory: classified.errorCategory,
      });
      this.metricsService.recordIngestionFailure({
        stage: failureStage,
        errorCategory: classified.errorCategory,
        errorCode: classification.code,
        isTerminal: false,
      });
      return saved;
    }

    // 3. Permanent failure or retry exhaustion
    const finalCode =
      currentJob.attemptCount >= currentJob.maxAttempts && classification.isRetryable
        ? IngestionErrorCode.MAX_ATTEMPTS_EXCEEDED
        : classification.code;

    const finalMessage =
      currentJob.attemptCount >= currentJob.maxAttempts && classification.isRetryable
        ? `Exceeded maximum retry attempts (${currentJob.maxAttempts}). Last error: ${classification.message}`
        : classification.message;

    const failureStage = this.resolveFailureStage(currentJob.status, error);
    currentJob.fail(finalCode, finalMessage);
    const failedJob = await this.jobRepo.save(currentJob);
    this.metricsService.recordIngestionJobEvent('FAILED', durationMs);

    const terminalAttemptId = `${currentJob.id}:attempt:${currentJob.attemptCount}`;
    workerSpan?.setAttribute('ingestion.job_id', currentJob.id);
    workerSpan?.setAttribute('ingestion.document_id', currentJob.documentId);
    workerSpan?.setAttribute('ingestion.version_id', currentJob.documentVersionId);
    workerSpan?.setAttribute('ingestion.stage', failureStage);
    workerSpan?.setAttribute('ingestion.attempt', currentJob.attemptCount);
    workerSpan?.setAttribute('ingestion.attempt_id', terminalAttemptId);
    workerSpan?.setAttribute('ingestion.is_terminal', true);
    workerSpan?.recordSafeException(error);

    this.structuredLogger.error({
      event: 'ai.ingestion.failed',
      component: IngestionOrchestratorService.name,
      operation: 'ingestion.job',
      stage: failureStage,
      status: 'FAILED',
      attempt: currentJob.attemptCount,
      attemptId: terminalAttemptId,
      ingestionJobId: currentJob.id,
      documentId: currentJob.documentId,
      documentVersionId: currentJob.documentVersionId,
      isTerminal: true,
      durationMs,
      errorCategory: classified.errorCategory,
      errorCode: finalCode,
    });
    this.metricsService.recordIngestionStageFailure({
      stage: failureStage,
      errorCategory: classified.errorCategory,
    });
    if (classification.isRetryable) {
      this.structuredLogger.warn({
        event: 'ai.ingestion.retry_exhausted',
        component: 'IngestionOrchestratorService',
        operation: 'ingestion_worker',
        stage: failureStage,
        status: 'FAILED',
        attempt: currentJob.attemptCount,
        attemptId: terminalAttemptId,
        ingestionJobId: currentJob.id,
        documentId: currentJob.documentId,
        documentVersionId: currentJob.documentVersionId,
        isTerminal: true,
        errorCategory: classified.errorCategory,
        errorCode: finalCode,
      });
    }
    this.jobOriginContext.delete(currentJob.id);
    this.metricsService.recordIngestionFailure({
      stage: failureStage,
      errorCategory: classified.errorCategory,
      errorCode: finalCode,
      isTerminal: true,
    });

    await this.safeRecordWorkerAudit({
      tenantId,
      documentId: currentJob.documentId,
      eventType: 'DOCUMENT_REPROCESSING_FAILED',
      outcome: 'FAILED',
      reasonCode: finalCode,
      processingStage: currentJob.status,
      attemptNumber: currentJob.attemptCount,
      safeErrorCode: finalCode,
    });

    this.logger.error(
      `Job '${jobId}' permanently FAILED [${finalCode}]: ${finalMessage}. Source document preserved intact.`,
    );

    return failedJob;
  }

  private resolveFailureStage(jobStatus: IngestionStatus, error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (name.includes('DocumentExtraction') || msg.includes('extract') || msg.includes('parse')) {
      return 'PARSING';
    }
    if (name.includes('Chunk') || msg.includes('chunk')) {
      return 'CHUNKING';
    }
    if (
      name.includes('Embedding') ||
      msg.includes('embedding') ||
      msg.includes('vector dimension')
    ) {
      return 'EMBEDDING';
    }
    if (
      name.includes('Persistence') ||
      name.includes('Transaction') ||
      msg.includes('prisma') ||
      msg.includes('persist') ||
      msg.includes('database')
    ) {
      return 'PERSISTENCE';
    }
    return jobStatus;
  }

  private async safeRecordWorkerAudit(params: {
    tenantId: string;
    documentId: string;
    eventType: 'DOCUMENT_REPROCESSING_COMPLETED' | 'DOCUMENT_REPROCESSING_FAILED';
    outcome: 'SUCCESS' | 'FAILED';
    reasonCode: string;
    processingStage: string;
    attemptNumber: number;
    safeErrorCode?: string;
  }): Promise<void> {
    if (!this.auditService) {
      return;
    }
    try {
      await this.auditService.recordIndependent({
        eventType: params.eventType,
        category: 'ADMIN_PROCESSING',
        actor: {
          actorType: 'WORKER',
          actorId: 'IngestionOrchestratorService',
          tenantId: params.tenantId,
        },
        tenantId: params.tenantId,
        resourceType: 'KnowledgeDocument',
        resourceId: params.documentId,
        outcome: params.outcome,
        reasonCode: params.reasonCode,
        sourceChannel: 'WORKER',
        metadata: {
          processingStage: params.processingStage,
          attemptNumber: params.attemptNumber,
          ...(params.safeErrorCode ? { safeErrorCode: params.safeErrorCode } : {}),
        },
      });
    } catch {
      // Never leak audit details or mask pipeline state on secondary audit failure
    }
  }

  /**
   * Explicitly retries a failed ingestion job.
   */
  public async retryJob(tenantId: string, jobId: string): Promise<IngestionJob> {
    const job = await this.jobRepo.findById(tenantId, jobId);
    if (!job) {
      throw new Error(`Ingestion job '${jobId}' not found.`);
    }

    job.retry();
    const saved = await this.jobRepo.save(job);

    // Asynchronously trigger execution
    const propagatedCorrelationId = CorrelationContext.current()?.correlationId;
    setImmediate(() => {
      this.processJob(saved.id, tenantId, propagatedCorrelationId).catch((err) => {
        this.logger.error(`Background retry execution failed for job '${saved.id}': ${err}`);
      });
    });

    return saved;
  }

  /**
   * Helper to convert an incoming NodeJS readable stream into an in-memory Uint8Array/Buffer.
   */
  private async readStreamToBuffer(stream: unknown): Promise<Buffer> {
    if (Buffer.isBuffer(stream)) {
      return stream;
    }
    const chunks: Buffer[] = [];
    return new Promise<Buffer>((resolve, reject) => {
      const s = stream as { on?: (event: string, listener: (...args: unknown[]) => void) => void };
      if (!s || typeof s.on !== 'function') {
        resolve(Buffer.from([]));
        return;
      }
      s.on('data', (chunk: unknown) => {
        if (Buffer.isBuffer(chunk)) {
          chunks.push(chunk);
        } else if (chunk instanceof Uint8Array) {
          chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } else if (typeof chunk === 'string') {
          chunks.push(Buffer.from(chunk));
        }
      });
      s.on('end', () => resolve(Buffer.concat(chunks)));
      s.on('error', (err: unknown) => reject(err));
    });
  }

  /**
   * Explicitly cancels an active ingestion job.
   */
  public async cancelJob(tenantId: string, jobId: string, reason?: string): Promise<IngestionJob> {
    const job = await this.jobRepo.findById(tenantId, jobId);
    if (!job) {
      throw new Error(`Ingestion job '${jobId}' not found.`);
    }

    job.cancel(reason);
    return await this.jobRepo.save(job);
  }

  /**
   * Screens extracted text before chunking/embedding persistence (AI-10.9-04).
   * Fails closed on prohibited content, mixed operational+clinical content, ambiguity, or errors.
   */
  private async screenAndPersistApproval(
    tenantId: string,
    documentId: string,
    originalFileName: string,
    extractedText: string,
    correlationId: string,
  ): Promise<void> {
    const doc = await this.documentRepo.findById(tenantId, documentId);
    if (!doc || doc.isDeleted()) {
      throw new Error(`Referenced document '${documentId}' does not exist or was deleted.`);
    }

    const detector = this.sensitiveContentDetector ?? new SensitiveContentDetectorService();
    const result = await detector.screenContent({
      tenantId,
      documentId,
      title: doc.title,
      description: doc.description,
      originalFileName,
      category: doc.category,
      dataClassification: doc.dataClassification,
      extractedText,
    });

    if (result.outcome === 'APPROVED') {
      if (doc.approvalStatus !== KnowledgeApprovalStatus.APPROVED_FOR_RAG) {
        doc.approveForRag(null);
        await this.documentRepo.save(doc);
      }

      if (this.auditService) {
        await this.auditService.recordIndependent({
          eventType: 'DOCUMENT_SCOPE_APPROVED',
          category: 'DOCUMENT_LIFECYCLE',
          tenantId,
          resourceType: 'KnowledgeDocument',
          resourceId: documentId,
          outcome: 'SUCCESS',
          reasonCode: result.reasonCode,
          correlationId,
          sourceChannel: 'WORKER',
          metadata: {
            category: doc.category,
            dataClassification: doc.dataClassification,
            durationMs: result.durationMs,
          },
        });
      }
      return;
    }

    if (result.outcome === 'REVIEW_REQUIRED') {
      doc.markPendingReview(result.reasonCode);
      await this.documentRepo.save(doc);

      if (this.auditService) {
        await this.auditService.recordIndependent({
          eventType: 'DOCUMENT_QUARANTINED',
          category: 'DOCUMENT_LIFECYCLE',
          tenantId,
          resourceType: 'KnowledgeDocument',
          resourceId: documentId,
          outcome: 'REJECTED',
          reasonCode: result.reasonCode,
          correlationId,
          sourceChannel: 'WORKER',
          metadata: {
            approvalStatus: KnowledgeApprovalStatus.PENDING_REVIEW,
            signalCount: result.detectedSignals.length,
            durationMs: result.durationMs,
          },
        });
      }

      throw new DocumentSecurityRiskException(
        `Document flagged for human privacy scope review before indexing: ${result.reasonCode}`,
      );
    }

    // QUARANTINED | REJECTED | SCREENING_FAILED -> fail closed
    doc.quarantine(result.reasonCode);
    await this.documentRepo.save(doc);

    if (this.auditService) {
      await this.auditService.recordIndependent({
        eventType: 'DOCUMENT_SENSITIVE_CONTENT_REJECTED',
        category: 'DOCUMENT_LIFECYCLE',
        tenantId,
        resourceType: 'KnowledgeDocument',
        resourceId: documentId,
        outcome: 'REJECTED',
        reasonCode: result.reasonCode,
        correlationId,
        sourceChannel: 'WORKER',
        metadata: {
          approvalStatus: KnowledgeApprovalStatus.QUARANTINED,
          signalCount: result.detectedSignals.length,
          durationMs: result.durationMs,
        },
      });
    }

    throw new DocumentSecurityRiskException(
      `Document quarantined by sensitive content screening: ${result.reasonCode}`,
    );
  }
}
