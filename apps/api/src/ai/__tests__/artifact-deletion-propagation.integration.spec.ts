import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentFormat,
  DocumentLifecycleStatus,
  KnowledgeDocument,
  VisibilityScope,
} from '@kinergy-platform/core';
import { LocalStorageAdapter } from '../../platform/storage/adapters/local-storage.adapter';
import { DeletionOrchestrationService } from '../services/deletion-orchestration.service';
import { TempFileStorageService } from '../services/temp-file-storage.service';

describe('AI-10.8-06: Complete Knowledge Artifact Deletion Propagation (Integration)', () => {
  const tenantId = 'tenant-int-1';
  const adminUser = {
    userId: 'admin-1',
    tenantId,
    roles: ['Owner'],
    permissions: ['ai.documents.manage'],
  } as any;

  let tempStorageRoot: string;
  let tempScratchRoot: string;
  let localStorage: LocalStorageAdapter;
  let tempFileStorage: TempFileStorageService;

  beforeEach(async () => {
    tempStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-obj-store-'));
    tempScratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-scratch-'));
    localStorage = new LocalStorageAdapter({
      provider: 'local',
      localRoot: tempStorageRoot,
      signedUrlExpirationSeconds: 300,
      maxFileSizeBytes: 10 * 1024 * 1024,
    } as any);
    tempFileStorage = new TempFileStorageService({
      scratchRoot: tempScratchRoot,
      maxAgeMs: 1,
    });
  });

  afterEach(async () => {
    await fs.rm(tempStorageRoot, { recursive: true, force: true });
    await fs.rm(tempScratchRoot, { recursive: true, force: true });
  });

  it('deletes multi-version files, manifests, temp scratch, chunks, vectors, and redacts message sources while isolating other docs', async () => {
    // 1. Upload v1, v2, and manifests for target doc + an unrelated doc to real LocalStorageAdapter
    const v1Obj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'v1-uuid.pdf',
      Buffer.from('v1 pdf bytes'),
      'application/pdf',
    );
    const v2Obj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'v2-uuid.pdf',
      Buffer.from('v2 pdf bytes'),
      'application/pdf',
    );
    const otherObj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'other-doc.pdf',
      Buffer.from('other doc bytes'),
      'application/pdf',
    );

    const doc = KnowledgeDocument.create({
      title: 'Multi-Version Protocol',
      tenantId,
      uploadedBy: 'admin-1',
      visibilityScope: VisibilityScope.ALL_STAFF,
      initialVersion: {
        // Attempted path traversal in originalFileName must never affect storage deletion path
        originalFileName: '../../other-doc.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 12,
        checksum: 'a'.repeat(64),
        storageKey: v1Obj.key,
      },
    });
    const v1 = doc.getCurrentVersion()!;
    const v2 = doc.addVersion({
      originalFileName: 'v2.pdf',
      mimeType: DocumentFormat.PDF,
      fileSize: 12,
      checksum: 'b'.repeat(64),
      storageKey: v2Obj.key,
    });

    const manifest1Obj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      `processing-result-${doc.id.value}-${v1.id}.json`,
      Buffer.from('{"chunks":2}'),
      'application/json',
    );
    const manifest2Obj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      `processing-result-${doc.id.value}-${v2.id}.json`,
      Buffer.from('{"chunks":3}'),
      'application/json',
    );

    // Create stale temp scratch file
    const scratchDir = await tempFileStorage.createIsolatedTempDir(tenantId);
    await tempFileStorage.writeTempFile(scratchDir, Buffer.from('extracted text'), 'txt');
    await new Promise((r) => setTimeout(r, 15));

    // Setup persistence mocks with verification state
    const docs = new Map<string, KnowledgeDocument>([[doc.id.value, doc]]);
    const deletionJobs = new Map<string, DocumentDeletionJob>();
    const chunksByVersion = new Map<string, number>([
      [v1.id, 2],
      [v2.id, 3],
    ]);
    let remainingEmbeddings = 5;
    let citationExcerpt = 'Sensitive clinical excerpt';
    let messageSources: unknown[] = [
      { documentId: doc.id.value, documentTitle: 'Multi-Version Protocol', excerpt: 'Sensitive' },
      { documentId: 'other-doc-id', documentTitle: 'Other Doc', excerpt: 'Keep me' },
    ];

    const prismaMock = {
      documentVersion: { count: jest.fn(async () => 0) },
      documentEmbedding: { count: jest.fn(async () => remainingEmbeddings) },
      aiConversationCitation: {
        updateMany: jest.fn(async ({ data }: any) => {
          citationExcerpt = data.excerpt;
          return { count: 1 };
        }),
      },
      aiConversationMessage: {
        findMany: jest.fn(async () => [{ id: 'msg-1', sources: messageSources }]),
        update: jest.fn(async ({ data }: any) => {
          messageSources = data.sources;
          return { id: 'msg-1' };
        }),
      },
    } as any;

    const service = new DeletionOrchestrationService(
      {
        findById: jest.fn(async (_t: string, id: string) => docs.get(id) ?? null),
        save: jest.fn(async (d: KnowledgeDocument) => {
          docs.set(d.id.value, d);
          return d;
        }),
      } as any,
      {
        save: jest.fn(async (j: DocumentDeletionJob) => {
          deletionJobs.set(j.id, j);
          return j;
        }),
        findById: jest.fn(async (_t: string, id: string) => deletionJobs.get(id) ?? null),
        findActiveByDocumentId: jest.fn(async () => {
          for (const j of deletionJobs.values()) {
            if (j.status !== DocumentDeletionJobStatus.COMPLETED) return j;
          }
          return null;
        }),
        findLatestByDocumentId: jest.fn(async () => null),
      } as any,
      { findByDocumentId: jest.fn(async () => []), save: jest.fn() } as any,
      localStorage,
      {
        deleteByVersionId: jest.fn(async (_t: string, verId: string) => {
          const prev = chunksByVersion.get(verId) ?? 0;
          chunksByVersion.set(verId, 0);
          return prev;
        }),
        countByVersionId: jest.fn(
          async (_t: string, verId: string) => chunksByVersion.get(verId) ?? 0,
        ),
      } as any,
      {
        cleanupDocumentVectors: jest.fn(async () => {
          remainingEmbeddings = 0;
          return { tenantId, documentId: doc.id.value, cancelledJobs: 0, deletedVectors: 5 };
        }),
      } as any,
      undefined,
      prismaMock,
      undefined,
      tempFileStorage,
    );

    const req = await service.requestDeletion(doc.id.value, adminUser);
    const completed = await service.executeDeletionJob(req.operationId, tenantId);

    expect(completed.status).toBe(DocumentDeletionJobStatus.COMPLETED);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);

    // Real disk files for v1, v2, and manifests are gone
    expect(await localStorage.exists(tenantId, v1Obj.key)).toBe(false);
    expect(await localStorage.exists(tenantId, v2Obj.key)).toBe(false);
    expect(await localStorage.exists(tenantId, manifest1Obj.key)).toBe(false);
    expect(await localStorage.exists(tenantId, manifest2Obj.key)).toBe(false);

    // Unrelated document's file on disk is untouched (cross-document isolation)
    expect(await localStorage.exists(tenantId, otherObj.key)).toBe(true);

    // Citation & message sources scrubbed, while other-doc-id entry is preserved
    expect(citationExcerpt).toBe('[REDACTED: SOURCE DOCUMENT DELETED]');
    expect((messageSources[0] as any).sourceUnavailable).toBe(true);
    expect((messageSources[0] as any).excerpt).toBe('[REDACTED: SOURCE DOCUMENT DELETED]');
    expect((messageSources[1] as any).excerpt).toBe('Keep me');

    // Idempotent duplicate execution succeeds cleanly
    const duplicateRun = await service.executeDeletionJob(req.operationId, tenantId);
    expect(duplicateRun.status).toBe(DocumentDeletionJobStatus.COMPLETED);
  });

  it('protects shared storage objects from deletion when another active DocumentVersion references the same key', async () => {
    const sharedObj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'shared-blob.pdf',
      Buffer.from('shared bytes'),
      'application/pdf',
    );

    const doc = KnowledgeDocument.create({
      title: 'Shared Blob Doc',
      tenantId,
      uploadedBy: 'admin-1',
      initialVersion: {
        originalFileName: 'shared.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 12,
        checksum: 'd'.repeat(64),
        storageKey: sharedObj.key,
      },
    });

    const deletionJobs = new Map<string, DocumentDeletionJob>();
    const prismaMock = {
      documentVersion: { count: jest.fn(async () => 1) }, // 1 other active reference!
      documentEmbedding: { count: jest.fn(async () => 0) },
    } as any;

    const service = new DeletionOrchestrationService(
      { findById: jest.fn(async () => doc), save: jest.fn(async (d) => d) } as any,
      {
        save: jest.fn(async (j: DocumentDeletionJob) => {
          deletionJobs.set(j.id, j);
          return j;
        }),
        findById: jest.fn(async (_t: string, id: string) => deletionJobs.get(id) ?? null),
        findActiveByDocumentId: jest.fn(async () => {
          for (const j of deletionJobs.values()) {
            if (j.status !== DocumentDeletionJobStatus.COMPLETED) return j;
          }
          return null;
        }),
        findLatestByDocumentId: jest.fn(async () => null),
      } as any,
      { findByDocumentId: jest.fn(async () => []), save: jest.fn() } as any,
      localStorage,
      {
        deleteByVersionId: jest.fn(async () => 0),
        countByVersionId: jest.fn(async () => 0),
      } as any,
      {
        cleanupDocumentVectors: jest.fn(async () => ({ cancelledJobs: 0, deletedVectors: 0 })),
      } as any,
      undefined,
      prismaMock,
    );

    const req = await service.requestDeletion(doc.id.value, adminUser);
    const completed = await service.executeDeletionJob(req.operationId, tenantId);

    expect(completed.status).toBe(DocumentDeletionJobStatus.COMPLETED);
    // Shared storage file MUST still exist!
    expect(await localStorage.exists(tenantId, sharedObj.key)).toBe(true);
  });

  it('fails verification when residual chunks or embeddings remain after cleanup', async () => {
    const dummyObj = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'fail.pdf',
      Buffer.from('fail bytes'),
      'application/pdf',
    );
    const doc = KnowledgeDocument.create({
      title: 'Verification Failure Doc',
      tenantId,
      uploadedBy: 'admin-1',
      initialVersion: {
        originalFileName: 'fail.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 12,
        checksum: 'e'.repeat(64),
        storageKey: dummyObj.key,
      },
    });

    const deletionJobs = new Map<string, DocumentDeletionJob>();
    const prismaMock = {
      documentVersion: { count: jest.fn(async () => 0) },
      documentEmbedding: { count: jest.fn(async () => 0) },
    } as any;

    const service = new DeletionOrchestrationService(
      { findById: jest.fn(async () => doc), save: jest.fn(async (d) => d) } as any,
      {
        save: jest.fn(async (j: DocumentDeletionJob) => {
          deletionJobs.set(j.id, j);
          return j;
        }),
        findById: jest.fn(async (_t: string, id: string) => deletionJobs.get(id) ?? null),
        findActiveByDocumentId: jest.fn(async () => {
          for (const j of deletionJobs.values()) {
            if (j.status !== DocumentDeletionJobStatus.COMPLETED) return j;
          }
          return null;
        }),
        findLatestByDocumentId: jest.fn(async () => null),
      } as any,
      { findByDocumentId: jest.fn(async () => []), save: jest.fn() } as any,
      localStorage,
      {
        deleteByVersionId: jest.fn(async () => 1),
        countByVersionId: jest.fn(async () => 2), // Residual chunks detected!
      } as any,
      {
        cleanupDocumentVectors: jest.fn(async () => ({ cancelledJobs: 0, deletedVectors: 0 })),
      } as any,
      undefined,
      prismaMock,
    );

    const req = await service.requestDeletion(doc.id.value, adminUser);
    const failed = await service.executeDeletionJob(req.operationId, tenantId);

    expect(failed.status).toBe(DocumentDeletionJobStatus.RETRY_PENDING);
    expect(failed.hasAnyCompletedStep()).toBe(true);
    expect(failed.chunksCleaned).toBe(false);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETION_FAILED);
    expect(doc.isEligibleForRetrieval()).toBe(false);
  });
});
