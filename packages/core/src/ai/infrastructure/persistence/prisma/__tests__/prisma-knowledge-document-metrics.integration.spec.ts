import { PrismaClient } from '@prisma/client';
import { PrismaKnowledgeDocumentRepository } from '../repositories/prisma-knowledge-document.repository';
import { PrismaIngestionJobRepository } from '../repositories/prisma-ingestion-job.repository';
import { KnowledgeDocument } from '../../../../domain/models/knowledge-document.aggregate';
import { IngestionJob } from '../../../../domain/models/ingestion-job.aggregate';
import { IngestionStatus } from '../../../../domain/enums/ingestion-status.enum';
import { DocumentFormat } from '../../../../domain/enums/document-format.enum';
import { VisibilityScope } from '../../../../domain/enums/visibility-scope.enum';

describe('Knowledge Center Metrics — PrismaKnowledgeDocumentRepository.getMetrics Integration', () => {
  let prisma: PrismaClient;
  let docRepo: PrismaKnowledgeDocumentRepository;
  let jobRepo: PrismaIngestionJobRepository;
  let isDbAvailable = false;

  const tenantA = `tenant_kc_metrics_a_${Date.now()}`;
  const tenantB = `tenant_kc_metrics_b_${Date.now()}`;

  beforeAll(async () => {
    prisma = new PrismaClient();
    try {
      await prisma.$connect();
      await prisma.$queryRawUnsafe('SELECT 1');
      isDbAvailable = true;
      docRepo = new PrismaKnowledgeDocumentRepository(prisma);
      jobRepo = new PrismaIngestionJobRepository(prisma);
    } catch {
      isDbAvailable = false;
    }
  });

  afterAll(async () => {
    if (isDbAvailable && prisma) {
      await prisma.knowledgeDocument
        .deleteMany({
          where: { tenantId: { in: [tenantA, tenantB] } },
        })
        .catch(() => {});
      await prisma.$disconnect();
    }
  });

  it('aggregates 6 READY documents, enforces tenant/RBAC/soft-delete boundaries, and deduplicates retries & versions', async () => {
    if (!isDbAvailable) return;

    // 1. Create 6 active documents in tenantA:
    //    - 4 ALL_STAFF READY (one with a historical FAILED job before retry READY)
    //    - 1 CLINICAL_STAFF READY
    //    - 1 MANAGEMENT READY (with 2 versions, v1 FAILED, v2 READY)
    const scopes: VisibilityScope[] = [
      VisibilityScope.ALL_STAFF,
      VisibilityScope.ALL_STAFF,
      VisibilityScope.ALL_STAFF,
      VisibilityScope.ALL_STAFF,
      VisibilityScope.CLINICAL_STAFF,
      VisibilityScope.MANAGEMENT,
    ];

    for (let i = 0; i < scopes.length; i++) {
      const doc = KnowledgeDocument.create({
        tenantId: tenantA,
        title: `Metrics Doc ${i + 1}`,
        uploadedBy: 'usr_admin',
        visibilityScope: scopes[i],
        initialVersion: {
          originalFileName: `metrics-${i + 1}.pdf`,
          mimeType: DocumentFormat.PDF,
          fileSize: 1024,
          checksum: `${i + 1}`.padStart(64, 'a'),
          storageKey: `tenants/${tenantA}/metrics-${i + 1}.pdf`,
          uploadedBy: 'usr_admin',
        },
      });

      await docRepo.save(doc);
      const v1 = doc.getCurrentVersion()!;

      if (i === 0) {
        // Historical FAILED job followed by newer READY job on same version
        const oldFailed = IngestionJob.create({
          tenantId: tenantA,
          documentId: doc.id.value,
          documentVersionId: v1.id,
        });
        oldFailed.fail('ERR_TRANSIENT', 'Initial transient failure');
        await jobRepo.save(oldFailed);

        const retryReady = IngestionJob.create({
          tenantId: tenantA,
          documentId: doc.id.value,
          documentVersionId: v1.id,
        });
        retryReady.startValidation();
        retryReady.startProcessing();
        retryReady.startIndexing();
        retryReady.markReady();
        await jobRepo.save(retryReady);
        await prisma.ingestionJob.update({
          where: { id: retryReady.id },
          data: { createdAt: new Date(oldFailed.createdAt.getTime() + 5000) },
        });
      } else if (i === 5) {
        // v1 FAILED, then v2 added and READY
        const v1Failed = IngestionJob.create({
          tenantId: tenantA,
          documentId: doc.id.value,
          documentVersionId: v1.id,
        });
        v1Failed.fail('ERR_PARSE', 'v1 failed');
        await jobRepo.save(v1Failed);

        const v2 = doc.addVersion({
          originalFileName: 'metrics-6-v2.pdf',
          mimeType: DocumentFormat.PDF,
          fileSize: 2048,
          checksum: 'b'.repeat(64),
          storageKey: `tenants/${tenantA}/metrics-6-v2.pdf`,
          uploadedBy: 'usr_admin',
        });
        await docRepo.save(doc);

        const v2Ready = IngestionJob.create({
          tenantId: tenantA,
          documentId: doc.id.value,
          documentVersionId: v2.id,
        });
        v2Ready.startValidation();
        v2Ready.startProcessing();
        v2Ready.startIndexing();
        v2Ready.markReady();
        await jobRepo.save(v2Ready);
      } else {
        const job = IngestionJob.create({
          tenantId: tenantA,
          documentId: doc.id.value,
          documentVersionId: v1.id,
        });
        job.startValidation();
        job.startProcessing();
        job.startIndexing();
        job.markReady();
        await jobRepo.save(job);
      }
    }

    // 2. Add a soft-deleted document in tenantA (must NOT be counted when includeDeleted=false)
    const deletedDoc = KnowledgeDocument.create({
      tenantId: tenantA,
      title: 'Deleted Doc',
      uploadedBy: 'usr_admin',
      visibilityScope: VisibilityScope.ALL_STAFF,
      initialVersion: {
        originalFileName: 'deleted.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 512,
        checksum: 'c'.repeat(64),
        storageKey: `tenants/${tenantA}/deleted.pdf`,
        uploadedBy: 'usr_admin',
      },
    });
    deletedDoc.softDelete('usr_admin');
    await docRepo.save(deletedDoc);

    // 3. Add a PROCESSING document in tenantB (must NOT leak into tenantA)
    const tenantBDoc = KnowledgeDocument.create({
      tenantId: tenantB,
      title: 'Tenant B Doc',
      uploadedBy: 'usr_b',
      visibilityScope: VisibilityScope.ALL_STAFF,
      initialVersion: {
        originalFileName: 'tenant-b.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 512,
        checksum: 'd'.repeat(64),
        storageKey: `tenants/${tenantB}/tenant-b.pdf`,
        uploadedBy: 'usr_b',
      },
    });
    await docRepo.save(tenantBDoc);
    const tenantBJob = IngestionJob.create({
      tenantId: tenantB,
      documentId: tenantBDoc.id.value,
      documentVersionId: tenantBDoc.getCurrentVersion()!.id,
    });
    tenantBJob.startValidation();
    tenantBJob.startProcessing();
    await jobRepo.save(tenantBJob);

    // Verify full admin scope in tenantA: 6 total, 6 indexed
    const adminMetrics = await docRepo.getMetrics(tenantA, {
      includeDeleted: false,
      visibilityScopes: [
        VisibilityScope.ALL_STAFF,
        VisibilityScope.CLINICAL_STAFF,
        VisibilityScope.MANAGEMENT,
      ],
    });
    expect(adminMetrics).toEqual({
      totalDocuments: 6,
      indexedCount: 6,
      processingCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      untrackedCount: 0,
    });

    // Verify restricted scope in tenantA: 4 ALL_STAFF only
    const staffMetrics = await docRepo.getMetrics(tenantA, {
      includeDeleted: false,
      visibilityScopes: [VisibilityScope.ALL_STAFF],
    });
    expect(staffMetrics).toEqual({
      totalDocuments: 4,
      indexedCount: 4,
      processingCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      untrackedCount: 0,
    });

    // Verify tenantB isolation: 1 processing
    const tenantBMetrics = await docRepo.getMetrics(tenantB, {
      includeDeleted: false,
      visibilityScopes: [VisibilityScope.ALL_STAFF],
    });
    expect(tenantBMetrics).toEqual({
      totalDocuments: 1,
      indexedCount: 0,
      processingCount: 1,
      failedCount: 0,
      cancelledCount: 0,
      untrackedCount: 0,
    });

    // Sanity check unused import lint
    expect(IngestionStatus.READY).toBe('READY');
  });
});
