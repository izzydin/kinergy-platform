import { randomUUID } from 'crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AiResourceAuthorizationPolicy,
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentLifecycleStatus,
  IDocumentDeletionJobRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionStatus,
  KnowledgeDocument,
} from '@kinergy-platform/core';
import {
  DOCUMENT_DELETION_JOB_REPOSITORY,
  INGESTION_JOB_REPOSITORY,
  KNOWLEDGE_DOCUMENT_REPOSITORY,
  VECTOR_CLEANUP_SERVICE,
} from '../ai.tokens';
import {
  CorrelationContext,
  SECURITY_AUDIT_SERVICE,
  SecurityAuditService,
} from '../../platform/audit';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { DeletionOrchestrationService } from './deletion-orchestration.service';
import { VectorCleanupService } from './indexing/vector-cleanup.service';

export interface DeletionOperationalMetrics {
  readonly tenantId: string;
  readonly pendingCount: number;
  readonly retryPendingCount: number;
  readonly failedCount: number;
  readonly manualInterventionCount: number;
  readonly completedCount: number;
  readonly oldestPendingAt: string | null;
  readonly totalRetryAttempts: number;
}

export interface DeletionReconciliationReport {
  readonly tenantId: string;
  readonly missingJobsCreated: number;
  readonly staleJobsRecovered: number;
  readonly orphanedArtifactsCleaned: number;
  readonly jobsRetried: number;
  readonly reconciledAt: string;
}

export interface PostRestoreTombstone {
  readonly documentId: string;
  readonly operationId?: string;
  readonly deletedAt?: Date;
}

export interface PostRestoreReconciliationReport {
  readonly tenantId: string;
  readonly tombstonesEvaluated: number;
  readonly documentsSuppressed: number;
  readonly vectorsPurged: number;
  readonly reconciledAt: string;
}

@Injectable()
export class DeletionReconciliationService {
  private readonly logger = new Logger(DeletionReconciliationService.name);
  private readonly resourcePolicy = new AiResourceAuthorizationPolicy();

  constructor(
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
    @Inject(DOCUMENT_DELETION_JOB_REPOSITORY)
    private readonly deletionJobRepo: IDocumentDeletionJobRepositoryPort,
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly ingestionJobRepo: IIngestionJobRepositoryPort,
    private readonly orchestrationService: DeletionOrchestrationService,
    @Optional()
    @Inject(VECTOR_CLEANUP_SERVICE)
    private readonly cleanupService?: VectorCleanupService,
    @Optional()
    private readonly prisma?: PrismaService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
  ) {}

  /**
   * Reconciles incomplete deletions, missing jobs, stuck IN_PROGRESS jobs,
   * and orphaned vector/chunk artifacts for a tenant.
   */
  public async reconcileTenantDeletions(
    tenantId: string,
    staleThresholdMs = 300_000,
  ): Promise<DeletionReconciliationReport> {
    const correlationId = CorrelationContext.current()?.correlationId || randomUUID();
    let missingJobsCreated = 0;
    let staleJobsRecovered = 0;
    let orphanedArtifactsCleaned = 0;
    let jobsRetried = 0;

    // 1. Detect documents in DELETION_* states without an active deletion job
    const allDocs: KnowledgeDocument[] = await this.documentRepo.findAll(tenantId, {
      includeDeleted: true,
    });

    for (const doc of allDocs) {
      if (!doc.isDeleted()) continue;

      if (doc.lifecycleStatus === DocumentLifecycleStatus.DELETED) {
        // Verify no orphaned vectors or chunks remain on DELETED documents
        const cleaned = await this.cleanupResidualArtifactsForDeletedDoc(tenantId, doc.id.value);
        if (cleaned) orphanedArtifactsCleaned += 1;
        continue;
      }

      const activeJob = await this.deletionJobRepo.findActiveByDocumentId(tenantId, doc.id.value);
      if (!activeJob) {
        const latestJob = await this.deletionJobRepo.findLatestByDocumentId(tenantId, doc.id.value);
        if (!latestJob || latestJob.status === DocumentDeletionJobStatus.COMPLETED) {
          const recoveryJob = DocumentDeletionJob.create({
            tenantId,
            documentId: doc.id.value,
            requestedBy: 'SYSTEM_RECONCILIATION',
            correlationId,
            targetVersionIds: doc.getAllVersions().map((v) => v.id),
          });
          await this.deletionJobRepo.save(recoveryJob);
          missingJobsCreated += 1;
        }
      }
    }

    // 2. Recover jobs stuck in IN_PROGRESS beyond staleThresholdMs (worker crash)
    if (typeof this.deletionJobRepo.findStaleInProgress === 'function') {
      const olderThan = new Date(Date.now() - staleThresholdMs);
      const staleJobs = await this.deletionJobRepo.findStaleInProgress(olderThan, 50);
      for (const job of staleJobs) {
        if (job.tenantId !== tenantId) continue;
        job.markFailed('WORKER_CRASH_RECOVERED', 'Deletion job stalled in IN_PROGRESS.', {
          classification: 'TRANSIENT',
          nextRetryAt: new Date(),
        });
        await this.deletionJobRepo.save(job);
        staleJobsRecovered += 1;
      }
    }

    // 3. Execute due retries / pending jobs
    const pendingJobs = await this.deletionJobRepo.findPendingOrRetryable(25);
    for (const job of pendingJobs) {
      if (job.tenantId !== tenantId) continue;
      if (
        job.status === DocumentDeletionJobStatus.RETRY_PENDING &&
        job.nextRetryAt &&
        job.nextRetryAt.getTime() > Date.now()
      ) {
        continue;
      }
      await this.orchestrationService.executeDeletionJob(job.id, tenantId);
      jobsRetried += 1;
    }

    await this.safeAudit({
      tenantId,
      resourceId: tenantId,
      eventType: 'DOCUMENT_DELETION_RECONCILIATION_COMPLETED',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId,
      metadata: {
        missingJobsCreated,
        staleJobsRecovered,
        orphanedArtifactsCleaned,
        jobsRetried,
      },
    });

    return {
      tenantId,
      missingJobsCreated,
      staleJobsRecovered,
      orphanedArtifactsCleaned,
      jobsRetried,
      reconciledAt: new Date().toISOString(),
    };
  }

  /**
   * Processes due automatic retries across tenants (for scheduled background workers).
   */
  public async processDueRetries(limit = 20): Promise<number> {
    const due =
      typeof this.deletionJobRepo.findDueRetries === 'function'
        ? await this.deletionJobRepo.findDueRetries(new Date(), limit)
        : await this.deletionJobRepo.findPendingOrRetryable(limit);

    let processed = 0;
    for (const job of due) {
      if (
        job.status === DocumentDeletionJobStatus.RETRY_PENDING &&
        job.nextRetryAt &&
        job.nextRetryAt.getTime() > Date.now()
      ) {
        continue;
      }
      await this.orchestrationService.executeDeletionJob(job.id, job.tenantId);
      processed += 1;
    }
    return processed;
  }

  /**
   * Safe administrative retry of a failed/stalled deletion operation.
   * Requires authorization, preserves attempt history, emits AI-10.7 audit event,
   * and never reactivates the document.
   */
  public async adminRetryDeletion(
    operationId: string,
    user: AuthenticatedUserPayload | null,
  ): Promise<DocumentDeletionJob> {
    const actorId = user?.id || user?.userId;
    if (!user || !user.tenantId?.trim() || !actorId?.trim()) {
      throw new ForbiddenException('Authenticated user and tenant context are required.');
    }

    const tenantId = user.tenantId.trim();
    const canManage = this.resourcePolicy.canManageDocument({
      actorId,
      tenantId,
      roles: user.roles,
      permissions: user.permissions,
    });
    if (!canManage) {
      throw new ForbiddenException('Insufficient permissions to retry deletion operation.');
    }

    const job = await this.deletionJobRepo.findById(tenantId, operationId);
    if (!job || job.tenantId !== tenantId) {
      throw new NotFoundException(`Deletion operation '${operationId}' was not found.`);
    }

    if (job.isTerminal()) {
      throw new ConflictException(`Deletion operation '${operationId}' is already completed.`);
    }

    job.retry();
    await this.deletionJobRepo.save(job);

    await this.safeAudit({
      tenantId,
      resourceId: job.documentId,
      eventType: 'DOCUMENT_DELETION_RETRY_REQUESTED',
      outcome: 'SUCCESS',
      reasonCode: 'ADMIN_RETRY',
      correlationId: job.correlationId,
      actorId,
      actorRoles: user.roles,
      metadata: { operationId: job.id, attemptCount: job.attemptCount },
    });

    return this.orchestrationService.executeDeletionJob(job.id, tenantId);
  }

  /**
   * Restore-time reconciliation: replays post-backup deletion tombstones after a database
   * or storage snapshot restore so deleted documents cannot reappear in retrieval.
   */
  public async reconcilePostRestore(
    tenantId: string,
    tombstones: readonly PostRestoreTombstone[],
  ): Promise<PostRestoreReconciliationReport> {
    const correlationId = CorrelationContext.current()?.correlationId || randomUUID();
    let documentsSuppressed = 0;
    let vectorsPurged = 0;

    for (const tombstone of tombstones) {
      const doc = await this.documentRepo.findById(tenantId, tombstone.documentId);
      if (!doc) continue;

      if (!doc.isDeleted()) {
        doc.softDelete('SYSTEM_RESTORE_RECONCILIATION');
        await this.documentRepo.save(doc);
        documentsSuppressed += 1;
      }

      const ingJobs = await this.ingestionJobRepo.findByDocumentId(tenantId, doc.id.value);
      for (const ing of ingJobs) {
        if (
          ing.status === IngestionStatus.UPLOADED ||
          ing.status === IngestionStatus.VALIDATING ||
          ing.status === IngestionStatus.PROCESSING ||
          ing.status === IngestionStatus.INDEXING
        ) {
          ing.cancel('Suppressed by post-restore deletion tombstone reconciliation.');
          await this.ingestionJobRepo.save(ing);
        }
      }

      if (this.cleanupService) {
        const cleaned = await this.cleanupService.cleanupDocumentVectors(
          tenantId,
          doc.id.value,
          'Post-restore deletion tombstone reconciliation',
        );
        vectorsPurged += cleaned.deletedVectors;
      }

      const activeJob = await this.deletionJobRepo.findActiveByDocumentId(tenantId, doc.id.value);
      if (!activeJob && doc.lifecycleStatus !== DocumentLifecycleStatus.DELETED) {
        const job = DocumentDeletionJob.create({
          tenantId,
          documentId: doc.id.value,
          requestedBy: 'SYSTEM_RESTORE_RECONCILIATION',
          correlationId,
          targetVersionIds: doc.getAllVersions().map((v) => v.id),
        });
        await this.deletionJobRepo.save(job);
      }
    }

    await this.safeAudit({
      tenantId,
      resourceId: tenantId,
      eventType: 'DOCUMENT_DELETION_RECONCILIATION_COMPLETED',
      outcome: 'SUCCESS',
      reasonCode: 'POST_RESTORE_RECONCILIATION',
      correlationId,
      metadata: {
        tombstonesEvaluated: tombstones.length,
        documentsSuppressed,
        vectorsPurged,
      },
    });

    return {
      tenantId,
      tombstonesEvaluated: tombstones.length,
      documentsSuppressed,
      vectorsPurged,
      reconciledAt: new Date().toISOString(),
    };
  }

  /**
   * Returns safe operational monitoring metrics for a tenant (zero sensitive document metadata).
   */
  public async getOperationalMetrics(tenantId: string): Promise<DeletionOperationalMetrics> {
    const jobs =
      typeof this.deletionJobRepo.listByTenantId === 'function'
        ? await this.deletionJobRepo.listByTenantId(tenantId)
        : [];

    let pendingCount = 0;
    let retryPendingCount = 0;
    let failedCount = 0;
    let manualInterventionCount = 0;
    let completedCount = 0;
    let totalRetryAttempts = 0;
    let oldestPending: Date | null = null;

    for (const j of jobs) {
      totalRetryAttempts += Math.max(0, j.attemptCount - 1);
      switch (j.status) {
        case DocumentDeletionJobStatus.ACCEPTED:
        case DocumentDeletionJobStatus.IN_PROGRESS:
          pendingCount += 1;
          if (!oldestPending || j.requestedAt < oldestPending) oldestPending = j.requestedAt;
          break;
        case DocumentDeletionJobStatus.RETRY_PENDING:
          pendingCount += 1;
          retryPendingCount += 1;
          if (!oldestPending || j.requestedAt < oldestPending) oldestPending = j.requestedAt;
          break;
        case DocumentDeletionJobStatus.FAILED:
        case DocumentDeletionJobStatus.PARTIAL_FAILED:
          failedCount += 1;
          break;
        case DocumentDeletionJobStatus.MANUAL_INTERVENTION_REQUIRED:
          manualInterventionCount += 1;
          break;
        case DocumentDeletionJobStatus.COMPLETED:
          completedCount += 1;
          break;
      }
    }

    return {
      tenantId,
      pendingCount,
      retryPendingCount,
      failedCount,
      manualInterventionCount,
      completedCount,
      oldestPendingAt: oldestPending ? oldestPending.toISOString() : null,
      totalRetryAttempts,
    };
  }

  private async cleanupResidualArtifactsForDeletedDoc(
    tenantId: string,
    documentId: string,
  ): Promise<boolean> {
    let cleanedAny = false;
    if (this.prisma && 'documentEmbedding' in this.prisma) {
      const vecCount = await this.prisma.documentEmbedding.count({ where: { documentId } });
      if (vecCount > 0 && this.cleanupService) {
        await this.cleanupService.cleanupDocumentVectors(tenantId, documentId);
        cleanedAny = true;
      }
    }
    if (this.prisma && 'knowledgeChunk' in this.prisma) {
      const chunkCount = await this.prisma.knowledgeChunk.count({
        where: { tenantId, documentId },
      });
      if (chunkCount > 0) {
        await this.prisma.knowledgeChunk.deleteMany({ where: { tenantId, documentId } });
        cleanedAny = true;
      }
    }
    return cleanedAny;
  }

  private async safeAudit(params: {
    tenantId: string;
    resourceId: string;
    eventType: 'DOCUMENT_DELETION_RECONCILIATION_COMPLETED' | 'DOCUMENT_DELETION_RETRY_REQUESTED';
    outcome: 'SUCCESS' | 'FAILED';
    reasonCode: string;
    correlationId: string;
    actorId?: string;
    actorRoles?: readonly string[];
    metadata?: Readonly<Record<string, string | number | boolean | null>>;
  }): Promise<void> {
    if (!this.auditService) return;
    try {
      await this.auditService.recordIndependent({
        eventType: params.eventType,
        category: 'DOCUMENT_LIFECYCLE',
        resourceType: 'KnowledgeDocument',
        resourceId: params.resourceId,
        outcome: params.outcome,
        reasonCode: params.reasonCode,
        tenantId: params.tenantId,
        correlationId: params.correlationId,
        sourceChannel: params.actorId ? 'API' : 'WORKER',
        actor: params.actorId
          ? {
              actorType: 'ADMIN',
              actorId: params.actorId,
              actorRoles: params.actorRoles ?? [],
              tenantId: params.tenantId,
            }
          : {
              actorType: 'WORKER',
              actorId: 'deletion-reconciliation-worker',
              actorRoles: [],
              tenantId: params.tenantId,
            },
        metadata: params.metadata ?? {},
      });
    } catch (err) {
      this.logger.warn(`Failed recording reconciliation audit event: ${err}`);
    }
  }
}
