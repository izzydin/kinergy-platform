import {
  AiResourceAuthorizationPolicy,
  DocumentFormat,
  DocumentLifecycleStatus,
  DocumentVersionStatus,
  IngestionJob,
  IngestionStatus,
  KnowledgeDocument,
  RetrievalCriteria,
  RetrievalQuery,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '@kinergy-platform/core/server';
import { IngestionOrchestratorService } from '../services/ingestion-orchestrator.service';
import { AiDocumentController } from '../controllers/ai-document.controller';

describe('AI-10.8-04: Document Lifecycle and Version Governance', () => {
  const tenantId = 'tenant-1';
  const userId = 'admin-1';
  const checksum1 = 'a'.repeat(64);
  const checksum2 = 'b'.repeat(64);

  it('activates document version only when ingestion completes on an ACTIVE document', async () => {
    const doc = KnowledgeDocument.create({
      title: 'Clinical SOP',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'sop-v1.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 1024,
        checksum: checksum1,
        storageKey: `${tenantId}/sop-v1.pdf`,
      },
    });
    const version = doc.getCurrentVersion()!;
    expect(doc.activeVersionId).toBeNull();
    expect(version.status).toBe(DocumentVersionStatus.PENDING);

    const job = IngestionJob.create({
      tenantId,
      documentId: doc.id.value,
      documentVersionId: version.id,
    });

    const jobRepo = {
      findById: jest.fn(async () => job),
      save: jest.fn(async (j: IngestionJob) => j),
    } as any;

    const docRepo = {
      findById: jest.fn(async () => doc),
      save: jest.fn(async (d: KnowledgeDocument) => d),
    } as any;

    const storagePort = {
      exists: jest.fn(async () => true),
      download: jest.fn(async () => ({
        data: Buffer.from('hello world'),
        mimeType: 'application/pdf',
      })),
    } as any;

    // Override checksum check by matching sha256 of 'hello world'
    const crypto = await import('crypto');
    const actualChecksum = crypto
      .createHash('sha256')
      .update(Buffer.from('hello world'))
      .digest('hex');
    const vWithHash = doc.addVersion({
      originalFileName: 'sop-v2.pdf',
      mimeType: DocumentFormat.PDF,
      fileSize: 11,
      checksum: actualChecksum,
      storageKey: `${tenantId}/sop-v2.pdf`,
    });
    const job2 = IngestionJob.create({
      tenantId,
      documentId: doc.id.value,
      documentVersionId: vWithHash.id,
    });
    jobRepo.findById = jest.fn(async () => job2);

    const orchestrator = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      { indexDocument: jest.fn(async () => ({ indexed: true, chunkCount: 1 })) } as any,
      { processDocument: jest.fn(async () => ({ chunkCount: 1 })) } as any,
    );

    const result = await orchestrator.processJob(job2.id, tenantId);
    expect(result.status).toBe(IngestionStatus.READY);
    expect(doc.activeVersionId).toBe(vWithHash.id);
    expect(doc.getVersionById(vWithHash.id)?.status).toBe(DocumentVersionStatus.ACTIVE);
  });

  it('prevents background ingestion from activating a version or reactivating a document deleted mid-ingestion', async () => {
    const crypto = await import('crypto');
    const payload = Buffer.from('test content');
    const checksum = crypto.createHash('sha256').update(payload).digest('hex');

    const doc = KnowledgeDocument.create({
      title: 'Deleted Mid-Ingestion',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'mid.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: payload.length,
        checksum,
        storageKey: `${tenantId}/mid.pdf`,
      },
    });
    const version = doc.getCurrentVersion()!;
    const job = IngestionJob.create({
      tenantId,
      documentId: doc.id.value,
      documentVersionId: version.id,
    });

    const jobRepo = {
      findById: jest.fn(async () => job),
      save: jest.fn(async (j: IngestionJob) => j),
    } as any;

    const docRepo = {
      findById: jest.fn(async () => doc),
      save: jest.fn(async (d: KnowledgeDocument) => d),
    } as any;

    const storagePort = {
      exists: jest.fn(async () => true),
      download: jest.fn(async () => ({ data: payload })),
    } as any;

    // Simulate deletion happening right during indexing
    const indexingPort = {
      indexDocument: jest.fn(async () => {
        doc.softDelete('admin-deleter');
        return { indexed: true, chunkCount: 1 };
      }),
    } as any;

    const orchestrator = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      indexingPort,
      { processDocument: jest.fn(async () => ({ chunkCount: 1 })) } as any,
    );

    const finalJob = await orchestrator.processJob(job.id, tenantId);
    expect(finalJob.status).toBe(IngestionStatus.FAILED);
    expect(doc.isDeleted()).toBe(true);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETION_PENDING);
    expect(doc.activeVersionId).toBeNull();
    expect(doc.isEligibleForRetrieval()).toBe(false);
  });

  it('cancels active ingestion jobs on deleteDocument and blocks concurrent reprocessing', async () => {
    const doc = KnowledgeDocument.create({
      title: 'Concurrent Doc',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'c.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: checksum2,
        storageKey: `${tenantId}/c.pdf`,
      },
    });
    const version = doc.getCurrentVersion()!;
    const activeJob = IngestionJob.create({
      tenantId,
      documentId: doc.id.value,
      documentVersionId: version.id,
    });

    const docRepo = {
      findById: jest.fn(async () => doc),
      save: jest.fn(async (d: KnowledgeDocument) => d),
    } as any;

    const jobRepo = {
      findByDocumentId: jest.fn(async () => [activeJob]),
      save: jest.fn(async (j: IngestionJob) => j),
    } as any;

    const cleanupService = {
      cleanupDocumentVectors: jest.fn(async () => ({
        tenantId,
        documentId: doc.id.value,
        cancelledJobs: 1,
        deletedVectors: 2,
      })),
    } as any;

    const controller = new AiDocumentController(
      {} as any,
      docRepo,
      jobRepo,
      {} as any,
      undefined,
      cleanupService,
    );

    const adminUser = {
      userId,
      tenantId,
      roles: ['Owner'],
      permissions: ['ai.documents.manage'],
    } as any;

    await controller.deleteDocument(doc.id.value, adminUser);

    expect(doc.isDeleted()).toBe(true);
    expect(activeJob.status).toBe(IngestionStatus.CANCELLED);
    expect(cleanupService.cleanupDocumentVectors).toHaveBeenCalledWith(tenantId, doc.id.value);

    // Reprocess must fail with NotFoundException once deleted
    await expect(controller.reprocessDocument(doc.id.value, adminUser)).rejects.toThrow();
  });

  it('excludes ARCHIVED and DELETION_* documents from retrieval policy and SQL queries', async () => {
    const policy = new AiResourceAuthorizationPolicy();
    expect(
      policy.isDocumentEligibleAsKnowledgeSource(
        {
          id: 'doc-1',
          tenantId,
          visibilityScope: VisibilityScope.ALL_STAFF,
          lifecycleStatus: DocumentLifecycleStatus.ARCHIVED,
          deletedAt: null,
        },
        tenantId,
        [VisibilityScope.ALL_STAFF],
      ),
    ).toBe(false);

    expect(
      policy.isDocumentEligibleAsKnowledgeSource(
        {
          id: 'doc-2',
          tenantId,
          visibilityScope: VisibilityScope.ALL_STAFF,
          lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
          deletedAt: null,
        },
        tenantId,
        [VisibilityScope.ALL_STAFF],
      ),
    ).toBe(true);

    const capturedSemanticSql: string[] = [];
    const semanticRepo = new PrismaSemanticRetrievalRepository({
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        capturedSemanticSql.push(sql);
        return [];
      }),
    } as any);

    const capturedLexicalSql: string[] = [];
    const lexicalRepo = new PrismaLexicalRetrievalRepository({
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        capturedLexicalSql.push(sql);
        return [];
      }),
    } as any);

    const query = RetrievalQuery.create({
      query: 'cervical spine protocol',
      criteria: RetrievalCriteria.create({
        tenantId,
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      }),
    });

    await semanticRepo.search(new Array(1024).fill(0.01), query);
    await lexicalRepo.search(query);

    expect(capturedSemanticSql[0]).toContain(`kd."lifecycle_status" = 'ACTIVE'`);
    expect(capturedSemanticSql[0]).toContain(`dv."id" = kd."active_version_id"`);
    expect(capturedLexicalSql[0]).toContain(`kd."lifecycle_status" = 'ACTIVE'`);
    expect(capturedLexicalSql[0]).toContain(`dv."id" = kd."active_version_id"`);
  });
});
