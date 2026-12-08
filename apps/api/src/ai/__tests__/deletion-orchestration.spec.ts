import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentFormat,
  DocumentLifecycleStatus,
  IngestionJob,
  IngestionStatus,
  KnowledgeDocument,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DeletionOrchestrationService } from '../services/deletion-orchestration.service';
import { StorageFileNotFoundError } from '../../platform/storage/domain/storage.errors';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';

describe('AI-10.8-05: Secure Document Deletion Orchestration', () => {
  const tenantA = 'tenant-alpha';
  const tenantB = 'tenant-beta';
  const adminUser = {
    userId: 'admin-1',
    tenantId: tenantA,
    roles: ['Owner'],
    permissions: ['ai.documents.manage'],
  } as any;
  const trainerUser = {
    userId: 'trainer-1',
    tenantId: tenantA,
    roles: ['Trainer'],
    permissions: ['ai.documents.upload', 'ai.knowledge.query'],
  } as any;

  function makeDoc(overrides?: {
    tenantId?: string;
    uploadedBy?: string;
    scope?: VisibilityScope;
    legalHold?: boolean;
  }) {
    const doc = KnowledgeDocument.create({
      title: 'Governed Protocol',
      tenantId: overrides?.tenantId ?? tenantA,
      uploadedBy: overrides?.uploadedBy ?? 'other-user',
      visibilityScope: overrides?.scope ?? VisibilityScope.ALL_STAFF,
      initialVersion: {
        originalFileName: 'protocol.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 512,
        checksum: 'c'.repeat(64),
        storageKey: `${overrides?.tenantId ?? tenantA}/knowledge_base/protocol.pdf`,
      },
    });
    if (overrides?.legalHold) {
      doc.setLegalHold(true, 'Active clinical audit');
    }
    return doc;
  }

  function createHarness(doc: KnowledgeDocument | null, opts?: { failStorageOnce?: boolean }) {
    const docs = new Map<string, KnowledgeDocument>();
    if (doc) docs.set(`${doc.tenantId}:${doc.id.value}`, doc);

    const deletionJobs = new Map<string, DocumentDeletionJob>();
    const ingestionJobs: IngestionJob[] = [];
    if (doc) {
      const v = doc.getCurrentVersion()!;
      ingestionJobs.push(
        IngestionJob.create({
          tenantId: doc.tenantId,
          documentId: doc.id.value,
          documentVersionId: v.id,
        }),
      );
    }

    const auditEvents: Array<{ eventType: string; outcome: string; reasonCode: string }> = [];
    let storageFailRemaining = opts?.failStorageOnce ? 1 : 0;

    const docRepo = {
      findById: jest.fn(async (tId: string, dId: string) => docs.get(`${tId}:${dId}`) ?? null),
      save: jest.fn(async (d: KnowledgeDocument) => {
        docs.set(`${d.tenantId}:${d.id.value}`, d);
        return d;
      }),
    } as any;

    const deletionJobRepo = {
      save: jest.fn(async (j: DocumentDeletionJob) => {
        deletionJobs.set(j.id, j);
        return j;
      }),
      findById: jest.fn(async (tId: string, opId: string) => {
        const j = deletionJobs.get(opId);
        return j && j.tenantId === tId ? j : null;
      }),
      findActiveByDocumentId: jest.fn(async (tId: string, dId: string) => {
        for (const j of deletionJobs.values()) {
          if (
            j.tenantId === tId &&
            j.documentId === dId &&
            j.status !== DocumentDeletionJobStatus.COMPLETED
          ) {
            return j;
          }
        }
        return null;
      }),
      findLatestByDocumentId: jest.fn(async (tId: string, dId: string) => {
        for (const j of deletionJobs.values()) {
          if (j.tenantId === tId && j.documentId === dId) return j;
        }
        return null;
      }),
    } as any;

    const ingestionJobRepo = {
      findByDocumentId: jest.fn(async (tId: string, dId: string) =>
        ingestionJobs.filter((j) => j.tenantId === tId && j.documentId === dId),
      ),
      save: jest.fn(async (j: IngestionJob) => j),
    } as any;

    const storagePort = {
      delete: jest.fn(async (_tId: string, key: string) => {
        if (storageFailRemaining > 0) {
          storageFailRemaining -= 1;
          throw new Error('S3 transient network timeout');
        }
        if (key.includes('processing-result-')) {
          throw new StorageFileNotFoundError(key, _tId);
        }
      }),
      exists: jest.fn(async () => false),
    } as any;

    const chunkRepo = {
      deleteByVersionId: jest.fn(async () => 3),
      countByVersionId: jest.fn(async () => 0),
    } as any;

    const cleanupService = {
      cleanupDocumentVectors: jest.fn(async () => ({
        tenantId: doc?.tenantId ?? tenantA,
        documentId: doc?.id.value ?? 'none',
        cancelledJobs: 0,
        deletedVectors: 5,
      })),
    } as any;

    const securityPolicy = new RetrievalSecurityPolicyService(docRepo);
    const auditService = {
      recordIndependent: jest.fn(async (input: any) => {
        auditEvents.push({
          eventType: input.eventType,
          outcome: input.outcome,
          reasonCode: input.reasonCode,
        });
        return input;
      }),
    } as any;

    const service = new DeletionOrchestrationService(
      docRepo,
      deletionJobRepo,
      ingestionJobRepo,
      storagePort,
      chunkRepo,
      cleanupService,
      securityPolicy,
      undefined,
      auditService,
    );

    return {
      service,
      docRepo,
      deletionJobRepo,
      ingestionJobRepo,
      storagePort,
      chunkRepo,
      cleanupService,
      auditEvents,
      ingestionJobs,
    };
  }

  it('executes authorized deletion, immediately disables retrieval, cancels ingestion, and emits audit events', async () => {
    const doc = makeDoc();
    const h = createHarness(doc);

    const res = await h.service.requestDeletion(doc.id.value, adminUser);

    expect(res.accepted).toBe(true);
    expect(res.completed).toBe(false);
    expect(res.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETION_PENDING);
    expect(doc.isEligibleForRetrieval()).toBe(false);
    expect(h.ingestionJobs[0]!.status).toBe(IngestionStatus.CANCELLED);
    expect(h.cleanupService.cleanupDocumentVectors).toHaveBeenCalledTimes(1);
    expect(h.auditEvents.map((e) => e.eventType)).toEqual([
      'DOCUMENT_DELETION_REQUESTED',
      'DOCUMENT_DELETION_ACCEPTED',
      'DOCUMENT_DELETED',
    ]);
  });

  it('denies unauthorized deletion (insufficient role/ownership) and emits DOCUMENT_DELETION_DENIED', async () => {
    const doc = makeDoc({ uploadedBy: 'other-user', scope: VisibilityScope.CLINICAL_STAFF });
    const h = createHarness(doc);

    await expect(h.service.requestDeletion(doc.id.value, trainerUser)).rejects.toThrow(
      ForbiddenException,
    );
    expect(doc.isEligibleForRetrieval()).toBe(true);
    expect(h.auditEvents[0]?.eventType).toBe('DOCUMENT_DELETION_DENIED');
  });

  it('rejects cross-tenant deletion with NotFoundException (anti-enumeration)', async () => {
    const doc = makeDoc({ tenantId: tenantB });
    const h = createHarness(doc);

    await expect(h.service.requestDeletion(doc.id.value, adminUser)).rejects.toThrow(
      NotFoundException,
    );
    expect(doc.isEligibleForRetrieval()).toBe(true);
    expect(h.auditEvents[0]?.eventType).toBe('DOCUMENT_DELETION_DENIED');
  });

  it('blocks deletion when legal hold is active', async () => {
    const doc = makeDoc({ legalHold: true });
    const h = createHarness(doc);

    await expect(h.service.requestDeletion(doc.id.value, adminUser)).rejects.toThrow(
      ConflictException,
    );
    expect(doc.isEligibleForRetrieval()).toBe(true);
    expect(h.auditEvents[0]?.reasonCode).toBe('LEGAL_HOLD_ACTIVE');
  });

  it('handles duplicate and retried deletion requests idempotently using the same operationId', async () => {
    const doc = makeDoc();
    const h = createHarness(doc);

    const first = await h.service.requestDeletion(doc.id.value, adminUser);
    const second = await h.service.requestDeletion(doc.id.value, adminUser);

    expect(second.operationId).toBe(first.operationId);
    expect(second.accepted).toBe(true);
    expect(h.deletionJobRepo.save).toHaveBeenCalledTimes(2); // initial ACCEPTED + vectorsCleaned update
  });

  it('propagates deletion job publication failure without emitting DOCUMENT_DELETION_ACCEPTED', async () => {
    const doc = makeDoc();
    const h = createHarness(doc);
    h.deletionJobRepo.save = jest.fn(async () => {
      throw new Error('DB connection lost during outbox write');
    });

    await expect(h.service.requestDeletion(doc.id.value, adminUser)).rejects.toThrow(
      'DB connection lost during outbox write',
    );
    expect(h.auditEvents.some((e) => e.eventType === 'DOCUMENT_DELETION_ACCEPTED')).toBe(false);
  });

  it('preserves completed cleanup steps on partial failure, keeps retrieval disabled, and completes on retry', async () => {
    const doc = makeDoc();
    const h = createHarness(doc, { failStorageOnce: true });

    const req = await h.service.requestDeletion(doc.id.value, adminUser);
    const failedJob = await h.service.executeDeletionJob(req.operationId, tenantA);

    expect(failedJob.status).toBe(DocumentDeletionJobStatus.RETRY_PENDING);
    expect(failedJob.vectorsCleaned).toBe(true);
    expect(failedJob.storageCleaned).toBe(false);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETION_FAILED);
    expect(doc.isEligibleForRetrieval()).toBe(false);
    expect(h.auditEvents.some((e) => e.eventType === 'DOCUMENT_DELETION_FAILED')).toBe(true);

    // Retry via requestDeletion -> transitions PARTIAL_FAILED -> ACCEPTED with same operationId
    const retried = await h.service.requestDeletion(doc.id.value, adminUser);
    expect(retried.operationId).toBe(req.operationId);
    expect(h.auditEvents.some((e) => e.eventType === 'DOCUMENT_DELETION_RETRY_REQUESTED')).toBe(
      true,
    );

    // Execute retry -> succeeds and reaches terminal DELETED
    const completedJob = await h.service.executeDeletionJob(req.operationId, tenantA);
    expect(completedJob.status).toBe(DocumentDeletionJobStatus.COMPLETED);
    expect(completedJob.storageCleaned).toBe(true);
    expect(completedJob.chunksCleaned).toBe(true);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);
    expect(h.auditEvents.some((e) => e.eventType === 'DOCUMENT_DELETION_COMPLETED')).toBe(true);
  });
});
