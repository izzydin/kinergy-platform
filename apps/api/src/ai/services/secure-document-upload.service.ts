import * as path from 'path';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { classifyAiException } from '../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../observability/ai-tracing.service';
import { TraceContext } from '../observability/trace-context';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../observability/structured-ai-logger.service';
import {
  KnowledgeDocument,
  DocumentVersion,
  DocumentFormat,
  IngestionJob,
  VisibilityScope,
  IngestionStatus,
  InitialKnowledgeCategory,
  DataClassification,
  KnowledgeApprovalStatus,
  PERMITTED_INITIAL_CATEGORIES,
  PERMITTED_INITIAL_CLASSIFICATIONS,
  IKnowledgeDocumentRepositoryPort,
  IIngestionJobRepositoryPort,
  DocumentNotFoundException,
  DocumentValidationException,
  UnauthorizedDocumentAccessException,
  DuplicateDocumentVersionException,
  DuplicateDocumentContentException,
  DocumentSecurityRiskException,
} from '@kinergy-platform/core';
import {
  OBJECT_STORAGE_PORT,
  ObjectStoragePort,
} from '../../platform/storage/ports/object-storage.port';
import {
  KNOWLEDGE_DOCUMENT_REPOSITORY,
  INGESTION_JOB_REPOSITORY,
  DOCUMENT_CONTENT_VALIDATOR,
} from '../ai.tokens';
import { DocumentContentValidatorService } from './document-content-validator.service';
import { IngestionOrchestratorService } from './ingestion-orchestrator.service';
import {
  IMalwareScannerPort,
  MALWARE_SCANNER_PORT,
  MalwareScanStatus,
} from '../ports/malware-scanner.port';

export interface UploadDocumentDto {
  tenantId: string;
  uploadedBy: string;
  file: {
    originalFileName: string;
    mimeType: string;
    buffer: Buffer;
    size: number;
  };
  title?: string;
  description?: string;
  visibilityScope?: VisibilityScope;
  category?: InitialKnowledgeCategory | string;
  dataClassification?: DataClassification | string;
  documentId?: string;
  language?: string;
}

export interface UploadDocumentResult {
  documentId: string;
  versionId: string;
  versionNumber: number;
  title: string;
  originalFileName: string;
  mimeType: string;
  fileSize: number;
  checksum: string;
  visibilityScope: VisibilityScope;
  ingestionJobId: string;
  ingestionStatus: IngestionStatus;
  createdAt: Date;
}

@Injectable()
export class SecureDocumentUploadService {
  private readonly logger = new Logger(SecureDocumentUploadService.name);
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;

  constructor(
    @Inject(OBJECT_STORAGE_PORT)
    private readonly storagePort: ObjectStoragePort,
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly ingestionJobRepo: IIngestionJobRepositoryPort,
    @Inject(DOCUMENT_CONTENT_VALIDATOR)
    private readonly contentValidator: DocumentContentValidatorService,
    @Optional()
    private readonly orchestrator?: IngestionOrchestratorService,
    @Optional()
    @Inject(MALWARE_SCANNER_PORT)
    private readonly malwareScanner?: IMalwareScannerPort,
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
   * Orchestrates a secure, two-phase document upload workflow:
   * 1. Validates identity and tenant scoping.
   * 2. Inspects content, magic bytes, structure, security constraints, and calculates SHA-256.
   * 3. Checks for intra-document duplicate versions.
   * 4. Uploads to isolated tenant object storage (Phase 1).
   * 5. Atomically persists KnowledgeDocument, DocumentVersion, and IngestionJob (Phase 2).
   * 6. Executes compensating storage cleanup if database persistence fails.
   */
  public async uploadDocument(input: UploadDocumentDto): Promise<UploadDocumentResult> {
    return this.tracingService.startSpan(
      {
        name: 'ai.ingestion.upload',
        kind: 'INTERNAL',
        attributes: {
          component: SecureDocumentUploadService.name,
          operation: 'ingestion.upload',
        },
      },
      async (uploadSpan) => {
        const { tenantId, uploadedBy, file, documentId } = input;

        let validated: ReturnType<DocumentContentValidatorService['validate']>;
        let existingDoc: KnowledgeDocument | null = null;
        const resolvedCategory = input.category ?? InitialKnowledgeCategory.BUSINESS_PROCEDURES;
        const resolvedClassification = input.dataClassification ?? DataClassification.INTERNAL;

        await this.tracingService.startSpan(
          {
            name: 'ai.ingestion.upload_validate',
            kind: 'INTERNAL',
            attributes: {
              component: SecureDocumentUploadService.name,
              operation: 'ingestion.upload_validate',
              'ingestion.stage': 'UPLOAD_VALIDATION',
            },
          },
          async (validateSpan) => {
            try {
              // 1. Identity & Tenant isolation enforcement
              if (!tenantId || tenantId.trim().length === 0) {
                throw new UnauthorizedDocumentAccessException(
                  'Tenant ID is required for document upload.',
                );
              }
              if (!uploadedBy || uploadedBy.trim().length === 0) {
                throw new UnauthorizedDocumentAccessException(
                  'UploadedBy identity is required for document upload.',
                );
              }

              if (!PERMITTED_INITIAL_CATEGORIES.has(String(resolvedCategory))) {
                throw new DocumentValidationException(
                  `Category '${String(resolvedCategory)}' is not permitted in the initial Kynergy Intelligence release.`,
                );
              }

              if (
                !PERMITTED_INITIAL_CLASSIFICATIONS.has(resolvedClassification as DataClassification)
              ) {
                throw new DocumentSecurityRiskException(
                  `Data classification '${String(resolvedClassification)}' is prohibited in the initial Kynergy Intelligence release.`,
                );
              }

              // 2. Content validation & deep inspection
              validated = this.contentValidator.validate({
                buffer: file.buffer,
                originalFileName: file.originalFileName,
                declaredMimeType: file.mimeType,
              });
              validateSpan.setAttribute('document.format', validated.detectedFormat);
              uploadSpan.setAttribute('document.format', validated.detectedFormat);

              // 2.5 Malware and threat scanning
              if (this.malwareScanner) {
                const scanResult = await this.malwareScanner.scanBuffer(file.buffer, {
                  documentId,
                  tenantId,
                  checksum: validated.checksum,
                });

                if (scanResult.status === MalwareScanStatus.INFECTED) {
                  throw new DocumentSecurityRiskException(
                    `Malware threat detected in document: '${scanResult.threatFound}'. Upload rejected.`,
                  );
                }
                if (scanResult.status === MalwareScanStatus.SUSPICIOUS) {
                  throw new DocumentSecurityRiskException(
                    `Suspicious content detected: '${scanResult.threatFound}'. Upload rejected.`,
                  );
                }
                if (
                  scanResult.status === MalwareScanStatus.UNSCANNABLE ||
                  scanResult.status === MalwareScanStatus.ERROR
                ) {
                  throw new DocumentSecurityRiskException(
                    `Malware scan failed (${scanResult.status}): ${scanResult.threatFound || 'Scanner unavailable'}. Upload rejected fail-closed.`,
                  );
                }
              }

              // 3. Pre-check existing document if adding a version OR prevent duplicate active document in tenant
              if (documentId) {
                existingDoc = await this.documentRepo.findById(tenantId, documentId);
                if (!existingDoc) {
                  throw new DocumentNotFoundException(documentId);
                }
                // Domain invariant: checks if checksum already exists in any version of this document
                const versions = existingDoc.getAllVersions();
                const alreadyHasVersion = versions.some(
                  (v: DocumentVersion) => v.checksum === validated.checksum,
                );
                if (alreadyHasVersion) {
                  const existingVer = versions.find(
                    (v: DocumentVersion) => v.checksum === validated.checksum,
                  );
                  throw new DuplicateDocumentVersionException(
                    validated.checksum,
                    existingVer!.versionNumber,
                  );
                }
              } else {
                // Prevent accidental duplicate records: check if active document with identical checksum exists in tenant
                const existingChecksumDoc = await this.documentRepo.findByChecksum(
                  tenantId,
                  validated.checksum,
                );
                if (existingChecksumDoc && !existingChecksumDoc.isDeleted()) {
                  throw new DuplicateDocumentContentException(
                    validated.checksum,
                    existingChecksumDoc.id.toString(),
                    existingChecksumDoc.title,
                  );
                }
              }
            } catch (validationErr: unknown) {
              const classified = classifyAiException(validationErr);
              this.metricsService.recordIngestionValidationRejection({
                errorCategory: classified.errorCategory,
                errorCode: classified.errorCode,
              });
              try {
                this.structuredLogger.warn({
                  event: 'ai.upload.rejected',
                  component: SecureDocumentUploadService.name,
                  operation: 'ingestion.upload_validate',
                  stage: 'UPLOAD_VALIDATION',
                  status: 'REJECTED',
                  errorCategory: classified.errorCategory,
                  errorCode: classified.errorCode,
                });
              } catch {
                // Telemetry must never disrupt upload rejection handling
              }
              throw validationErr;
            }
          },
        );

        // 4. Phase 1: Upload to backing store with tenant partition using opaque synthetic identifier
        // Client-provided originalFileName is strictly isolated to metadata and never enters storage paths
        const ext = this.resolveExtension(validated!.detectedFormat);
        const syntheticStorageFileName = `${crypto.randomUUID()}.${ext}`;
        let storedObject: Awaited<ReturnType<ObjectStoragePort['upload']>>;
        try {
          storedObject = await this.tracingService.startSpan(
            {
              name: 'ai.ingestion.storage_upload',
              kind: 'CLIENT',
              attributes: {
                component: SecureDocumentUploadService.name,
                operation: 'storage.upload',
                'document.format': validated!.detectedFormat,
              },
            },
            () =>
              this.storagePort.upload(
                tenantId,
                'knowledge_base',
                syntheticStorageFileName,
                file.buffer,
                validated!.canonicalMimeType,
              ),
          );
          try {
            this.structuredLogger.info({
              event: 'ai.upload.accepted',
              component: SecureDocumentUploadService.name,
              operation: 'ingestion.upload',
              stage: 'STORAGE_UPLOAD',
              strategy: validated!.detectedFormat,
              itemCount: validated!.sizeBytes,
              status: 'SUCCESS',
            });
          } catch {
            // Telemetry must never disrupt upload flow
          }
        } catch (storageErr: unknown) {
          const classified = classifyAiException(storageErr);
          this.metricsService.recordIngestionFailure({
            stage: 'STORAGE_UPLOAD',
            errorCategory: classified.errorCategory,
            errorCode: classified.errorCode,
            isTerminal: true,
          });
          try {
            this.structuredLogger.error({
              event: 'ai.upload.rejected',
              component: SecureDocumentUploadService.name,
              operation: 'ingestion.upload',
              stage: 'STORAGE_UPLOAD',
              status: 'FAILED',
              errorCategory: classified.errorCategory,
              errorCode: classified.errorCode,
            });
          } catch {
            // Telemetry must never disrupt upload flow
          }
          throw storageErr;
        }

        const storageKey = storedObject.key;

        // 5. Phase 2: Atomic database persistence with compensating rollback
        return this.tracingService.startSpan(
          {
            name: 'ai.ingestion.job_create',
            kind: 'INTERNAL',
            attributes: {
              component: SecureDocumentUploadService.name,
              operation: 'ingestion.job_create',
              'document.format': validated!.detectedFormat,
            },
          },
          async () => {
            let persistenceStage: 'DOCUMENT_PERSISTENCE' | 'JOB_CREATION' = 'DOCUMENT_PERSISTENCE';
            try {
              let savedDoc: KnowledgeDocument;
              let targetVersion: DocumentVersion;

              if (existingDoc) {
                targetVersion = existingDoc.addVersion({
                  originalFileName: file.originalFileName,
                  mimeType: validated!.canonicalMimeType,
                  fileSize: validated!.sizeBytes,
                  checksum: validated!.checksum,
                  storageKey,
                  uploadedBy,
                  language: input.language,
                });

                savedDoc = await this.documentRepo.save(existingDoc);
              } else {
                const title =
                  input.title?.trim() || this.inferTitleFromFilename(file.originalFileName);

                savedDoc = KnowledgeDocument.create({
                  tenantId,
                  title,
                  description: input.description?.trim(),
                  visibilityScope: input.visibilityScope ?? VisibilityScope.ALL_STAFF,
                  category: resolvedCategory as InitialKnowledgeCategory,
                  dataClassification: resolvedClassification as DataClassification,
                  approvalStatus: KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
                  uploadedBy,
                  initialVersion: {
                    originalFileName: file.originalFileName,
                    mimeType: validated!.canonicalMimeType,
                    fileSize: validated!.sizeBytes,
                    checksum: validated!.checksum,
                    storageKey,
                    uploadedBy,
                    language: input.language,
                  },
                });

                savedDoc = await this.documentRepo.save(savedDoc);
                const current = savedDoc.getCurrentVersion();
                if (!current) {
                  throw new Error('Initial document version missing after save.');
                }
                targetVersion = current;
              }

              // 6. Create initial IngestionJob in UPLOADED state
              persistenceStage = 'JOB_CREATION';
              const ingestionJob = IngestionJob.create({
                tenantId,
                documentId: savedDoc.id.toString(),
                documentVersionId: targetVersion.id,
                maxAttempts: 3,
              });

              await this.ingestionJobRepo.save(ingestionJob);

              const correlationSnapshot = CorrelationContext.current();
              const originTrace = TraceContext.current();
              this.metricsService.recordIngestionJobEvent('ACCEPTED');
              try {
                this.structuredLogger.info({
                  event: 'ai.ingestion.accepted',
                  component: SecureDocumentUploadService.name,
                  operation: 'ingestion.accept',
                  correlationId: correlationSnapshot?.correlationId,
                  requestId: correlationSnapshot?.requestId,
                  stage: ingestionJob.status,
                  ingestionJobId: ingestionJob.id,
                  documentId: savedDoc.id.toString(),
                  documentVersionId: targetVersion.id,
                  attempt: ingestionJob.attemptCount,
                  attemptId: `${ingestionJob.id}:attempt:${ingestionJob.attemptCount}`,
                  strategy: validated!.detectedFormat,
                  status: 'SUCCESS',
                });
              } catch {
                // Telemetry must never disrupt job creation
              }

              // Trigger asynchronous background ingestion lifecycle orchestration without blocking the HTTP response
              if (this.orchestrator) {
                const propagatedCorrelationId = correlationSnapshot?.correlationId;
                setImmediate(() => {
                  this.orchestrator!.processJob(
                    ingestionJob.id,
                    tenantId,
                    propagatedCorrelationId,
                    originTrace,
                  ).catch((err) => {
                    this.logger.error(
                      `Background ingestion job execution failed for job '${ingestionJob.id}': ${err}`,
                    );
                  });
                });
              }

              this.logger.log(
                `Successfully uploaded document '${savedDoc.id}' v${targetVersion.versionNumber} for tenant '${tenantId}'. IngestionJob '${ingestionJob.id}' initiated.`,
              );

              // Return sanitized metadata (never exposing internal storage keys)
              return {
                documentId: savedDoc.id.toString(),
                versionId: targetVersion.id,
                versionNumber: targetVersion.versionNumber,
                title: savedDoc.title,
                originalFileName: targetVersion.originalFileName,
                mimeType: targetVersion.mimeType,
                fileSize: targetVersion.fileSize,
                checksum: targetVersion.checksum,
                visibilityScope: savedDoc.visibilityScope,
                ingestionJobId: ingestionJob.id,
                ingestionStatus: ingestionJob.status,
                createdAt: targetVersion.createdAt,
              };
            } catch (persistError) {
              const classified = classifyAiException(persistError);
              this.metricsService.recordIngestionFailure({
                stage: persistenceStage,
                errorCategory: classified.errorCategory,
                errorCode: classified.errorCode,
                isTerminal: true,
              });
              try {
                this.structuredLogger.error({
                  event: 'ai.ingestion.failed',
                  component: SecureDocumentUploadService.name,
                  operation:
                    persistenceStage === 'JOB_CREATION'
                      ? 'ingestion.job_create'
                      : 'ingestion.document_save',
                  stage: persistenceStage,
                  status: 'FAILED',
                  isTerminal: true,
                  errorCategory: classified.errorCategory,
                  errorCode: classified.errorCode,
                });
              } catch {
                // Telemetry must never disrupt rollback
              }
              // Compensating Transaction: Cleanup orphan storage file on DB persistence failure
              this.logger.warn(
                `Database persistence failed after storing object '${storageKey}'. Triggering compensating storage deletion.`,
              );

              try {
                await this.storagePort.delete(tenantId, storageKey);
                this.logger.log(
                  `Compensating deletion succeeded for orphaned key '${storageKey}'.`,
                );
              } catch (cleanupError) {
                this.logger.error(
                  `Compensating storage delete FAILED for orphaned key '${storageKey}' in tenant '${tenantId}': ${cleanupError}`,
                );
              }

              throw persistError;
            }
          },
        );
      },
    );
  }

  private inferTitleFromFilename(filename: string): string {
    const ext = path.extname(filename);
    const base = path.basename(filename, ext);
    return base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled Document';
  }

  private resolveExtension(format: DocumentFormat): string {
    switch (format) {
      case DocumentFormat.PDF:
        return 'pdf';
      case DocumentFormat.DOCX:
        return 'docx';
      case DocumentFormat.MARKDOWN:
        return 'md';
      case DocumentFormat.TXT:
        return 'txt';
      default:
        return 'bin';
    }
  }
}
