import { createHash } from 'crypto';
import {
  DataClassification,
  DocumentLifecycleStatus,
  DocumentVersionStatus,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  Prisma,
  PrismaClient,
  VisibilityScope,
} from '@prisma/client';
import { EVALUATION_CORPUS, CorpusItem } from './corpus/evaluation-corpus';
import { EvaluationRunner } from './evaluation-runner';

export interface SeededChunkRecord {
  readonly chunkId: string;
  readonly sequence: number;
  readonly content: string;
  readonly tokenCount: number;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly tenantId: string;
}

export interface SeededCorpusDocumentMapping {
  readonly documentKey: string;
  readonly title: string;
  readonly documentId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly lifecycleStatus: string;
  readonly approvalStatus: string;
  readonly versionStatus: string;
  readonly chunksCount: number;
  readonly created: boolean;
  readonly chunks: readonly SeededChunkRecord[];
}

export interface Tier2CorpusSeedingReport {
  readonly tenantId: string;
  readonly totalCorpusDocuments: number;
  readonly newlySeededDocuments: number;
  readonly alreadyPresentDocuments: number;
  readonly totalPersistedChunks: number;
  readonly documents: readonly SeededCorpusDocumentMapping[];
}

export function deterministicUuid(seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex');
  const p1 = hash.slice(0, 8);
  const p2 = hash.slice(8, 12);
  const p3 = `5${hash.slice(13, 16)}`;
  const variantNibble = ((parseInt(hash.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const p4 = `${variantNibble}${hash.slice(17, 20)}`;
  const p5 = hash.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

function mapCategory(domainCategory: CorpusItem['domainCategory']): InitialKnowledgeCategory {
  switch (domainCategory) {
    case 'clinical':
      return InitialKnowledgeCategory.GENERAL_SERVICE_DESCRIPTIONS;
    case 'membership':
      return InitialKnowledgeCategory.BUSINESS_PROCEDURES;
    case 'financial':
      return InitialKnowledgeCategory.ADMINISTRATIVE_PROCEDURES;
    case 'technical':
      return InitialKnowledgeCategory.INTERNAL_PLATFORM_DOCUMENTATION;
  }
}

/**
 * Idempotently seeds missing Tier-2 EVALUATION_CORPUS documents (`eval-01..11`),
 * their active DocumentVersion (v1), completed IngestionJob, and KnowledgeChunks
 * using the real EvaluationRunner parsing/normalization/chunking pipeline.
 */
export async function seedTier2CorpusIdempotently(
  prisma: PrismaClient,
  params: {
    readonly tenantId: string;
    readonly uploadedBy?: string;
  },
): Promise<Tier2CorpusSeedingReport> {
  const tenantId = params.tenantId.trim();
  if (!tenantId) {
    throw new Error('tenantId is required for Tier-2 corpus seeding.');
  }
  const uploadedBy = params.uploadedBy ?? 'system-eval-corpus-seeder';
  const runner = new EvaluationRunner();

  let newlySeededDocuments = 0;
  let alreadyPresentDocuments = 0;
  let totalPersistedChunks = 0;
  const documents: SeededCorpusDocumentMapping[] = [];

  for (const item of EVALUATION_CORPUS) {
    const expectedDocId = deterministicUuid(`tier2-corpus-doc:${tenantId}:${item.id}`);
    const expectedVerId = deterministicUuid(`tier2-corpus-ver:${tenantId}:${item.id}:v1`);

    // Check if document already exists for this tenant (by deterministic ID or exact title)
    const existing = await prisma.knowledgeDocument.findFirst({
      where: {
        tenantId,
        OR: [{ id: expectedDocId }, { title: item.name }],
      },
      include: {
        versions: {
          where: { status: DocumentVersionStatus.ACTIVE },
          orderBy: { versionNumber: 'desc' },
          take: 1,
          include: {
            chunks: {
              orderBy: { sequence: 'asc' },
            },
          },
        },
      },
    });

    if (existing && existing.versions[0] && existing.versions[0].chunks.length > 0) {
      const activeVer = existing.versions[0];
      alreadyPresentDocuments++;
      totalPersistedChunks += activeVer.chunks.length;
      documents.push({
        documentKey: item.id,
        title: existing.title,
        documentId: existing.id,
        revisionId: activeVer.id,
        revisionNumber: activeVer.versionNumber,
        lifecycleStatus: existing.lifecycleStatus,
        approvalStatus: existing.approvalStatus,
        versionStatus: activeVer.status,
        chunksCount: activeVer.chunks.length,
        created: false,
        chunks: activeVer.chunks.map((c) => ({
          chunkId: c.id,
          sequence: c.sequence,
          content: c.content,
          tokenCount: c.tokenCount,
          documentId: c.documentId,
          documentVersionId: c.documentVersionId,
          tenantId: c.tenantId,
        })),
      });
      continue;
    }

    // Run real extraction -> normalization -> language detection -> chunking pipeline
    const evalResult = await runner.evaluateItem(item);
    if (!evalResult.extractionSuccess || evalResult.chunks.length === 0) {
      throw new Error(`Tier-2 corpus item '${item.id}' failed extraction/chunking.`);
    }

    const rawBuffer = item.getBuffer();
    const docChecksum = createHash('sha256').update(rawBuffer).digest('hex');

    await prisma.$transaction(async (tx) => {
      await tx.knowledgeDocument.upsert({
        where: { id: expectedDocId },
        create: {
          id: expectedDocId,
          tenantId,
          title: item.name,
          description: item.description,
          uploadedBy,
          visibilityScope: VisibilityScope.ALL_STAFF,
          category: mapCategory(item.domainCategory),
          dataClassification: DataClassification.INTERNAL,
          approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
          lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
          currentVersionId: expectedVerId,
          activeVersionId: expectedVerId,
        },
        update: {
          currentVersionId: expectedVerId,
          activeVersionId: expectedVerId,
          lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
          approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
        },
      });

      await tx.documentVersion.upsert({
        where: { id: expectedVerId },
        create: {
          id: expectedVerId,
          documentId: expectedDocId,
          versionNumber: 1,
          status: DocumentVersionStatus.ACTIVE,
          originalFileName: `${item.id}.${item.format.toLowerCase()}`,
          mimeType: item.mimeType,
          fileSize: rawBuffer.byteLength,
          checksum: docChecksum,
          storageKey: `evaluation-corpus/${tenantId}/${item.id}/v1`,
          language: evalResult.detectedLanguage || item.expectedLanguage,
          uploadedBy,
        },
        update: {
          status: DocumentVersionStatus.ACTIVE,
        },
      });

      const existingJob = await tx.ingestionJob.findFirst({
        where: { documentVersionId: expectedVerId, tenantId },
      });
      if (!existingJob) {
        await tx.ingestionJob.create({
          data: {
            id: deterministicUuid(`tier2-corpus-job:${tenantId}:${item.id}:v1`),
            tenantId,
            documentId: expectedDocId,
            documentVersionId: expectedVerId,
            status: IngestionStatus.READY,
            attemptCount: 1,
            completedAt: new Date(),
          },
        });
      }

      for (const chunk of evalResult.chunks) {
        const chunkUuid = deterministicUuid(
          `tier2-corpus-chunk:${tenantId}:${item.id}:v1:${chunk.sequence}`,
        );
        const chunkChecksum = createHash('sha256').update(chunk.content).digest('hex');
        const provenanceJson: Prisma.InputJsonValue = {
          documentId: expectedDocId,
          documentKey: item.id,
          revisionNumber: 1,
          sequence: chunk.sequence,
          pageNumber: chunk.provenance.pageNumber ?? null,
          sectionHierarchy: chunk.provenance.sectionHierarchy
            ? [...chunk.provenance.sectionHierarchy]
            : [],
        };

        await tx.knowledgeChunk.upsert({
          where: {
            unique_version_chunk_sequence: {
              documentVersionId: expectedVerId,
              sequence: chunk.sequence,
            },
          },
          create: {
            id: chunkUuid,
            tenantId,
            documentId: expectedDocId,
            documentVersionId: expectedVerId,
            sequence: chunk.sequence,
            content: chunk.content,
            tokenCount: chunk.tokenCount,
            language: evalResult.detectedLanguage || item.expectedLanguage,
            provenance: provenanceJson,
            checksum: chunkChecksum,
          },
          update: {},
        });
      }
    });

    const persistedChunks = await prisma.knowledgeChunk.findMany({
      where: { documentVersionId: expectedVerId, tenantId },
      orderBy: { sequence: 'asc' },
    });

    newlySeededDocuments++;
    totalPersistedChunks += persistedChunks.length;
    documents.push({
      documentKey: item.id,
      title: item.name,
      documentId: expectedDocId,
      revisionId: expectedVerId,
      revisionNumber: 1,
      lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
      approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      versionStatus: DocumentVersionStatus.ACTIVE,
      chunksCount: persistedChunks.length,
      created: true,
      chunks: persistedChunks.map((c) => ({
        chunkId: c.id,
        sequence: c.sequence,
        content: c.content,
        tokenCount: c.tokenCount,
        documentId: c.documentId,
        documentVersionId: c.documentVersionId,
        tenantId: c.tenantId,
      })),
    });
  }

  return {
    tenantId,
    totalCorpusDocuments: EVALUATION_CORPUS.length,
    newlySeededDocuments,
    alreadyPresentDocuments,
    totalPersistedChunks,
    documents,
  };
}
