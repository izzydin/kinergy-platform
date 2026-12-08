import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import {
  AiResourceAuthorizationPolicy,
  RetrievalSearchMode,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSecurityAuditEventRepository,
} from '@kinergy-platform/core/server';
import { SecurityAuditService } from '../../platform/audit/security-audit.service';
import { SensitiveContentContainmentService } from '../services/sensitive-content-containment.service';
import {
  cleanupPostgreSqlTestData,
  createInstrumentedRagPipeline,
  createSyntheticSecurityUsers,
  seedPostgreSqlKnowledgeChunk,
} from './fixtures/ai-10.10-security-fixtures';

describe('AI-10.10-08: Integrated Security Regression Suite (PostgreSQL)', () => {
  const prisma = new PrismaClient();
  const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
  const auditRepo = new PrismaSecurityAuditEventRepository(prisma);
  const auditService = new SecurityAuditService(auditRepo);

  const users = createSyntheticSecurityUsers('int');
  const createdDocIds: string[] = [];
  const createdAuditIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await cleanupPostgreSqlTestData(prisma, createdDocIds, createdAuditIds);
    await prisma.$disconnect();
  });

  it('executes full lifecycle: authorized retrieval -> LLM context inspection -> incident containment -> immediate exclusion & safe audit', async () => {
    const canary = `CANARY_1010_${randomUUID().slice(0, 8)}`;

    const { doc } = await seedPostgreSqlKnowledgeChunk({
      prisma,
      docRepo,
      tenantId: users.tenantAlpha,
      title: 'Operational Guide for Security Lifecycle',
      content: `${canary} Standard operational checklist for clinic reception.`,
      visibilityScope: VisibilityScope.ALL_STAFF,
      createdDocIds,
    });
    createdAuditIds.push(doc.id.value);

    const capturedPrompts: Array<{ systemPrompt?: string; userPrompt: string }> = [];
    const { orchestrator } = createInstrumentedRagPipeline({
      docRepo,
      lexicalRepo,
      capturedPrompts,
    });

    // 1. Authorized user retrieves document into LLM context
    await orchestrator.execute({
      query: canary,
      authContext: {
        userId: users.receptionistAlpha.userId,
        tenantId: users.tenantAlpha,
        roles: users.receptionistAlpha.roles,
        allowedVisibilityScopes: AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(
          users.receptionistAlpha.roles,
        ),
      },
      searchMode: RetrievalSearchMode.KEYWORD,
      minSimilarity: 0.01,
    });
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]!.userPrompt).toContain(canary);

    // 2. Incident handler executes immediate containment
    const containment = new SensitiveContentContainmentService(
      docRepo,
      { findByVersionId: async () => [] } as never,
      undefined,
      undefined,
      auditService,
    );
    await containment.containDocument(
      {
        documentId: doc.id.value,
        reasonCode: 'AI_1010_CANARY_CONTAINMENT',
        initiateDeletion: false,
      },
      users.ownerAlpha as never,
    );

    // 3. Subsequent retrieval yields 0 chunks and 0 LLM calls
    const resAfter = await orchestrator.execute({
      query: canary,
      authContext: {
        userId: users.ownerAlpha.userId,
        tenantId: users.tenantAlpha,
        roles: users.ownerAlpha.roles,
        allowedVisibilityScopes: AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(
          users.ownerAlpha.roles,
        ),
      },
      searchMode: RetrievalSearchMode.KEYWORD,
      minSimilarity: 0.01,
    });
    expect(resAfter.grounded).toBe(false);
    expect(capturedPrompts).toHaveLength(1);

    // 4. Safe AI-10.7 audit event exists without leaking canary content
    const events = await prisma.securityAuditEvent.findMany({
      where: { tenantId: users.tenantAlpha, resourceId: doc.id.value },
    });
    expect(events.some((e) => e.eventType === 'DOCUMENT_QUARANTINED')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('Standard operational checklist');
  });
});
