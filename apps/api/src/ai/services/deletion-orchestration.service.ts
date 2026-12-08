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
  DeletionFailureClassification,
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentLifecycleStatus,
  IDocumentDeletionJobRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionStatus,
  KnowledgeDocument,
  SecurityAuditEventType,
  SecurityAuditOutcome,
} from '@kinergy-platform/core';
import {
  DOCUMENT_DELETION_JOB_REPOSITORY,
  INGESTION_JOB_REPOSITORY,
  KNOWLEDGE_CHUNK_REPOSITORY,
  KNOWLEDGE_DOCUMENT_REPOSITORY,
  RETRIEVAL_SECURITY_POLICY_SERVICE,
  VECTOR_CLEANUP_SERVICE,
} from '../ai.tokens';
import {
  OBJECT_STORAGE_PORT,
  ObjectStoragePort,
} from '../../platform/storage/ports/object-storage.port';
import { StorageFileNotFoundError } from '../../platform/storage/domain/storage.errors';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import {
  CorrelationContext,
  SECURITY_AUDIT_SERVICE,
  SecurityAuditService,
} from '../../platform/audit';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { VectorCleanupService } from './indexing/vector-cleanup.service';
import { RetrievalSecurityPolicyService } from './retrieval/retrieval-security-policy.service';
import { TempFileStorageService } from './temp-file-storage.service';

export interface DeletionRequestResult {
  readonly operationId: string;
  readonly documentId: string;
  readonly tenantId: string;
  readonly lifecycleStatus: DocumentLifecycleStatus;
  readonly deletionStatus: DocumentDeletionJobStatus;
  readonly accepted: boolean;
  readonly completed: boolean;
  readonly correlationId: string;
}

@Injectable()
export class DeletionOrchestrationService {
  private readonly logger = new Logger(DeletionOrchestrationService.name);
  private readonly resourcePolicy = new AiResourceAuthorizationPolicy();

  constructor(
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
    @Inject(DOCUMENT_DELETION_JOB_REPOSITORY)
    private readonly deletionJobRepo: IDocumentDeletionJobRepositoryPort,
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly ingestionJobRepo: IIngestionJobRepositoryPort,
    @Inject(OBJECT_STORAGE_PORT)
    private readonly storagePort: ObjectStoragePort,
    @Optional()
    @Inject(KNOWLEDGE_CHUNK_REPOSITORY)
    private readonly chunkRepo?: IKnowledgeChunkRepositoryPort,
    @Optional()
    @Inject(VECTOR_CLEANUP_SERVICE)
    private readonly cleanupService?: VectorCleanupService,
    @Optional()
    @Inject(RETRIEVAL_SECURITY_POLICY_SERVICE)
    private readonly securityPolicy?: RetrievalSecurityPolicyService,
    @Optional()
    private readonly prisma?: PrismaService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
    @Optional()
    private readonly tempFileStorage?: TempFileStorageService,
  ) {}

  /**
   * Authorizes, validates, and durably accepts a document deletion request.
   * Immediately transitions the document to DELETION_PENDING (retrieval-ineligible)
   * and persists a DocumentDeletionJob outbox record before returning.
   */
  public async requestDeletion(
    documentId: string,
    user: AuthenticatedUserPayload | null,
  ): Promise<DeletionRequestResult> {
    const actorRawId = user?.id || user?.userId;
    if (!user || !user.tenantId?.trim() || !actorRawId?.trim()) {
      throw new ForbiddenException('Authenticated user and tenant context are required.');
    }

    const tenantId = user.tenantId.trim();
    const actorId = actorRawId.trim();
    const correlationId = CorrelationContext.current()?.correlationId || randomUUID();

    // 1. Load document strictly within server-derived tenant scope
    const doc = await this.documentRepo.findById(tenantId, documentId);
    if (!doc || doc.tenantId !== tenantId) {
      await this.safeAudit({
        user,
        tenantId,
        eventType: 'DOCUMENT_DELETION_DENIED',
        resourceId: documentId,
        outcome: 'DENIED',
        reasonCode: 'DOCUMENT_NOT_FOUND',
        correlationId,
      });
      throw new NotFoundException(`Knowledge document '${documentId}' was not found.`);
    }

    // 2. Enforce RBAC & visibility scope clearance
    await this.assertAuthorizedToDelete(user, doc, tenantId, correlationId);

    // 3. Enforce legal/operational hold check
    if (doc.legalHold) {
      await this.safeAudit({
        user,
        tenantId,
        eventType: 'DOCUMENT_DELETION_DENIED',
        resourceId: documentId,
        outcome: 'DENIED',
        reasonCode: 'LEGAL_HOLD_ACTIVE',
        correlationId,
      });
      throw new ConflictException(
        `Knowledge document '${documentId}' is under a legal or operational hold and cannot be deleted.`,
      );
    }

    // 4. Emit DOCUMENT_DELETION_REQUESTED
    await this.safeAudit({
      user,
      tenantId,
      eventType: 'DOCUMENT_DELETION_REQUESTED',
      resourceId: documentId,
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId,
    });

    // 5. Idempotency: check for existing active or completed deletion operation
    const existingActive = await this.deletionJobRepo.findActiveByDocumentId(tenantId, documentId);
    if (existingActive) {
      if (
        existingActive.status === DocumentDeletionJobStatus.FAILED ||
        existingActive.status === DocumentDeletionJobStatus.PARTIAL_FAILED ||
        existingActive.status === DocumentDeletionJobStatus.RETRY_PENDING ||
        existingActive.status === DocumentDeletionJobStatus.MANUAL_INTERVENTION_REQUIRED
      ) {
        existingActive.retry();
        await this.deletionJobRepo.save(existingActive);
        await this.safeAudit({
          user,
          tenantId,
          eventType: 'DOCUMENT_DELETION_RETRY_REQUESTED',
          resourceId: documentId,
          outcome: 'SUCCESS',
          reasonCode: 'RETRY_ACCEPTED',
          correlationId,
          metadata: { operationId: existingActive.id },
        });
      }
      return {
        operationId: existingActive.id,
        documentId,
        tenantId,
        lifecycleStatus: doc.lifecycleStatus,
        deletionStatus: existingActive.status,
        accepted: true,
        completed: false,
        correlationId: existingActive.correlationId,
      };
    }

    if (doc.lifecycleStatus === DocumentLifecycleStatus.DELETED) {
      const latest = await this.deletionJobRepo.findLatestByDocumentId(tenantId, documentId);
      return {
        operationId: latest?.id ?? randomUUID(),
        documentId,
        tenantId,
        lifecycleStatus: DocumentLifecycleStatus.DELETED,
        deletionStatus: DocumentDeletionJobStatus.COMPLETED,
        accepted: true,
        completed: true,
        correlationId: latest?.correlationId ?? correlationId,
      };
    }

    // 6. Atomically transition document to DELETION_PENDING and persist DocumentDeletionJob
    const job = DocumentDeletionJob.create({
      tenantId,
      documentId,
      requestedBy: actorId,
      correlationId,
      targetVersionIds: doc.getAllVersions().map((v) => v.id),
    });

    const executeAcceptance = async () => {
      if (!doc.isDeleted()) {
        doc.softDelete(actorId);
        await this.documentRepo.save(doc);
      }
      await this.deletionJobRepo.save(job);
    };

    if (this.prisma && typeof this.prisma.runInTransaction === 'function') {
      await this.prisma.runInTransaction(executeAcceptance);
    } else {
      await executeAcceptance();
    }

    // 7. Synchronously cancel active ingestion jobs and purge vectors so retrieval is immediately disabled
    await this.cancelActiveIngestionJobs(tenantId, documentId, actorId);
    if (this.cleanupService) {
      await this.cleanupService.cleanupDocumentVectors(tenantId, documentId);
      job.markVectorsCleaned();
      await this.deletionJobRepo.save(job);
    }

    await this.safeAudit({
      user,
      tenantId,
      eventType: 'DOCUMENT_DELETION_ACCEPTED',
      resourceId: documentId,
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId,
      metadata: { operationId: job.id },
    });

    await this.safeAudit({
      user,
      tenantId,
      eventType: 'DOCUMENT_DELETED',
      resourceId: documentId,
      outcome: 'SUCCESS',
      reasonCode: 'SOFT_DELETED',
      correlationId,
      metadata: { operationId: job.id, lifecycleStatus: doc.lifecycleStatus },
    });

    return {
      operationId: job.id,
      documentId,
      tenantId,
      lifecycleStatus: doc.lifecycleStatus,
      deletionStatus: job.status,
      accepted: true,
      completed: false,
      correlationId,
    };
  }

  /**
   * Executes physical deletion steps idempotently for an accepted DocumentDeletionJob.
   * Preserves completed checkpoints on partial failure and never restores retrieval eligibility.
   */
  public async executeDeletionJob(
    operationId: string,
    tenantId: string,
  ): Promise<DocumentDeletionJob> {
    const job = await this.deletionJobRepo.findById(tenantId, operationId);
    if (!job) {
      throw new NotFoundException(`Deletion operation '${operationId}' was not found.`);
    }

    if (job.isTerminal()) {
      return job;
    }

    const doc = await this.documentRepo.findById(tenantId, job.documentId);
    if (doc && doc.legalHold) {
      job.markFailed('LEGAL_HOLD_ACTIVE', 'Document placed under legal hold prior to purge.');
      await this.deletionJobRepo.save(job);
      return job;
    }

    job.markInProgress();
    await this.deletionJobRepo.save(job);

    if (
      doc &&
      (doc.lifecycleStatus === DocumentLifecycleStatus.DELETION_PENDING ||
        doc.lifecycleStatus === DocumentLifecycleStatus.DELETION_FAILED)
    ) {
      doc.startDeletion();
      await this.documentRepo.save(doc);
    }

    try {
      // Step 1: Purge vectors & vector indexing jobs + verify 0 residual vectors
      if (!job.vectorsCleaned) {
        if (this.cleanupService) {
          await this.cleanupService.cleanupDocumentVectors(tenantId, job.documentId);
        }
        if (this.prisma && 'documentEmbedding' in this.prisma) {
          const remainingVectors = await this.prisma.documentEmbedding.count({
            where: { documentId: job.documentId },
          });
          if (remainingVectors > 0) {
            throw new Error(
              `Vector deletion verification failed: ${remainingVectors} embedding(s) remain for document '${job.documentId}'.`,
            );
          }
        }
        job.markVectorsCleaned();
        await this.deletionJobRepo.save(job);
      }

      // Step 2: Purge Object Storage files & processing manifests idempotently (with shared-key guard + exists() verification)
      if (!job.storageCleaned && doc) {
        for (const ver of doc.getAllVersions()) {
          const isShared = await this.isStorageKeyShared(ver.storageKey, doc.id.value);
          if (!isShared) {
            await this.deleteStorageObjectIdempotent(tenantId, ver.storageKey);
            const stillExists = await this.storagePort.exists(tenantId, ver.storageKey);
            if (stillExists) {
              throw new Error(
                `Storage deletion verification failed: object '${ver.storageKey}' still exists.`,
              );
            }
          }
        }
        if (typeof this.storagePort.listKeys === 'function') {
          const tenantKeys = await this.storagePort.listKeys(tenantId);
          const manifestPrefix = `processing-result-${doc.id.value}-`;
          for (const key of tenantKeys) {
            if (key.includes(manifestPrefix)) {
              await this.deleteStorageObjectIdempotent(tenantId, key);
              const manifestExists = await this.storagePort.exists(tenantId, key);
              if (manifestExists) {
                throw new Error(
                  `Manifest deletion verification failed: object '${key}' still exists.`,
                );
              }
            }
          }
        }
        if (this.tempFileStorage) {
          await this.tempFileStorage.cleanupStaleScratch().catch(() => 0);
        }
        job.markStorageCleaned();
        await this.deletionJobRepo.save(job);
      } else if (!job.storageCleaned && !doc) {
        job.markStorageCleaned();
        await this.deletionJobRepo.save(job);
      }

      // Step 3: Purge KnowledgeChunks (and PostgreSQL FTS tsvector/GIN rows) + verify 0 remaining
      if (!job.chunksCleaned) {
        if (this.chunkRepo && doc) {
          for (const ver of doc.getAllVersions()) {
            await this.chunkRepo.deleteByVersionId(tenantId, ver.id);
            const remainingForVer = await this.chunkRepo.countByVersionId(tenantId, ver.id);
            if (remainingForVer > 0) {
              throw new Error(
                `Chunk deletion verification failed: ${remainingForVer} chunk(s) remain for version '${ver.id}'.`,
              );
            }
          }
        } else if (this.prisma && 'knowledgeChunk' in this.prisma) {
          await this.prisma.knowledgeChunk.deleteMany({
            where: { tenantId, documentId: job.documentId },
          });
          const remainingChunks = await this.prisma.knowledgeChunk.count({
            where: { tenantId, documentId: job.documentId },
          });
          if (remainingChunks > 0) {
            throw new Error(
              `Chunk deletion verification failed: ${remainingChunks} chunk(s) remain for document '${job.documentId}'.`,
            );
          }
        }
        job.markChunksCleaned();
        await this.deletionJobRepo.save(job);
      }

      // Step 4: Redact derived citation excerpts AND scrub message.sources JSON references
      if (!job.citationsRedacted) {
        await this.redactDerivedConversationArtifacts(tenantId, job.documentId);
        job.markCitationsRedacted();
        await this.deletionJobRepo.save(job);
      }

      // Step 5: Transition document to terminal DELETED state
      if (doc && doc.lifecycleStatus === DocumentLifecycleStatus.DELETION_IN_PROGRESS) {
        doc.completeDeletion();
        await this.documentRepo.save(doc);
      }

      job.markCompleted();
      await this.deletionJobRepo.save(job);

      await this.safeAudit({
        user: null,
        tenantId,
        eventType: 'DOCUMENT_DELETION_COMPLETED',
        resourceId: job.documentId,
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        correlationId: job.correlationId,
        metadata: { operationId: job.id },
      });

      return job;
    } catch (err: unknown) {
      const errorCode = err instanceof Error ? err.name : 'DELETION_EXECUTION_ERROR';
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = this.sanitizeErrorMessage(rawMessage);
      const classification = this.classifyFailure(err);
      const nextRetryAt =
        classification === 'TRANSIENT' && job.attemptCount < job.maxAttempts
          ? this.computeNextRetryAt(job.attemptCount)
          : null;

      job.markFailed(errorCode, safeMessage, { classification, nextRetryAt });
      await this.deletionJobRepo.save(job);

      if (doc && doc.lifecycleStatus === DocumentLifecycleStatus.DELETION_IN_PROGRESS) {
        doc.failDeletion();
        await this.documentRepo.save(doc);
      }

      await this.safeAudit({
        user: null,
        tenantId,
        eventType: 'DOCUMENT_DELETION_FAILED',
        resourceId: job.documentId,
        outcome: 'FAILED',
        reasonCode: errorCode,
        correlationId: job.correlationId,
        metadata: {
          operationId: job.id,
          classification,
          attemptCount: job.attemptCount,
          status: job.status,
        },
      });

      return job;
    }
  }

  private async assertAuthorizedToDelete(
    user: AuthenticatedUserPayload,
    doc: KnowledgeDocument,
    tenantId: string,
    correlationId: string,
  ): Promise<void> {
    if (this.securityPolicy && user.roles && user.roles.length > 0) {
      const allowedScopes = this.securityPolicy.resolveAllowedVisibilityScopes(user.roles);
      if (!allowedScopes.includes(doc.visibilityScope)) {
        await this.safeAudit({
          user,
          tenantId,
          eventType: 'DOCUMENT_DELETION_DENIED',
          resourceId: doc.id.value,
          outcome: 'DENIED',
          reasonCode: 'VISIBILITY_SCOPE_FORBIDDEN',
          correlationId,
        });
        throw new ForbiddenException(
          'You do not have the required role clearance to delete this document.',
        );
      }
    }

    const actorId = user.id || user.userId || '';
    const canManage = this.resourcePolicy.canManageDocument(
      {
        actorId,
        tenantId,
        roles: user.roles,
        permissions: user.permissions,
      },
      {
        id: doc.id.value,
        tenantId: doc.tenantId,
        uploadedBy: doc.uploadedBy,
        visibilityScope: doc.visibilityScope,
        lifecycleStatus: doc.lifecycleStatus,
        deletedAt: doc.deletedAt,
      },
    );

    if (!canManage) {
      await this.safeAudit({
        user,
        tenantId,
        eventType: 'DOCUMENT_DELETION_DENIED',
        resourceId: doc.id.value,
        outcome: 'DENIED',
        reasonCode: 'INSUFFICIENT_PERMISSIONS',
        correlationId,
      });
      throw new ForbiddenException('You do not have permission to delete this document.');
    }
  }

  private async cancelActiveIngestionJobs(
    tenantId: string,
    documentId: string,
    actorId: string,
  ): Promise<void> {
    const docJobs = await this.ingestionJobRepo.findByDocumentId(tenantId, documentId);
    for (const ingJob of docJobs) {
      if (
        ingJob.status === IngestionStatus.UPLOADED ||
        ingJob.status === IngestionStatus.VALIDATING ||
        ingJob.status === IngestionStatus.PROCESSING ||
        ingJob.status === IngestionStatus.INDEXING
      ) {
        ingJob.cancel(`Document '${documentId}' deletion requested by '${actorId}'.`);
        await this.ingestionJobRepo.save(ingJob);
      }
    }
  }

  private classifyFailure(err: unknown): DeletionFailureClassification {
    const name = err instanceof Error ? err.name : '';
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();

    if (
      name === 'StorageTenantAccessDeniedError' ||
      name === 'DocumentValidationException' ||
      msg.includes('legal hold') ||
      msg.includes('permission') ||
      msg.includes('tenant mismatch')
    ) {
      return 'PERMANENT';
    }
    return 'TRANSIENT';
  }

  private computeNextRetryAt(attemptCount: number): Date {
    const baseMs = 60_000; // 1 minute
    const maxMs = 900_000; // 15 minutes
    const expMs = Math.min(baseMs * Math.pow(2, Math.max(0, attemptCount - 1)), maxMs);
    const jitter = Math.floor(Math.random() * 5_000);
    return new Date(Date.now() + expMs + jitter);
  }

  private sanitizeErrorMessage(msg: string): string {
    return msg
      .replace(/[A-Za-z]:\\[^\s"']+/g, '[PATH_REDACTED]')
      .replace(/\/(?:app|tmp|var|home|Users)\/[^\s"']+/g, '[PATH_REDACTED]')
      .replace(/(postgres(?:ql)?|redis):\/\/[^\s"']+/gi, '[URI_REDACTED]')
      .slice(0, 500);
  }

  private async isStorageKeyShared(
    storageKey: string,
    excludingDocumentId: string,
  ): Promise<boolean> {
    if (!this.prisma || !('documentVersion' in this.prisma)) {
      return false;
    }
    const refCount = await this.prisma.documentVersion.count({
      where: {
        storageKey,
        documentId: { not: excludingDocumentId },
        status: { not: 'DELETED' },
      },
    });
    return refCount > 0;
  }

  private async redactDerivedConversationArtifacts(
    tenantId: string,
    documentId: string,
  ): Promise<void> {
    if (!this.prisma) return;

    if ('aiConversationCitation' in this.prisma) {
      await this.prisma.aiConversationCitation.updateMany({
        where: { tenantId, documentId },
        data: { excerpt: '[REDACTED: SOURCE DOCUMENT DELETED]' },
      });
    }

    if ('aiConversationMessage' in this.prisma) {
      const messagesWithCitations = await this.prisma.aiConversationMessage.findMany({
        where: {
          tenantId,
          citations: { some: { documentId } },
        },
        select: { id: true, sources: true },
      });

      for (const msg of messagesWithCitations) {
        if (!Array.isArray(msg.sources)) continue;
        const scrubbedSources = msg.sources.map((entry: unknown) => {
          if (
            entry &&
            typeof entry === 'object' &&
            (entry as Record<string, unknown>).documentId === documentId
          ) {
            return {
              ...(entry as Record<string, unknown>),
              documentTitle: '[DELETED DOCUMENT]',
              excerpt: '[REDACTED: SOURCE DOCUMENT DELETED]',
              sourceUnavailable: true,
            };
          }
          return entry;
        });

        await this.prisma.aiConversationMessage.update({
          where: { id: msg.id },
          data: { sources: scrubbedSources as object },
        });
      }
    }
  }

  private async deleteStorageObjectIdempotent(tenantId: string, key: string): Promise<void> {
    try {
      await this.storagePort.delete(tenantId, key);
    } catch (err: unknown) {
      if (
        err instanceof StorageFileNotFoundError ||
        (err instanceof Error && err.name === 'StorageFileNotFoundError')
      ) {
        return; // Idempotent: already absent
      }
      throw err;
    }
  }

  private async safeAudit(params: {
    user: AuthenticatedUserPayload | null;
    tenantId: string;
    eventType: SecurityAuditEventType;
    resourceId: string;
    outcome: SecurityAuditOutcome;
    reasonCode: string;
    correlationId: string;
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
        sourceChannel: params.user ? 'API' : 'WORKER',
        actor: params.user
          ? {
              actorType: 'USER',
              actorId: params.user.id || params.user.userId || null,
              actorRoles: params.user.roles ?? [],
              tenantId: params.tenantId,
            }
          : {
              actorType: 'WORKER',
              actorId: 'deletion-orchestration-worker',
              actorRoles: [],
              tenantId: params.tenantId,
            },
        metadata: params.metadata ?? {},
      });
    } catch (err) {
      this.logger.warn(`Failed recording deletion audit event '${params.eventType}': ${err}`);
    }
  }
}
