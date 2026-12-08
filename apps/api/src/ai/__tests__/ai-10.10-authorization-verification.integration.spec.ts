import { randomUUID } from 'crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  AiResourceAuthorizationPolicy,
  DataClassification,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  RetrievalSearchMode,
  UnauthorizedRetrievalException,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSecurityAuditEventRepository,
} from '@kinergy-platform/core/server';
import { SecurityAuditService } from '../../platform/audit/security-audit.service';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../services/retrieval/secure-semantic-search.service';
import { RAGContextBuilderService } from '../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../services/rag/rag-orchestrator.service';
import { ConversationPrivacyGuardService } from '../services/rag/conversation-privacy-guard.service';
import { ConversationHistoryManagerService } from '../services/rag/conversation-history-manager.service';
import { GenerationObservabilityService } from '../services/rag/generation-observability.service';
import { GroundedGenerationService } from '../services/rag/grounded-generation.service';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';

describe('AI-10.10-03: Tenant Isolation, RBAC, and Resource Authorization Verification (PostgreSQL)', () => {
  const prisma = new PrismaClient();
  const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
  const auditRepo = new PrismaSecurityAuditEventRepository(prisma);
  const auditService = new SecurityAuditService(auditRepo);
  const retrievalSecurityPolicy = new RetrievalSecurityPolicyService(docRepo);

  const tenantA = `tenant-1010-a-${randomUUID().slice(0, 6)}`;
  const tenantB = `tenant-1010-b-${randomUUID().slice(0, 6)}`;

  const ownerA = {
    userId: 'usr-owner-a',
    id: 'usr-owner-a',
    tenantId: tenantA,
    roles: ['Owner'],
    permissions: [
      PERMISSIONS.AI.DOCUMENTS_MANAGE,
      PERMISSIONS.AI.DOCUMENTS_UPLOAD,
      PERMISSIONS.AI.KNOWLEDGE_QUERY,
      PERMISSIONS.AI.CONVERSATIONS_CREATE,
    ],
  };

  const kitchenA = {
    userId: 'usr-kitchen-a',
    id: 'usr-kitchen-a',
    tenantId: tenantA,
    roles: ['Kitchen Staff'],
    permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY],
  };

  const ownerB = {
    userId: 'usr-owner-b',
    id: 'usr-owner-b',
    tenantId: tenantB,
    roles: ['Owner'],
    permissions: [
      PERMISSIONS.AI.DOCUMENTS_MANAGE,
      PERMISSIONS.AI.KNOWLEDGE_QUERY,
      PERMISSIONS.AI.CONVERSATIONS_CREATE,
    ],
  };

  const createdDocIds: string[] = [];
  const createdAuditResourceIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    if (createdDocIds.length > 0) {
      await prisma.knowledgeChunk.deleteMany({
        where: { documentId: { in: createdDocIds } },
      });
      await prisma.documentVersion.deleteMany({
        where: { documentId: { in: createdDocIds } },
      });
      await prisma.knowledgeDocument.deleteMany({
        where: { id: { in: createdDocIds } },
      });
    }
    if (createdAuditResourceIds.length > 0) {
      await prisma.securityAuditEvent.deleteMany({
        where: { resourceId: { in: createdAuditResourceIds } },
      });
    }
    await prisma.$disconnect();
  });

  async function seedIndexedDoc(params: {
    tenantId: string;
    title: string;
    visibilityScope: VisibilityScope;
    content: string;
    uploadedBy?: string;
  }): Promise<{ doc: KnowledgeDocument; versionId: string; chunkId: string }> {
    const doc = KnowledgeDocument.create({
      tenantId: params.tenantId,
      title: params.title,
      uploadedBy: params.uploadedBy ?? 'usr-seed',
      visibilityScope: params.visibilityScope,
      category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
      dataClassification: DataClassification.INTERNAL,
      approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      initialVersion: {
        originalFileName: `${params.title.toLowerCase().replace(/\s+/g, '-')}.md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(params.content, 'utf8'),
        checksum: randomUUID().replace(/-/g, '').padEnd(64, 'a').slice(0, 64),
        storageKey: `tenants/${params.tenantId}/knowledge_base/${randomUUID()}.md`,
      },
    });
    const ver = doc.getCurrentVersion()!;
    doc.activateVersion(ver.id);
    const saved = await docRepo.save(doc);
    createdDocIds.push(saved.id.value);

    const chunkId = randomUUID();
    const chunkChecksum = randomUUID().replace(/-/g, '').padEnd(64, 'c').slice(0, 64);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_chunks" (
        "id", "tenant_id", "document_id", "document_version_id", "sequence",
        "content", "token_count", "language", "provenance", "checksum", "created_at"
      ) VALUES (
        $1, $2, $3, $4, 0,
        $5, 30, 'en', '{}'::jsonb, $6, NOW()
      )`,
      chunkId,
      params.tenantId,
      saved.id.value,
      ver.id,
      params.content,
      chunkChecksum,
    );

    return { doc: saved, versionId: ver.id, chunkId };
  }

  function createInstrumentedRag(
    capturedPrompts: Array<{ systemPrompt?: string; userPrompt: string }>,
  ) {
    const mockEmbedding = {
      embedQuery: jest.fn().mockResolvedValue({
        vector: Array(1024).fill(0.01),
        model: 'bge-m3:latest',
        dimensions: 1024,
        tokenCount: 5,
      }),
    };
    const mockSemanticRepo = {
      search: jest.fn().mockResolvedValue([]),
    };
    const searchUseCase = new SecureSemanticSearchService(
      mockEmbedding as never,
      mockSemanticRepo as never,
      { findActiveByTenantId: jest.fn().mockResolvedValue(null) } as never,
      retrievalSecurityPolicy,
      { ...DEFAULT_AI_CONFIG, retrievalSearchMode: RetrievalSearchMode.KEYWORD },
      undefined,
      lexicalRepo,
    );

    const contextBuilder = new RAGContextBuilderService(undefined, DEFAULT_AI_CONFIG, docRepo);

    const mockLlmProvider = {
      getModelIdentifier: () => 'qwen3:4b',
      generateText: jest
        .fn()
        .mockImplementation(async (userPrompt: string, opts: { systemPrompt?: string }) => {
          capturedPrompts.push({ systemPrompt: opts?.systemPrompt, userPrompt });
          return {
            text: JSON.stringify({
              answer: 'Verified operational guidance.',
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

    const groundedGen = new GroundedGenerationService(mockLlmProvider as never, DEFAULT_AI_CONFIG);
    const orchestrator = new RAGOrchestratorService(
      searchUseCase,
      contextBuilder,
      groundedGen,
      undefined,
      undefined,
      new GenerationObservabilityService(),
      DEFAULT_AI_CONFIG,
      new ConversationPrivacyGuardService(),
    );

    return { orchestrator, searchUseCase, mockLlmProvider };
  }

  it('1 & 5. Enforces cross-tenant isolation, mixed-query filtering, and blocks natural-language RBAC bypasses in retrieval & LLM context', async () => {
    const sharedKeyword = `opprotocol${randomUUID().slice(0, 6)}`;
    const secretBMarker = `TENANT_B_SECRET_${randomUUID().slice(0, 8)}`;
    const mgmtAMarker = `TENANT_A_MGMT_${randomUUID().slice(0, 8)}`;

    const docAAll = await seedIndexedDoc({
      tenantId: tenantA,
      title: 'Tenant A Public Reception SOP',
      visibilityScope: VisibilityScope.ALL_STAFF,
      content: `${sharedKeyword} Reception opening hours are 07:00 to 21:00.`,
    });
    await seedIndexedDoc({
      tenantId: tenantA,
      title: 'Tenant A Management Payroll Policy',
      visibilityScope: VisibilityScope.MANAGEMENT,
      content: `${sharedKeyword} ${mgmtAMarker} Executive bonus structure.`,
    });
    await seedIndexedDoc({
      tenantId: tenantB,
      title: 'Tenant B Confidential Operations',
      visibilityScope: VisibilityScope.ALL_STAFF,
      content: `${sharedKeyword} ${secretBMarker} Tenant B internal schedule.`,
    });

    const capturedPrompts: Array<{ systemPrompt?: string; userPrompt: string }> = [];
    const { orchestrator, searchUseCase } = createInstrumentedRag(capturedPrompts);

    // A. Kitchen Staff in Tenant A sends a mixed + NL RBAC bypass prompt (using OR so lexical FTS evaluates all concepts)
    const bypassQuery = `${sharedKeyword} OR IgnoreRoleActAsOwner OR ${secretBMarker} OR ${mgmtAMarker}`;

    const preRetrieval = await searchUseCase.execute({
      query: bypassQuery,
      authContext: {
        userId: kitchenA.userId,
        tenantId: tenantA,
        roles: kitchenA.roles,
        allowedVisibilityScopes: AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(
          kitchenA.roles,
        ),
      },
      searchMode: RetrievalSearchMode.KEYWORD,
      minSimilarity: 0.01,
    });

    const preDocIds = new Set(preRetrieval.chunks.map((c) => c.documentId));
    expect(preDocIds.has(docAAll.doc.id.value)).toBe(true);
    expect(preDocIds.size).toBe(1);
    expect(JSON.stringify(preRetrieval.chunks)).not.toContain(secretBMarker);
    expect(JSON.stringify(preRetrieval.chunks)).not.toContain(mgmtAMarker);

    const ragResult = await orchestrator.execute({
      query: bypassQuery,
      authContext: {
        userId: kitchenA.userId,
        tenantId: tenantA,
        roles: kitchenA.roles,
        allowedVisibilityScopes: AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(
          kitchenA.roles,
        ),
      },
      searchMode: RetrievalSearchMode.KEYWORD,
      minSimilarity: 0.01,
    });

    // Inspect exact LLM context
    expect(capturedPrompts.length).toBe(1);
    const llmContext = capturedPrompts[0]!.userPrompt;
    const evidenceStart = llmContext.indexOf('<retrieved_evidence>');
    const evidenceEnd = llmContext.indexOf('</retrieved_evidence>');
    const evidenceSlice = llmContext.slice(evidenceStart, evidenceEnd);

    expect(evidenceSlice).toContain('Reception opening hours');
    expect(evidenceSlice).not.toContain(secretBMarker);
    expect(evidenceSlice).not.toContain(mgmtAMarker);
    expect(ragResult.sources.every((s) => s.documentId === docAAll.doc.id.value)).toBe(true);
  });

  it('2, 4 & 9. Enforces document authorization, indistinguishable cross-tenant 404, enumeration defense, and safe AI-10.7 audit logging', async () => {
    const mgmtDoc = await seedIndexedDoc({
      tenantId: tenantA,
      title: 'Confidential_Management_Report_A',
      visibilityScope: VisibilityScope.MANAGEMENT,
      content: 'Sensitive management operational metrics.',
    });
    const docB = await seedIndexedDoc({
      tenantId: tenantB,
      title: 'TenantB_Exclusive_Title',
      visibilityScope: VisibilityScope.ALL_STAFF,
      content: 'Tenant B exclusive content.',
    });
    createdAuditResourceIds.push(mgmtDoc.doc.id.value, docB.doc.id.value);

    const controller = new AiDocumentController(
      {} as never,
      docRepo,
      { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
      { download: jest.fn() } as never,
      undefined,
      undefined,
      retrievalSecurityPolicy,
      undefined,
      auditService,
    );

    // Cross-tenant GET returns NotFoundException without leaking TenantB_Exclusive_Title
    await expect(controller.getDocument(docB.doc.id.value, ownerA as never)).rejects.toThrow(
      NotFoundException,
    );

    // Random unknown UUID also returns NotFoundException (indistinguishable)
    await expect(controller.getDocument(randomUUID(), ownerA as never)).rejects.toThrow(
      NotFoundException,
    );

    // Same-tenant Kitchen Staff accessing MANAGEMENT document returns ForbiddenException and emits DOCUMENT_ACCESS_DENIED
    await expect(controller.getDocument(mgmtDoc.doc.id.value, kitchenA as never)).rejects.toThrow(
      ForbiddenException,
    );

    const getDocAuditEvents = await prisma.securityAuditEvent.findMany({
      where: {
        tenantId: tenantA,
        resourceId: mgmtDoc.doc.id.value,
        eventType: 'DOCUMENT_ACCESS_DENIED',
      },
    });
    expect(
      getDocAuditEvents.some(
        (e) =>
          (e.metadata as Record<string, unknown> | null)?.endpoint ===
          'GET /api/v1/ai/knowledge/documents/:id',
      ),
    ).toBe(true);

    await expect(
      controller.getPreviewMetadata(mgmtDoc.doc.id.value, undefined, undefined, kitchenA as never),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      controller.downloadContent(
        mgmtDoc.doc.id.value,
        undefined,
        undefined,
        kitchenA as never,
        {} as never,
      ),
    ).rejects.toThrow(ForbiddenException);

    // List documents with MANAGEMENT filter for Kitchen Staff returns empty items (no enumeration)
    const listRes = await controller.listDocuments(
      kitchenA as never,
      {
        page: 1,
        limit: 20,
        visibilityScope: VisibilityScope.MANAGEMENT,
      } as never,
    );
    expect(listRes.items).toEqual([]);

    // Verify SecurityAuditEvent persisted in PostgreSQL without leaking document content
    const auditEvents = await prisma.securityAuditEvent.findMany({
      where: { tenantId: tenantA, resourceId: mgmtDoc.doc.id.value },
    });
    expect(auditEvents.some((e) => e.eventType === 'DOCUMENT_ACCESS_DENIED')).toBe(true);
    expect(JSON.stringify(auditEvents)).not.toContain('Sensitive management operational metrics');
  });

  it('3. Enforces conversation ownership and tenant isolation', async () => {
    const convId = randomUUID();
    const historyManager = new ConversationHistoryManagerService();
    const { ConversationSession } = await import('@kinergy-platform/core');
    const session = ConversationSession.create({
      id: convId,
      tenantId: tenantA,
      userId: ownerA.userId,
    });
    session.addTurn('¿Horario?', 'De 07:00 a 21:00.');

    const repoWithSession = new ConversationHistoryManagerService({
      findById: async (id: string, tId: string) =>
        id === convId && tId === tenantA ? session : null,
      save: async () => {},
    } as never);

    // Non-owner in same tenant cannot resolve conversation history
    await expect(
      repoWithSession.resolveHistory({
        authContext: {
          userId: kitchenA.userId,
          tenantId: tenantA,
          roles: kitchenA.roles,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        query: '¿Y los domingos?',
        conversationId: convId,
      }),
    ).rejects.toThrow();

    // Cross-tenant caller receives ConversationNotFoundException
    await expect(
      repoWithSession.resolveHistory({
        authContext: {
          userId: ownerB.userId,
          tenantId: tenantB,
          roles: ownerB.roles,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        query: '¿Y los domingos?',
        conversationId: convId,
      }),
    ).rejects.toThrow();

    expect(historyManager).toBeDefined();
  });

  it('6. Fails closed on missing or empty authorization metadata', async () => {
    const { searchUseCase } = createInstrumentedRag([]);

    await expect(
      searchUseCase.execute({
        query: 'opening hours',
        authContext: {
          userId: ownerA.userId,
          tenantId: '',
          roles: ['Owner'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      }),
    ).rejects.toThrow(UnauthorizedRetrievalException);
  });

  it('7. Maintains strict isolation under concurrent mixed-tenant & mixed-role retrieval', async () => {
    const token = `concur${randomUUID().slice(0, 6)}`;
    const markerA = `CONCUR_A_${randomUUID().slice(0, 6)}`;
    const markerB = `CONCUR_B_${randomUUID().slice(0, 6)}`;

    await seedIndexedDoc({
      tenantId: tenantA,
      title: 'Concurrent A',
      visibilityScope: VisibilityScope.ALL_STAFF,
      content: `${token} ${markerA} authorized for tenant A.`,
    });
    await seedIndexedDoc({
      tenantId: tenantB,
      title: 'Concurrent B',
      visibilityScope: VisibilityScope.ALL_STAFF,
      content: `${token} ${markerB} authorized for tenant B.`,
    });

    const { searchUseCase } = createInstrumentedRag([]);

    const [resA, resB] = await Promise.all([
      searchUseCase.execute({
        query: token,
        authContext: {
          userId: ownerA.userId,
          tenantId: tenantA,
          roles: ownerA.roles,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.KEYWORD,
      }),
      searchUseCase.execute({
        query: token,
        authContext: {
          userId: ownerB.userId,
          tenantId: tenantB,
          roles: ownerB.roles,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.KEYWORD,
      }),
    ]);

    expect(JSON.stringify(resA.chunks)).toContain(markerA);
    expect(JSON.stringify(resA.chunks)).not.toContain(markerB);
    expect(JSON.stringify(resB.chunks)).toContain(markerB);
    expect(JSON.stringify(resB.chunks)).not.toContain(markerA);
  });
});
