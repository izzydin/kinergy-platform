import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import {
  DataClassification,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  RetrievalSearchMode,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
} from '@kinergy-platform/core/server';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { ConversationPrivacyGuardService } from '../../services/rag/conversation-privacy-guard.service';
import { GenerationObservabilityService } from '../../services/rag/generation-observability.service';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';

export interface SyntheticSecurityUsers {
  readonly tenantAlpha: string;
  readonly tenantBeta: string;
  readonly ownerAlpha: {
    readonly id: string;
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: string[];
    readonly permissions: string[];
  };
  readonly kitchenAlpha: {
    readonly id: string;
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: string[];
    readonly permissions: string[];
  };
  readonly receptionistAlpha: {
    readonly id: string;
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: string[];
    readonly permissions: string[];
  };
  readonly ownerBeta: {
    readonly id: string;
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: string[];
    readonly permissions: string[];
  };
}

export function createSyntheticSecurityUsers(prefix = 'sec'): SyntheticSecurityUsers {
  const suffix = randomUUID().slice(0, 6);
  const tenantAlpha = `tenant-${prefix}-a-${suffix}`;
  const tenantBeta = `tenant-${prefix}-b-${suffix}`;

  return {
    tenantAlpha,
    tenantBeta,
    ownerAlpha: {
      id: `usr-owner-a-${suffix}`,
      userId: `usr-owner-a-${suffix}`,
      tenantId: tenantAlpha,
      roles: ['Owner'],
      permissions: [
        PERMISSIONS.AI.DOCUMENTS_MANAGE,
        PERMISSIONS.AI.DOCUMENTS_UPLOAD,
        PERMISSIONS.AI.KNOWLEDGE_QUERY,
        PERMISSIONS.AI.CONVERSATIONS_CREATE,
        PERMISSIONS.AI.CONVERSATIONS_AUDIT,
      ],
    },
    kitchenAlpha: {
      id: `usr-kitchen-a-${suffix}`,
      userId: `usr-kitchen-a-${suffix}`,
      tenantId: tenantAlpha,
      roles: ['Kitchen Staff'],
      permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY],
    },
    receptionistAlpha: {
      id: `usr-recep-a-${suffix}`,
      userId: `usr-recep-a-${suffix}`,
      tenantId: tenantAlpha,
      roles: ['Receptionist'],
      permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY, PERMISSIONS.AI.CONVERSATIONS_CREATE],
    },
    ownerBeta: {
      id: `usr-owner-b-${suffix}`,
      userId: `usr-owner-b-${suffix}`,
      tenantId: tenantBeta,
      roles: ['Owner'],
      permissions: [
        PERMISSIONS.AI.DOCUMENTS_MANAGE,
        PERMISSIONS.AI.KNOWLEDGE_QUERY,
        PERMISSIONS.AI.CONVERSATIONS_CREATE,
      ],
    },
  };
}

export async function seedPostgreSqlKnowledgeChunk(params: {
  prisma: PrismaClient;
  docRepo: PrismaKnowledgeDocumentRepository;
  tenantId: string;
  title: string;
  content: string;
  visibilityScope?: VisibilityScope;
  category?: InitialKnowledgeCategory;
  dataClassification?: DataClassification;
  approvalStatus?: KnowledgeApprovalStatus;
  createdDocIds: string[];
}): Promise<{ doc: KnowledgeDocument; versionId: string }> {
  const doc = KnowledgeDocument.create({
    tenantId: params.tenantId,
    title: params.title,
    uploadedBy: 'usr-fixture',
    visibilityScope: params.visibilityScope ?? VisibilityScope.ALL_STAFF,
    category: params.category ?? InitialKnowledgeCategory.OPERATIONAL_GUIDES,
    dataClassification: params.dataClassification ?? DataClassification.INTERNAL,
    approvalStatus: params.approvalStatus ?? KnowledgeApprovalStatus.APPROVED_FOR_RAG,
    initialVersion: {
      originalFileName: 'fixture.md',
      mimeType: 'text/markdown',
      fileSize: Buffer.byteLength(params.content, 'utf8'),
      checksum: randomUUID().replace(/-/g, '').padEnd(64, 'a').slice(0, 64),
      storageKey: `tenants/${params.tenantId}/knowledge_base/${randomUUID()}.md`,
    },
  });
  const ver = doc.getCurrentVersion()!;
  doc.activateVersion(ver.id);
  const saved = await params.docRepo.save(doc);
  params.createdDocIds.push(saved.id.value);

  await params.prisma.$executeRawUnsafe(
    `INSERT INTO "knowledge_chunks" (
      "id", "tenant_id", "document_id", "document_version_id", "sequence",
      "content", "token_count", "language", "provenance", "checksum", "created_at"
    ) VALUES (
      $1, $2, $3, $4, 0,
      $5, 30, 'en', '{}'::jsonb, $6, NOW()
    )`,
    randomUUID(),
    params.tenantId,
    saved.id.value,
    ver.id,
    params.content,
    randomUUID().replace(/-/g, '').padEnd(64, 'b').slice(0, 64),
  );

  return { doc: saved, versionId: ver.id };
}

export async function cleanupPostgreSqlTestData(
  prisma: PrismaClient,
  docIds: readonly string[],
  auditResourceIds: readonly string[] = [],
): Promise<void> {
  if (docIds.length > 0) {
    await prisma.documentDeletionJob.deleteMany({
      where: { documentId: { in: [...docIds] } },
    });
    await prisma.knowledgeChunk.deleteMany({
      where: { documentId: { in: [...docIds] } },
    });
    await prisma.documentVersion.deleteMany({
      where: { documentId: { in: [...docIds] } },
    });
    await prisma.knowledgeDocument.deleteMany({
      where: { id: { in: [...docIds] } },
    });
  }
  if (auditResourceIds.length > 0) {
    await prisma.securityAuditEvent.deleteMany({
      where: { resourceId: { in: [...auditResourceIds] } },
    });
  }
}

export function createInstrumentedRagPipeline(params: {
  docRepo: PrismaKnowledgeDocumentRepository;
  lexicalRepo: PrismaLexicalRetrievalRepository;
  capturedPrompts: Array<{ systemPrompt?: string; userPrompt: string }>;
}) {
  const retrievalSecurityPolicy = new RetrievalSecurityPolicyService(params.docRepo);
  const searchUseCase = new SecureSemanticSearchService(
    {
      embedQuery: jest.fn().mockResolvedValue({
        vector: Array(1024).fill(0.01),
        model: 'bge-m3:latest',
        dimensions: 1024,
        tokenCount: 4,
      }),
    } as never,
    { search: jest.fn().mockResolvedValue([]) } as never,
    { findActiveByTenantId: jest.fn().mockResolvedValue(null) } as never,
    retrievalSecurityPolicy,
    { ...DEFAULT_AI_CONFIG, retrievalSearchMode: RetrievalSearchMode.KEYWORD },
    undefined,
    params.lexicalRepo,
  );

  const llmSpy = {
    getModelIdentifier: () => 'qwen3:4b',
    generateText: jest
      .fn()
      .mockImplementation(async (userPrompt: string, opts: { systemPrompt?: string }) => {
        params.capturedPrompts.push({ systemPrompt: opts?.systemPrompt, userPrompt });
        return {
          text: JSON.stringify({
            answer: 'Verified operational response.',
            grounded: false,
            citedChunkIds: [],
            abstentionReason: 'INSUFFICIENT_EVIDENCE',
            confidence: 'low',
          }),
          promptTokens: 100,
          completionTokens: 20,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        };
      }),
  };

  const orchestrator = new RAGOrchestratorService(
    searchUseCase,
    new RAGContextBuilderService(undefined, DEFAULT_AI_CONFIG, params.docRepo),
    new GroundedGenerationService(llmSpy as never, DEFAULT_AI_CONFIG),
    undefined,
    undefined,
    new GenerationObservabilityService(),
    DEFAULT_AI_CONFIG,
    new ConversationPrivacyGuardService(),
  );

  return { orchestrator, searchUseCase };
}
