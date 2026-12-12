import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DocumentReferenceExtractor } from '../../../../../domain/services/document-reference-extractor';
import { VisibilityScope } from '../../../../../domain/enums/visibility-scope.enum';
import { PrismaDocumentReferenceResolver } from '../prisma-document-reference-resolver';

const TEST_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@127.0.0.1:5434/kinergy_bench?schema=public';

describe('AI-11.10 PrismaDocumentReferenceResolver (PostgreSQL Integration)', () => {
  let prisma: PrismaClient;
  let resolver: PrismaDocumentReferenceResolver;
  let dbAvailable = false;

  const tenantA = `tenant-a-${randomUUID().slice(0, 8)}`;
  const tenantB = `tenant-b-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    try {
      await prisma.$connect();
      await prisma.$queryRaw`SELECT 1`;
      dbAvailable = true;
      resolver = new PrismaDocumentReferenceResolver(prisma);
    } catch {
      dbAvailable = false;
    }
  });

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "knowledge_documents" WHERE "tenant_id" IN ($1, $2)`,
        tenantA,
        tenantB,
      );
      await prisma.$executeRawUnsafe(
        `DELETE FROM "index_generations" WHERE "tenant_id" IN ($1, $2)`,
        tenantA,
        tenantB,
      );
      await prisma.$executeRawUnsafe(
        `DELETE FROM "embedding_profiles" WHERE "id" IN ($1)`,
        `prof-${tenantA}`,
      );
    }
    await prisma.$disconnect();
  });

  it('resolves KYN-DOC-DEMO-03 case-insensitively, enforces tenant isolation & visibility, and tracks revision/job states', async () => {
    if (!dbAvailable) {
      return;
    }

    const profileId = `prof-${tenantA}`;
    const genId = randomUUID();
    const docId = randomUUID();
    const ver1Id = randomUUID();
    const ver2Id = randomUUID();
    const chunkId = randomUUID();
    const embId = randomUUID();
    const restrictedDocId = randomUUID();
    const restrictedVerId = randomUUID();
    const processingDocId = randomUUID();
    const processingVerId = randomUUID();
    const failedDocId = randomUUID();
    const failedVerId = randomUUID();

    await prisma.$executeRawUnsafe(
      `INSERT INTO "embedding_profiles" ("id", "profile_id", "provider", "model_name", "model_version", "model_digest", "dimensions", "tokenizer_identity", "normalization_policy", "pooling_strategy", "embedding_type", "created_at")
       VALUES ($1, $1, 'ollama', 'bge-m3', 'latest', 'digest-1', 1024, 'xlm-roberta', 'UNIT_L2', 'CLS', 'DENSE', NOW())`,
      profileId,
    );

    await prisma.$executeRawUnsafe(
      `INSERT INTO "index_generations" ("id", "tenant_id", "generation_number", "profile_id", "status", "target_chunk_count", "indexed_chunk_count", "failed_chunk_count", "version", "created_at")
       VALUES ($1, $2, 1, $3, 'ACTIVE', 1, 1, 0, 1, NOW())`,
      genId,
      tenantA,
      profileId,
    );

    // 1. Multi-revision indexed document (active = v2)
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_documents" ("id", "tenant_id", "title", "uploaded_by", "visibility_scope", "lifecycle_status", "approval_status", "current_version_id", "active_version_id", "created_at", "updated_at")
       VALUES ($1, $2, 'Servicios de Kinesiología', 'u1', 'ALL_STAFF', 'ACTIVE', 'APPROVED_FOR_RAG', $3, $3, NOW(), NOW())`,
      docId,
      tenantA,
      ver2Id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "document_versions" ("id", "document_id", "version_number", "status", "original_file_name", "mime_type", "file_size", "checksum", "storage_key", "uploaded_by", "created_at")
       VALUES ($1, $2, 1, 'INACTIVE', '03-old.pdf', 'application/pdf', 100, $3, 'k1', 'u1', NOW()),
              ($4, $2, 2, 'ACTIVE', '03-kinesiology-services-overview.pdf', 'application/pdf', 200, $5, 'k2', 'u1', NOW())`,
      ver1Id,
      docId,
      `cs1-${docId}`,
      ver2Id,
      `cs2-${docId}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_chunks" ("id", "tenant_id", "document_id", "document_version_id", "sequence", "content", "token_count", "language", "provenance", "checksum", "created_at")
       VALUES ($1, $2, $3, $4, 0, 'Documento ID: KYN-DOC-DEMO-03 | Tratamientos de Kinesiología', 12, 'es', '{}'::jsonb, $5, NOW())`,
      chunkId,
      tenantA,
      docId,
      ver2Id,
      `chk-${chunkId}`,
    );
    const vecLiteral = `[${Array(1024).fill(0.01).join(',')}]`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO "document_embeddings" ("id", "chunk_id", "document_id", "document_version_id", "index_generation_id", "profile_id", "dimensions", "embedding", "content_fingerprint", "created_at")
       VALUES ($1, $2, $3, $4, $5, $6, 1024, $7::vector, 'fp-1', NOW())`,
      embId,
      chunkId,
      docId,
      ver2Id,
      genId,
      profileId,
      vecLiteral,
    );

    // 2. Restricted document
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_documents" ("id", "tenant_id", "title", "uploaded_by", "visibility_scope", "lifecycle_status", "approval_status", "current_version_id", "active_version_id", "created_at", "updated_at")
       VALUES ($1, $2, 'KYN-DOC-SECRET-01', 'u1', 'MANAGEMENT', 'ACTIVE', 'APPROVED_FOR_RAG', $3, $3, NOW(), NOW())`,
      restrictedDocId,
      tenantA,
      restrictedVerId,
    );

    // 3. Processing document
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_documents" ("id", "tenant_id", "title", "uploaded_by", "visibility_scope", "lifecycle_status", "approval_status", "current_version_id", "created_at", "updated_at")
       VALUES ($1, $2, 'KYN-DOC-PROC-01', 'u1', 'ALL_STAFF', 'ACTIVE', 'APPROVED_FOR_RAG', $3, NOW(), NOW())`,
      processingDocId,
      tenantA,
      processingVerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "document_versions" ("id", "document_id", "version_number", "status", "original_file_name", "mime_type", "file_size", "checksum", "storage_key", "uploaded_by", "created_at")
       VALUES ($1, $2, 1, 'ACTIVE', 'proc.pdf', 'application/pdf', 100, $3, 'kp', 'u1', NOW())`,
      processingVerId,
      processingDocId,
      `csp-${processingDocId}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ingestion_jobs" ("id", "tenant_id", "document_id", "document_version_id", "status", "created_at")
       VALUES ($1, $2, $3, $4, 'PROCESSING', NOW())`,
      randomUUID(),
      tenantA,
      processingDocId,
      processingVerId,
    );

    // 4. Failed document
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_documents" ("id", "tenant_id", "title", "uploaded_by", "visibility_scope", "lifecycle_status", "approval_status", "current_version_id", "created_at", "updated_at")
       VALUES ($1, $2, 'KYN-DOC-FAIL-01', 'u1', 'ALL_STAFF', 'ACTIVE', 'APPROVED_FOR_RAG', $3, NOW(), NOW())`,
      failedDocId,
      tenantA,
      failedVerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "document_versions" ("id", "document_id", "version_number", "status", "original_file_name", "mime_type", "file_size", "checksum", "storage_key", "uploaded_by", "created_at")
       VALUES ($1, $2, 1, 'ACTIVE', 'fail.pdf', 'application/pdf', 100, $3, 'kf', 'u1', NOW())`,
      failedVerId,
      failedDocId,
      `csf-${failedDocId}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ingestion_jobs" ("id", "tenant_id", "document_id", "document_version_id", "status", "created_at")
       VALUES ($1, $2, $3, $4, 'FAILED', NOW())`,
      randomUUID(),
      tenantA,
      failedDocId,
      failedVerId,
    );

    const refLower = DocumentReferenceExtractor.extract('kyn-doc-demo-03')[0]!;
    const resolvedA = await resolver.resolveByReference(tenantA, refLower, [
      VisibilityScope.ALL_STAFF,
    ]);
    expect(resolvedA.status).toBe('INDEXED');
    expect(resolvedA.documentId).toBe(docId);
    expect(resolvedA.activeVersionId).toBe(ver2Id);
    expect(resolvedA.versionNumber).toBe(2);

    // Cross-tenant isolation
    const resolvedB = await resolver.resolveByReference(tenantB, refLower, [
      VisibilityScope.ALL_STAFF,
    ]);
    expect(resolvedB.status).toBe('NOT_FOUND');

    // Restricted visibility
    const refSecret = DocumentReferenceExtractor.extract('KYN-DOC-SECRET-01')[0]!;
    const resolvedSecret = await resolver.resolveByReference(tenantA, refSecret, [
      VisibilityScope.ALL_STAFF,
    ]);
    expect(resolvedSecret.status).toBe('INACCESSIBLE');

    // Processing & Failed
    const refProc = DocumentReferenceExtractor.extract('KYN-DOC-PROC-01')[0]!;
    expect(
      (await resolver.resolveByReference(tenantA, refProc, [VisibilityScope.ALL_STAFF])).status,
    ).toBe('PROCESSING');

    const refFail = DocumentReferenceExtractor.extract('KYN-DOC-FAIL-01')[0]!;
    expect(
      (await resolver.resolveByReference(tenantA, refFail, [VisibilityScope.ALL_STAFF])).status,
    ).toBe('INDEXING_FAILED');
  });
});
