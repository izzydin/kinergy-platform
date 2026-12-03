import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  ConversationNotFoundError,
  InvalidMetadataFilterException,
  ISecurityAuditEventRepositoryPort,
  SecurityAuditEvent,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
  UnauthorizedConversationAccessException,
  UnauthorizedRetrievalException,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { SecurityAuditService } from '../../platform/audit/security-audit.service';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { AiRAGController } from '../controllers/ai-rag.controller';
import { AiConversationController } from '../conversation/ai-conversation.controller';
import { TrustedAiContext } from '../conversation/decorators/trusted-ai-context.decorator';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';

describe('AI-10.7-06: Retrieval & Conversation Security Audit Integration', () => {
  let recordedEvents: SecurityAuditEvent[];
  let mockAuditRepo: jest.Mocked<ISecurityAuditEventRepositoryPort>;
  let auditService: SecurityAuditService;

  const doctorUser: AuthenticatedUserPayload = {
    id: 'usr_doc_1',
    userId: 'usr_doc_1',
    email: 'doc@kinergy.local',
    status: 'ACTIVE',
    roles: ['Therapist'],
    permissions: ['ai.knowledge.query'],
    tenantId: 'ten_alpha',
  };

  const trustedDoctor: TrustedAiContext = {
    actorId: 'usr_doc_1',
    tenantId: 'ten_alpha',
    roles: ['Therapist'],
    permissions: ['ai.conversations.read'],
  };

  const trustedOwner: TrustedAiContext = {
    actorId: 'usr_owner_1',
    tenantId: 'ten_alpha',
    roles: ['Owner'],
    permissions: ['ai.conversations.audit'],
  };

  const createRagController = (executeMock: jest.Mock) => {
    const policy = new RetrievalSecurityPolicyService({
      findById: jest.fn(),
      save: jest.fn(),
      findAll: jest.fn(),
    } as unknown as ConstructorParameters<typeof RetrievalSecurityPolicyService>[0]);

    return new AiRAGController(
      { execute: executeMock } as unknown as ConstructorParameters<typeof AiRAGController>[0],
      policy,
      auditService,
    );
  };

  beforeEach(() => {
    recordedEvents = [];
    mockAuditRepo = {
      append: jest.fn<Promise<SecurityAuditEvent>, [SecurityAuditEvent]>(async (ev) => {
        recordedEvents.push(ev);
        return ev;
      }),
      findById: jest.fn<Promise<SecurityAuditEvent | null>, [string, string]>(async () => null),
      query: jest.fn<Promise<SecurityAuditEventPage>, [SecurityAuditEventQuery]>(async () => ({
        items: [],
        nextCursor: null,
        hasMore: false,
      })),
    };
    auditService = new SecurityAuditService(mockAuditRepo);
  });

  it('records RETRIEVAL_AUTHORIZATION_FAILURE without leaking user prompt and ignores ordinary empty results', async () => {
    const emptyRag = createRagController(
      jest.fn().mockResolvedValue({
        answer: 'No relevant documents found.',
        grounded: false,
        sources: [],
        metadata: { model: 'qwen3:4b', retrievalCount: 0, latencyMs: 12, finishReason: 'stop' },
      }),
    );

    await emptyRag.queryKnowledge(doctorUser, { query: 'obscure topic' });
    expect(recordedEvents).toHaveLength(0);

    const deniedRag = createRagController(
      jest.fn().mockRejectedValue(new UnauthorizedRetrievalException('Cross-tenant denied')),
    );

    await CorrelationContext.run(
      {
        correlationId: 'corr_ret_denied_1',
        requestId: 'req_1',
        ipAddress: '127.0.0.1',
        userAgent: 'Jest',
        sourceChannel: 'API',
      },
      async () => {
        await expect(
          deniedRag.queryKnowledge(doctorUser, { query: 'sensitive patient query' }),
        ).rejects.toThrow(ForbiddenException);
      },
    );

    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.eventType).toBe('RETRIEVAL_AUTHORIZATION_FAILURE');
    expect(recordedEvents[0]?.outcome).toBe('DENIED');
    expect(recordedEvents[0]?.correlationId).toBe('corr_ret_denied_1');
    expect(JSON.stringify(recordedEvents[0]?.metadata)).not.toContain('sensitive patient query');
  });

  it('records RETRIEVAL_METADATA_INVALID on InvalidMetadataFilterException and stays fail-closed if audit fails', async () => {
    mockAuditRepo.append.mockRejectedValueOnce(new Error('Audit DB unavailable'));
    const badFilterRag = createRagController(
      jest.fn().mockRejectedValue(new InvalidMetadataFilterException('Disallowed filter key')),
    );

    await expect(badFilterRag.queryKnowledge(doctorUser, { query: 'test query' })).rejects.toThrow(
      BadRequestException,
    );

    // Even with normal repo, InvalidMetadataFilterException emits RETRIEVAL_METADATA_INVALID
    mockAuditRepo.append.mockImplementation(async (ev) => {
      recordedEvents.push(ev);
      return ev;
    });

    await expect(badFilterRag.queryKnowledge(doctorUser, { query: 'test query' })).rejects.toThrow(
      BadRequestException,
    );

    expect(recordedEvents[0]?.eventType).toBe('RETRIEVAL_METADATA_INVALID');
    expect(recordedEvents[0]?.outcome).toBe('REJECTED');
  });

  it('records CONVERSATION_ACCESS_DENIED on ConversationNotFoundError and CONVERSATION_OWNERSHIP_VALIDATION_FAILED on ownership denial without leaking existence', async () => {
    const getConv = {
      execute: jest
        .fn()
        .mockRejectedValue(new ConversationNotFoundError('conv_foreign', 'ten_alpha')),
    };
    const updateTitle = {
      execute: jest
        .fn()
        .mockRejectedValue(new UnauthorizedConversationAccessException('Not owner')),
    };
    const inspect = {
      execute: jest.fn().mockResolvedValue({
        auditLogId: 'aud_1',
        conversation: {
          id: 'conv_1',
          title: 'Session',
          turnCounter: 1,
          messageCounter: 2,
          status: 'ACTIVE',
          createdAt: new Date(),
          updatedAt: new Date(),
          lastActivityAt: new Date(),
        },
        messages: [],
      }),
    };

    const noop = { execute: jest.fn() };
    const controller = new AiConversationController(
      noop as unknown as ConstructorParameters<typeof AiConversationController>[0],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[1],
      getConv as unknown as ConstructorParameters<typeof AiConversationController>[2],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[3],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[4],
      updateTitle as unknown as ConstructorParameters<typeof AiConversationController>[5],
      noop as unknown as ConstructorParameters<typeof AiConversationController>[6],
      inspect as unknown as ConstructorParameters<typeof AiConversationController>[7],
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

    await expect(controller.getConversation(trustedDoctor, 'conv_foreign')).rejects.toThrow(
      ConversationNotFoundError,
    );
    expect(recordedEvents[0]?.eventType).toBe('CONVERSATION_ACCESS_DENIED');
    expect(recordedEvents[0]?.reasonCode).toBe('CONVERSATION_NOT_FOUND_OR_UNAUTHORIZED');

    await expect(
      controller.updateTitle(trustedDoctor, 'conv_other', { title: 'New' }),
    ).rejects.toThrow(UnauthorizedConversationAccessException);
    expect(recordedEvents[1]?.eventType).toBe('CONVERSATION_OWNERSHIP_VALIDATION_FAILED');

    await controller.auditInspect(trustedOwner, 'conv_1', {
      reason: 'Clinical oversight review',
    });
    expect(recordedEvents[2]?.eventType).toBe('CONVERSATION_PRIVILEGED_INSPECTED');
    expect(recordedEvents[2]?.actorType).toBe('ADMIN');
  });
});
