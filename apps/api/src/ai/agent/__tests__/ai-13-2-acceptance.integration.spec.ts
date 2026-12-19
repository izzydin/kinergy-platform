import { Test, TestingModule } from '@nestjs/testing';
import { AiConversation, ConversationNotFoundError } from '@kinergy-platform/core';
import { PrismaAiConversationRepository } from '@kinergy-platform/core/server';
import { END, START, StateGraph, interrupt } from '@langchain/langgraph';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  AgentRuntimeModule,
  ForbiddenGraphAccessException,
  GraphCheckpointException,
  GraphCheckpointIncompatibleException,
  GraphExecutionException,
  GraphThreadBusyException,
  ILangGraphDefinition,
  ILangGraphExecutionPort,
  InvalidGraphLifecycleTransitionException,
  LANGGRAPH_EXECUTION_PORT,
  SchedulingAgentAnnotation,
  SchedulingAgentState,
  SchedulingConversationContinuityService,
  SchedulingWorkflowRecoveryPolicy,
} from '../index';

const ACCEPTANCE_GRAPH_ID = 'scheduling.acceptance.synthetic';

function buildSyntheticAcceptanceGraph(): ILangGraphDefinition<
  Partial<SchedulingAgentState>,
  SchedulingAgentState
> {
  return {
    graphId: ACCEPTANCE_GRAPH_ID,
    description: 'Deterministic synthetic scheduling graph for AI-13.2.5 acceptance',
    requiresCheckpointer: true,
    buildAndCompile: (checkpointer) => {
      const workflow = new StateGraph(SchedulingAgentAnnotation)
        .addNode('process', async (state) => {
          const query = state.untrustedExtraction.rawClientQuery ?? '';

          if (query === 'UNEXPECTED_ERROR') {
            throw new Error('Synthetic node crash');
          }

          if (query === 'SLOW_EXECUTION') {
            await new Promise((resolve) => setTimeout(resolve, 90));
            return { phase: 'GATHERING_INFO' };
          }

          if (query === 'CONFIRM_NEEDED') {
            const decision = interrupt({
              prompt: 'Confirm synthetic appointment',
              client: state.untrustedExtraction.rawClientQuery,
            });
            return {
              phase: 'COMPLETED',
              untrustedExtraction: {
                ...state.untrustedExtraction,
                rawReasonText: `confirmed:${String(decision)}`,
              },
            };
          }

          return {
            phase: 'GATHERING_INFO',
            intent: 'CREATE_APPOINTMENT',
          };
        })
        .addEdge(START, 'process')
        .addEdge('process', END);

      return workflow.compile({ checkpointer }) as unknown as ReturnType<
        ILangGraphDefinition<Partial<SchedulingAgentState>, SchedulingAgentState>['buildAndCompile']
      >;
    },
  };
}

describe('AI-13.2.5 Scheduling Agent State Integration & Acceptance (PostgreSQL)', () => {
  let prisma: PrismaService;
  let conversationRepo: PrismaAiConversationRepository;
  const runId = Date.now();
  const tenantA = `tenant-acc-a-${runId}`;
  const tenantB = `tenant-acc-b-${runId}`;

  const receptionistAuth: TrustedAiContext = {
    actorId: `staff-acc-1-${runId}`,
    tenantId: tenantA,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const otherActorAuth: TrustedAiContext = {
    actorId: `staff-acc-2-${runId}`,
    tenantId: tenantA,
    roles: ['Trainer'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const tenantBAuth: TrustedAiContext = {
    actorId: `staff-acc-1-${runId}`,
    tenantId: tenantB,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const postgresConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: 'postgres',
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
  };

  const createdConversationIds: string[] = [];

  const createCanonicalConversation = async (
    tenantId: string,
    userId: string,
    title: string,
  ): Promise<AiConversation> => {
    const conv = AiConversation.create({
      tenantId,
      userId,
      title,
    });
    await conversationRepo.save(conv);
    createdConversationIds.push(conv.id.value);
    return conv;
  };

  const bootModule = async (): Promise<TestingModule> => {
    return Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          postgresConfig,
          prisma,
          [buildSyntheticAcceptanceGraph() as unknown as ILangGraphDefinition<unknown, unknown>],
          conversationRepo,
        ),
      ],
    }).compile();
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    conversationRepo = new PrismaAiConversationRepository(prisma);
  });

  afterAll(async () => {
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    if (createdConversationIds.length > 0) {
      await prisma.aiConversation.deleteMany({
        where: { id: { in: createdConversationIds } },
      });
    }
    await prisma.$disconnect();
  });

  it('Scenarios 1 & 2: initializes new conversation, persists checkpoint separately from canonical conversation, and continues across turns', async () => {
    const mod = await bootModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    const conv = await createCanonicalConversation(
      tenantA,
      receptionistAuth.actorId,
      'Kinesiology Booking Chat',
    );

    const turn1 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: conv.id.value,
      turnId: 'turn-acc-1',
      userMessageId: 'msg-acc-1',
      executionId: 'exec-acc-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'Carlos' },
    });

    expect(turn1.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(turn1.threadId).toBe(conv.id.value);
    expect(turn1.executionResult.output?.conversationRef.conversationId).toBe(conv.id.value);
    expect(turn1.executionResult.output?.phase).toBe('GATHERING_INFO');

    // Canonical conversation remains in Kynergy's ai_conversations table; checkpoint is in ai_langgraph_checkpoints
    const persistedConv = await conversationRepo.findById(tenantA, conv.id.value);
    expect(persistedConv?.id.value).toBe(conv.id.value);
    const checkpointCount = await prisma.aiLanggraphCheckpoint.count({
      where: { tenantId: tenantA, threadId: conv.id.value },
    });
    expect(checkpointCount).toBeGreaterThan(0);

    // Scenario 2: Turn 2 continues same thread
    const turn2 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: conv.id.value,
      turnId: 'turn-acc-2',
      userMessageId: 'msg-acc-2',
      executionId: 'exec-acc-2',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawProfessionalQuery: 'MarÃƒÂ­a' },
    });

    expect(turn2.disposition).toBe('CONTINUED_ACTIVE_WORKFLOW');
    expect(turn2.executionResult.output?.conversationRef.lastTurnId).toBe('turn-acc-2');
    expect(turn2.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Carlos');
    expect(turn2.executionResult.output?.untrustedExtraction.rawProfessionalQuery).toBe('MarÃƒÂ­a');

    await mod.close();
  });

  it('Scenarios 3 & 4: survives application restart and rejects resume when authorization is revoked', async () => {
    const conv = await createCanonicalConversation(
      tenantA,
      receptionistAuth.actorId,
      'Restart & Auth Change Chat',
    );

    const mod1 = await bootModule();
    const continuity1 = mod1.get(SchedulingConversationContinuityService);

    const interrupted = await continuity1.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: conv.id.value,
      turnId: 'turn-restart-1',
      userMessageId: 'msg-restart-1',
      executionId: 'exec-restart-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'CONFIRM_NEEDED' },
    });
    expect(interrupted.executionResult.status).toBe('INTERRUPTED');
    await mod1.close();

    // Boot fresh runtime instance
    const mod2 = await bootModule();
    const continuity2 = mod2.get(SchedulingConversationContinuityService);

    // Scenario 4: Revoked permission rejects resume even though checkpoint exists
    await expect(
      continuity2.continueOrStartWorkflow({
        trustedAuth: { ...receptionistAuth, permissions: ['appointments.read'] },
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 'turn-restart-revoked',
        userMessageId: 'msg-restart-revoked',
        executionId: 'exec-restart-revoked',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'YES',
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Authorized actor resumes successfully
    const resumed = await continuity2.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: conv.id.value,
      turnId: 'turn-restart-2',
      userMessageId: 'msg-restart-2',
      executionId: 'exec-restart-2',
      requiredPermissions: ['appointments.create'],
      resumePayload: 'YES',
    });
    expect(resumed.disposition).toBe('RESUMED_INTERRUPTED_WORKFLOW');
    expect(resumed.executionResult.status).toBe('COMPLETED');
    expect(resumed.executionResult.output?.untrustedExtraction.rawReasonText).toBe('confirmed:YES');

    await mod2.close();
  });

  it('Scenario 5: isolates conversations, tenants, and rejects missing conversation associations', async () => {
    const mod = await bootModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    const convA = await createCanonicalConversation(tenantA, receptionistAuth.actorId, 'Conv A');
    const convB = await createCanonicalConversation(tenantA, receptionistAuth.actorId, 'Conv B');

    await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: convA.id.value,
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'SecretClientA' },
    });

    const convBResult = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: convB.id.value,
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e2',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawProfessionalQuery: 'ProfB' },
    });
    expect(convBResult.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(convBResult.executionResult.output?.untrustedExtraction.rawClientQuery).toBeNull();

    // Cross-actor and cross-tenant access to convA rejected
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: otherActorAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: convA.id.value,
        turnId: 't2',
        userMessageId: 'm2',
        executionId: 'e3',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: tenantBAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: convA.id.value,
        turnId: 't2',
        userMessageId: 'm2',
        executionId: 'e4',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    // Non-existent conversation ID does not fall back to any existing thread
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: `non-existent-${runId}`,
        turnId: 't1',
        userMessageId: 'm1',
        executionId: 'e5',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    await mod.close();
  });

  it('Scenario 6: handles missing checkpoints, incompatible schemas, graph failures, interrupts, concurrency, and unavailable checkpointer safely', async () => {
    const mod = await bootModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    const conv = await createCanonicalConversation(
      tenantA,
      receptionistAuth.actorId,
      'Failure Modes Chat',
    );

    // Missing checkpoint when expected -> GraphCheckpointException
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 't-miss',
        userMessageId: 'm-miss',
        executionId: 'e-miss',
        requiredPermissions: ['appointments.create'],
        expectExistingCheckpoint: true,
      }),
    ).rejects.toThrow(GraphCheckpointException);

    // Incompatible schema -> GraphCheckpointIncompatibleException
    const policy = new SchedulingWorkflowRecoveryPolicy();
    expect(() =>
      policy.assess({
        snapshot: {
          graphId: ACCEPTANCE_GRAPH_ID,
          threadId: conv.id.value,
          checkpointId: 'cp-bad',
          next: [],
          isInterrupted: false,
          values: { metadata: { stateSchemaVersion: 2 } } as unknown as SchedulingAgentState,
        },
        conversationId: conv.id.value,
      }),
    ).toThrow(GraphCheckpointIncompatibleException);

    // Unexpected graph failure -> GraphExecutionException & not resumable
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 't-crash',
        userMessageId: 'm-crash',
        executionId: 'e-crash',
        requiredPermissions: ['appointments.create'],
        untrustedExtractionUpdate: { rawClientQuery: 'UNEXPECTED_ERROR' },
      }),
    ).rejects.toThrow(GraphExecutionException);

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 't-crash-resume',
        userMessageId: 'm-crash-resume',
        executionId: 'e-crash-resume',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'RETRY',
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // Interrupted execution without resumePayload -> InvalidGraphLifecycleTransitionException
    await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: ACCEPTANCE_GRAPH_ID,
      conversationId: conv.id.value,
      turnId: 't-int',
      userMessageId: 'm-int',
      executionId: 'e-int',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'CONFIRM_NEEDED' },
    });

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 't-int-no-resume',
        userMessageId: 'm-int-no-resume',
        executionId: 'e-int-no-resume',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // Concurrent same-thread requests -> GraphThreadBusyException
    const convSlow = await createCanonicalConversation(
      tenantA,
      receptionistAuth.actorId,
      'Concurrency Chat',
    );
    const [res1, res2] = await Promise.allSettled([
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: convSlow.id.value,
        turnId: 't-slow-1',
        userMessageId: 'm-slow-1',
        executionId: 'e-slow-1',
        requiredPermissions: ['appointments.create'],
        untrustedExtractionUpdate: { rawClientQuery: 'SLOW_EXECUTION' },
      }),
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: convSlow.id.value,
        turnId: 't-slow-2',
        userMessageId: 'm-slow-2',
        executionId: 'e-slow-2',
        requiredPermissions: ['appointments.create'],
        untrustedExtractionUpdate: { rawClientQuery: 'SLOW_EXECUTION' },
      }),
    ]);

    const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
    const rejected = [res1, res2].filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(GraphThreadBusyException);
    await mod.close();

    // Unavailable checkpointer -> GraphCheckpointException
    const unavailablePort: ILangGraphExecutionPort = {
      isEnabled: () => true,
      listRegisteredGraphIds: () => [ACCEPTANCE_GRAPH_ID],
      execute: jest.fn(),
      getState: jest.fn().mockRejectedValue(new GraphCheckpointException('DB unavailable')),
    };
    const downMod = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(postgresConfig, prisma, [], conversationRepo)],
    })
      .overrideProvider(LANGGRAPH_EXECUTION_PORT)
      .useValue(unavailablePort)
      .compile();

    const downContinuity = downMod.get(SchedulingConversationContinuityService);
    await expect(
      downContinuity.continueOrStartWorkflow({
        trustedAuth: receptionistAuth,
        graphId: ACCEPTANCE_GRAPH_ID,
        conversationId: conv.id.value,
        turnId: 't-down',
        userMessageId: 'm-down',
        executionId: 'e-down',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(GraphCheckpointException);
    await downMod.close();
  });
});
