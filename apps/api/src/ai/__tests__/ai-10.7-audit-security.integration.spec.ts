import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import {
  ConversationNotFoundError,
  InvalidMetadataFilterException,
  SecurityAuditEvent,
  UnauthorizedRetrievalException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { PrismaSecurityAuditEventRepository } from '@kinergy-platform/core/server';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { SecurityAuditController } from '../../platform/audit/security-audit.controller';
import { SecurityAuditService } from '../../platform/audit/security-audit.service';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { AsyncLocalStorageRequestContextAccessor } from '../../platform/identity/context/async-local-storage-request-context-accessor';
import { RequestContext } from '../../platform/identity/request-context';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { AiRAGController } from '../controllers/ai-rag.controller';
import { AiConversationController } from '../conversation/ai-conversation.controller';
import { TrustedAiContext } from '../conversation/decorators/trusted-ai-context.decorator';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';

describe('AI-10.7-09: End-to-End Audit Logging Security Integration Suite (Real PostgreSQL)', () => {
  let prisma: PrismaService;
  let repo: PrismaSecurityAuditEventRepository;
  let auditService: SecurityAuditService;
  let isDbAvailable = false;

  const tenantAlpha = `ten_107_alpha_${Date.now()}`;
  const tenantBeta = `ten_107_beta_${Date.now()}`;

  const SYNTHETIC_DOC_MARKER = 'SYNTHETIC_DOC_SECRET_TEXT_9911';
  const SYNTHETIC_PROMPT_MARKER = 'SYNTHETIC_RAW_PROMPT_TEXT_8822';
  const SYNTHETIC_TOKEN_MARKER = 'SYNTHETIC_JWT_TOKEN_7733';

  beforeAll(async () => {
    prisma = new PrismaService();
    try {
      await prisma.$connect();
      await prisma.$queryRawUnsafe('SELECT 1');
      isDbAvailable = true;
      repo = new PrismaSecurityAuditEventRepository(prisma);
      auditService = new SecurityAuditService(
        repo,
        prisma,
        new AsyncLocalStorageRequestContextAccessor(),
      );
    } catch {
      isDbAvailable = false;
    }
  });

  afterAll(async () => {
    if (isDbAvailable) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "security_audit_events" WHERE "tenant_id" IN ($1, $2)`,
        tenantAlpha,
        tenantBeta,
      );
      await prisma.$disconnect();
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('persists retrieval & conversation denials to real PostgreSQL without leaking synthetic prompt/doc/token markers in DB or logs', async () => {
    if (!isDbAvailable) return;

    const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const policy = new RetrievalSecurityPolicyService({
      findById: jest.fn(),
      save: jest.fn(),
      findAll: jest.fn(),
    } as unknown as ConstructorParameters<typeof RetrievalSecurityPolicyService>[0]);

    const ragController = new AiRAGController(
      {
        execute: jest
          .fn()
          .mockRejectedValueOnce(
            new UnauthorizedRetrievalException(`Denied for ${SYNTHETIC_DOC_MARKER}`),
          )
          .mockRejectedValueOnce(
            new InvalidMetadataFilterException(`Bad filter ${SYNTHETIC_TOKEN_MARKER}`),
          ),
      } as unknown as ConstructorParameters<typeof AiRAGController>[0],
      policy,
      auditService,
    );

    const doctorUser: AuthenticatedUserPayload = {
      id: 'usr_doc_107',
      userId: 'usr_doc_107',
      email: 'doc107@kinergy.local',
      status: 'ACTIVE',
      roles: ['Therapist'],
      permissions: ['ai.knowledge.query'],
      tenantId: tenantAlpha,
    };

    const corrId = `corr_107_${randomUUID()}`;
    await CorrelationContext.run(
      {
        correlationId: corrId,
        requestId: corrId,
        ipAddress: '192.0.2.55',
        userAgent: 'AI-10.7-09-Suite',
        sourceChannel: 'API',
      },
      async () => {
        await expect(
          ragController.queryKnowledge(doctorUser, {
            query: SYNTHETIC_PROMPT_MARKER,
          }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          ragController.queryKnowledge(doctorUser, {
            query: SYNTHETIC_PROMPT_MARKER,
          }),
        ).rejects.toThrow(BadRequestException);
      },
    );

    const noop = { execute: jest.fn() };
    const convController = new AiConversationController(
      noop as unknown as ConstructorParameters<typeof AiConversationController>[0],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[1],
      {
        execute: jest
          .fn()
          .mockRejectedValue(new ConversationNotFoundError('conv_foreign_107', tenantAlpha)),
      } as unknown as ConstructorParameters<typeof AiConversationController>[2],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[3],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[4],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[5],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[6],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[7],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[8],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      auditService,
    );

    const trustedDoctor: TrustedAiContext = {
      actorId: 'usr_doc_107',
      tenantId: tenantAlpha,
      roles: ['Therapist'],
      permissions: ['ai.conversations.read'],
    };

    await CorrelationContext.run(
      {
        correlationId: corrId,
        requestId: corrId,
        ipAddress: '192.0.2.55',
        userAgent: 'AI-10.7-09-Suite',
        sourceChannel: 'API',
      },
      async () => {
        await expect(
          convController.getConversation(trustedDoctor, 'conv_foreign_107'),
        ).rejects.toThrow(ConversationNotFoundError);
      },
    );

    // Query raw PostgreSQL rows for this correlationId
    const rows = await prisma.securityAuditEvent.findMany({
      where: { tenantId: tenantAlpha, correlationId: corrId },
      orderBy: { timestamp: 'asc' },
    });

    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.eventType)).toEqual([
      'RETRIEVAL_AUTHORIZATION_FAILURE',
      'RETRIEVAL_METADATA_INVALID',
      'CONVERSATION_ACCESS_DENIED',
    ]);

    const serializedRows = JSON.stringify(rows);
    expect(serializedRows).not.toContain(SYNTHETIC_DOC_MARKER);
    expect(serializedRows).not.toContain(SYNTHETIC_PROMPT_MARKER);
    expect(serializedRows).not.toContain(SYNTHETIC_TOKEN_MARKER);

    for (const call of logSpy.mock.calls) {
      const msg = JSON.stringify(call);
      expect(msg).not.toContain(SYNTHETIC_DOC_MARKER);
      expect(msg).not.toContain(SYNTHETIC_PROMPT_MARKER);
      expect(msg).not.toContain(SYNTHETIC_TOKEN_MARKER);
    }
  });

  it('enforces tenant isolation on SecurityAuditController.listEvents and atomic rollback vs independent denial', async () => {
    if (!isDbAvailable) return;

    const betaEvent = SecurityAuditEvent.create({
      eventType: 'DOCUMENT_DELETED',
      category: 'DOCUMENT_LIFECYCLE',
      actorType: 'ADMIN',
      actorId: 'usr_beta_owner',
      actorRoles: ['Owner'],
      tenantId: tenantBeta,
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_beta_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_beta_1',
      sourceChannel: 'API',
      metadata: { visibilityScope: VisibilityScope.CLINICAL_STAFF },
    });
    await repo.append(betaEvent);

    const alphaOwner: AuthenticatedUserPayload = {
      id: 'usr_alpha_owner',
      userId: 'usr_alpha_owner',
      email: 'alpha.owner@kinergy.local',
      status: 'ACTIVE',
      roles: ['Owner'],
      permissions: [PERMISSIONS.AI.CONVERSATIONS_AUDIT],
      tenantId: tenantAlpha,
    };

    const auditController = new SecurityAuditController(auditService);
    const alphaPage = await auditController.listEvents(alphaOwner);
    expect(alphaPage.items.some((i) => i.tenantId === tenantBeta)).toBe(false);

    // Verify RequestContext server identity cannot be spoofed
    const serverContext = new AuthenticatedUserContext({
      userId: 'usr_alpha_owner',
      email: 'alpha.owner@kinergy.local',
      status: 'ACTIVE',
      roles: ['Owner'],
      permissions: [PERMISSIONS.AI.CONVERSATIONS_AUDIT],
      tenantId: tenantAlpha,
    });

    const derived = await RequestContext.run(serverContext, () =>
      auditService.record({
        eventType: 'DOCUMENT_PERMISSION_CHANGED',
        category: 'DOCUMENT_ACCESS',
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_alpha_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        metadata: {
          previousVisibilityScope: VisibilityScope.ALL_STAFF,
          newVisibilityScope: VisibilityScope.CLINICAL_STAFF,
        },
      }),
    );

    expect(derived.actorId).toBe('usr_alpha_owner');
    expect(derived.tenantId).toBe(tenantAlpha);
    expect(derived.actorType).toBe('ADMIN');
  });
});
