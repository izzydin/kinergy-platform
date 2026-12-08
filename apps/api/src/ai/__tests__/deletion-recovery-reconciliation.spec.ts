import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentFormat,
  DocumentLifecycleStatus,
  IngestionJob,
  IngestionStatus,
  KnowledgeDocument,
} from '@kinergy-platform/core';
import { DeletionOrchestrationService } from '../services/deletion-orchestration.service';
import { DeletionReconciliationService } from '../services/deletion-reconciliation.service';
import { StorageTenantAccessDeniedError } from '../../platform/storage/domain/storage.errors';

describe('AI-10.8-08: Deletion Retry, Reconciliation, and Recovery Procedures', () => {
  const tenantId = 'tenant-rec-1';
  const adminUser = {
    userId: 'admin-1',
    tenantId,
    roles: ['Owner'],
    permissions: ['ai.documents.manage'],
  } as any;
  const trainerUser = {
    userId: 'trainer-1',
    tenantId,
    roles: ['Trainer'],
    permissions: ['ai.knowledge.query'],
  } as any;

  function makeDoc(id?: string) {
    return KnowledgeDocument.create({
      id,
      title: 'Confidential Recovery Doc',
      tenantId,
      uploadedBy: 'admin-1',
      initialVersion: {
        originalFileName: 'secret.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'a'.repeat(64),
        storageKey: `tenants/${tenantId}/knowledge_base/2026/12/secret.pdf`,
      },
    });
  }

  function createHarness(opts?: {
    docs?: KnowledgeDocument[];
    jobs?: DocumentDeletionJob[];
    storageError?: Error | null;
    residualEmbeddingsOnDeleted?: number;
  }) {
    const docs = new Map<string, KnowledgeDocument>();
    for (const d of opts?.docs ?? []) docs.set(`${d.tenantId}:${d.id.value}`, d);

    const deletionJobs = new Map<string, DocumentDeletionJob>();
    for (const j of opts?.jobs ?? []) deletionJobs.set(j.id, j);

    const ingestionJobs: IngestionJob[] = [];
    const auditEvents: Array<{ eventType: string; reasonCode: string }> = [];
    let storageErr: Error | null = opts?.storageError ?? null;
    let residualEmbeddings = opts?.residualEmbeddingsOnDeleted ?? 0;

    const docRepo = {
      findById: jest.fn(async (t: string, id: string) => docs.get(`${t}:${id}`) ?? null),
      findAll: jest.fn(async (t: string) =>
        Array.from(docs.values()).filter((d) => d.tenantId === t),
      ),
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
      findById: jest.fn(async (t: string, id: string) => {
        const j = deletionJobs.get(id);
        return j && j.tenantId === t ? j : null;
      }),
      findActiveByDocumentId: jest.fn(async (t: string, dId: string) => {
        for (const j of deletionJobs.values()) {
          if (
            j.tenantId === t &&
            j.documentId === dId &&
            j.status !== DocumentDeletionJobStatus.COMPLETED
          ) {
            return j;
          }
        }
        return null;
      }),
      findLatestByDocumentId: jest.fn(async (t: string, dId: string) => {
        for (const j of deletionJobs.values()) {
          if (j.tenantId === t && j.documentId === dId) return j;
        }
        return null;
      }),
      findPendingOrRetryable: jest.fn(async () =>
        Array.from(deletionJobs.values()).filter((j) =>
          [
            DocumentDeletionJobStatus.ACCEPTED,
            DocumentDeletionJobStatus.RETRY_PENDING,
            DocumentDeletionJobStatus.FAILED,
            DocumentDeletionJobStatus.PARTIAL_FAILED,
          ].includes(j.status),
        ),
      ),
      findDueRetries: jest.fn(async (now: Date) =>
        Array.from(deletionJobs.values()).filter(
          (j) =>
            j.status === DocumentDeletionJobStatus.ACCEPTED ||
            (j.status === DocumentDeletionJobStatus.RETRY_PENDING &&
              (!j.nextRetryAt || j.nextRetryAt <= now)),
        ),
      ),
      findStaleInProgress: jest.fn(async (olderThan: Date) =>
        Array.from(deletionJobs.values()).filter(
          (j) =>
            j.status === DocumentDeletionJobStatus.IN_PROGRESS &&
            j.lastAttemptAt &&
            j.lastAttemptAt < olderThan,
        ),
      ),
      listByTenantId: jest.fn(async (t: string) =>
        Array.from(deletionJobs.values()).filter((j) => j.tenantId === t),
      ),
    } as any;

    const ingestionJobRepo = {
      findByDocumentId: jest.fn(async (t: string, dId: string) =>
        ingestionJobs.filter((j) => j.tenantId === t && j.documentId === dId),
      ),
      save: jest.fn(async (j: IngestionJob) => j),
    } as any;

    const storagePort = {
      delete: jest.fn(async () => {
        if (storageErr) throw storageErr;
      }),
      exists: jest.fn(async () => false),
    } as any;

    const cleanupService = {
      cleanupDocumentVectors: jest.fn(async () => {
        const deleted = residualEmbeddings;
        residualEmbeddings = 0;
        return { tenantId, documentId: 'doc', cancelledJobs: 0, deletedVectors: deleted };
      }),
    } as any;

    const prismaMock = {
      documentVersion: { count: jest.fn(async () => 0) },
      documentEmbedding: { count: jest.fn(async () => residualEmbeddings) },
      knowledgeChunk: {
        count: jest.fn(async () => 0),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
      aiConversationCitation: { updateMany: jest.fn(async () => ({ count: 0 })) },
      aiConversationMessage: { findMany: jest.fn(async () => []), update: jest.fn() },
    } as any;

    const auditService = {
      recordIndependent: jest.fn(async (input: any) => {
        auditEvents.push({ eventType: input.eventType, reasonCode: input.reasonCode });
        return input;
      }),
    } as any;

    const orchestration = new DeletionOrchestrationService(
      docRepo,
      deletionJobRepo,
      ingestionJobRepo,
      storagePort,
      {
        deleteByVersionId: jest.fn(async () => 0),
        countByVersionId: jest.fn(async () => 0),
      } as any,
      cleanupService,
      undefined,
      prismaMock,
      auditService,
    );

    const reconciliation = new DeletionReconciliationService(
      docRepo,
      deletionJobRepo,
      ingestionJobRepo,
      orchestration,
      cleanupService,
      prismaMock,
      auditService,
    );

    return {
      orchestration,
      reconciliation,
      deletionJobRepo,
      ingestionJobs,
      auditEvents,
      setStorageError: (err: Error | null) => {
        storageErr = err;
      },
    };
  }

  it('classifies transient storage failure as RETRY_PENDING with sanitized error and bounded backoff, then completes on retry', async () => {
    const doc = makeDoc();
    const h = createHarness({
      docs: [doc],
      storageError: new Error('ETIMEDOUT reading C:\\internal\\secret\\path\\file.pdf'),
    });

    const req = await h.orchestration.requestDeletion(doc.id.value, adminUser);
    const failedJob = await h.orchestration.executeDeletionJob(req.operationId, tenantId);

    expect(failedJob.status).toBe(DocumentDeletionJobStatus.RETRY_PENDING);
    expect(failedJob.failureClassification).toBe('TRANSIENT');
    expect(failedJob.nextRetryAt).not.toBeNull();
    expect(failedJob.lastErrorMessage).toContain('[PATH_REDACTED]');
    expect(failedJob.lastErrorMessage).not.toContain('C:\\internal');
    expect(doc.isEligibleForRetrieval()).toBe(false);

    // Clear transient error and retry
    h.setStorageError(null);
    const retried = await h.reconciliation.adminRetryDeletion(req.operationId, adminUser);
    expect(retried.status).toBe(DocumentDeletionJobStatus.COMPLETED);
    expect(retried.attemptCount).toBe(2);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);
  });

  it('classifies permanent failure or exhausted attempts as MANUAL_INTERVENTION_REQUIRED without unbounded loops', async () => {
    const doc = makeDoc();
    const h = createHarness({
      docs: [doc],
      storageError: new StorageTenantAccessDeniedError('bad-key', tenantId),
    });

    const req = await h.orchestration.requestDeletion(doc.id.value, adminUser);
    const job = await h.orchestration.executeDeletionJob(req.operationId, tenantId);

    expect(job.status).toBe(DocumentDeletionJobStatus.MANUAL_INTERVENTION_REQUIRED);
    expect(job.failureClassification).toBe('PERMANENT');
    expect(job.nextRetryAt).toBeNull();
    expect(doc.isEligibleForRetrieval()).toBe(false);

    // processDueRetries must NOT pick up MANUAL_INTERVENTION_REQUIRED
    const processed = await h.reconciliation.processDueRetries(10);
    expect(processed).toBe(0);
  });

  it('recovers missing deletion jobs, crashed IN_PROGRESS jobs, and orphaned vectors during reconciliation (idempotently)', async () => {
    // Doc 1: DELETION_PENDING with NO deletion job (missing job)
    const missingJobDoc = makeDoc();
    missingJobDoc.softDelete('admin-1');

    // Doc 2: DELETION_IN_PROGRESS with stale IN_PROGRESS job (worker crash)
    const crashedDoc = makeDoc();
    crashedDoc.softDelete('admin-1');
    crashedDoc.startDeletion();
    const staleJob = DocumentDeletionJob.reconstitute({
      id: 'stale-job-1',
      tenantId,
      documentId: crashedDoc.id.value,
      requestedBy: 'admin-1',
      correlationId: 'corr-stale',
      status: DocumentDeletionJobStatus.IN_PROGRESS,
      deletionScope: 'FULL_DOCUMENT',
      targetVersionIds: [crashedDoc.getCurrentVersion()!.id],
      attemptCount: 1,
      maxAttempts: 5,
      vectorsCleaned: true,
      chunksCleaned: false,
      storageCleaned: false,
      citationsRedacted: false,
      failureClassification: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      requestedAt: new Date(Date.now() - 600_000),
      lastAttemptAt: new Date(Date.now() - 600_000),
      nextRetryAt: null,
      startedAt: new Date(Date.now() - 600_000),
      completedAt: null,
      updatedAt: new Date(Date.now() - 600_000),
    });

    // Doc 3: DELETED doc with residual orphaned embeddings
    const orphanDoc = makeDoc();
    orphanDoc.softDelete('admin-1');
    orphanDoc.startDeletion();
    orphanDoc.completeDeletion();

    const h = createHarness({
      docs: [missingJobDoc, crashedDoc, orphanDoc],
      jobs: [staleJob],
      residualEmbeddingsOnDeleted: 3,
    });

    const report1 = await h.reconciliation.reconcileTenantDeletions(tenantId, 300_000);
    expect(report1.missingJobsCreated).toBe(1);
    expect(report1.staleJobsRecovered).toBe(1);
    expect(report1.orphanedArtifactsCleaned).toBe(1);
    expect(report1.jobsRetried).toBe(2);
    expect(missingJobDoc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);
    expect(crashedDoc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);

    // Repeated reconciliation is idempotent (0 additional changes)
    const report2 = await h.reconciliation.reconcileTenantDeletions(tenantId, 300_000);
    expect(report2.missingJobsCreated).toBe(0);
    expect(report2.staleJobsRecovered).toBe(0);
    expect(report2.orphanedArtifactsCleaned).toBe(0);
    expect(report2.jobsRetried).toBe(0);
  });

  it('enforces authorization on administrative retry and rejects completed or cross-tenant operations', async () => {
    const doc = makeDoc();
    const h = createHarness({ docs: [doc] });
    const req = await h.orchestration.requestDeletion(doc.id.value, adminUser);

    await expect(h.reconciliation.adminRetryDeletion(req.operationId, trainerUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      h.reconciliation.adminRetryDeletion(req.operationId, {
        ...adminUser,
        tenantId: 'other-tenant',
      }),
    ).rejects.toThrow(NotFoundException);

    // Complete job, then verify adminRetryDeletion rejects completed job
    await h.orchestration.executeDeletionJob(req.operationId, tenantId);
    await expect(h.reconciliation.adminRetryDeletion(req.operationId, adminUser)).rejects.toThrow(
      ConflictException,
    );
  });

  it('replays post-restore deletion tombstones to suppress reappeared documents and purge restored vectors', async () => {
    const restoredActiveDoc = makeDoc(); // Reappeared as ACTIVE from an older pg_dump
    const h = createHarness({ docs: [restoredActiveDoc], residualEmbeddingsOnDeleted: 4 });
    const restoredIngJob = IngestionJob.create({
      tenantId,
      documentId: restoredActiveDoc.id.value,
      documentVersionId: restoredActiveDoc.getCurrentVersion()!.id,
    });
    h.ingestionJobs.push(restoredIngJob);

    const report = await h.reconciliation.reconcilePostRestore(tenantId, [
      { documentId: restoredActiveDoc.id.value, operationId: 'old-op-1', deletedAt: new Date() },
    ]);

    expect(report.documentsSuppressed).toBe(1);
    expect(report.vectorsPurged).toBe(4);
    expect(restoredActiveDoc.isEligibleForRetrieval()).toBe(false);
    expect(restoredIngJob.status).toBe(IngestionStatus.CANCELLED);
    expect(
      h.auditEvents.some(
        (e) =>
          e.eventType === 'DOCUMENT_DELETION_RECONCILIATION_COMPLETED' &&
          e.reasonCode === 'POST_RESTORE_RECONCILIATION',
      ),
    ).toBe(true);
  });

  it('exposes safe operational monitoring metrics without leaking document titles or paths', async () => {
    const doc1 = makeDoc();
    const h = createHarness({ docs: [doc1], storageError: new Error('timeout') });
    const req = await h.orchestration.requestDeletion(doc1.id.value, adminUser);
    await h.orchestration.executeDeletionJob(req.operationId, tenantId);

    const metrics = await h.reconciliation.getOperationalMetrics(tenantId);
    expect(metrics.pendingCount).toBe(1);
    expect(metrics.retryPendingCount).toBe(1);
    expect(metrics.oldestPendingAt).not.toBeNull();
    expect(JSON.stringify(metrics)).not.toContain('Confidential Recovery Doc');
    expect(JSON.stringify(metrics)).not.toContain('secret.pdf');
  });
});
