import { Test, TestingModule } from '@nestjs/testing';
import {
  AiConversation,
  ConversationNotFoundError,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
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

const RECOVERY_TEST_GRAPH_ID = 'scheduling.recovery.test';

function buildRecoveryTestGraph(): ILangGraphDefinition<
  Partial<SchedulingAgentState>,
  SchedulingAgentState
> {
  return {
    graphId: RECOVERY_TEST_GRAPH_ID,
    description: 'Deterministic scheduling recovery test graph',
    requiresCheckpointer: true,
    buildAndCompile: (checkpointer) => {
      const workflow = new StateGraph(SchedulingAgentAnnotation)
        .addNode('step', (state) => {
          const query = state.untrustedExtraction.rawClientQuery ?? '';

          if (query === 'CRASH_ME') {
            throw new Error('Simulated unexpected node failure');
          }

          if (query === 'FAIL_PHASE') {
            return {
              phase: 'FAILED',
              error: {
                code: 'TEST_FAILURE',
                message: 'Deterministic terminal failure',
                recoverable: false,
              },
            };
          }

          if (query === 'NEED_APPROVAL') {
            const decision = interrupt({
              kind: 'CONFIRM_BOOKING',
              clientQuery: query,
            });
            return {
              phase: 'COMPLETED',
              untrustedExtraction: {
                ...state.untrustedExtraction,
                rawReasonText: `approved:${String(decision)}`,
              },
            };
          }

          if (query === 'COMPLETE_NOW') {
            return { phase: 'COMPLETED' };
          }

          if (query === 'SLOW_STEP') {
            // Handled via async node or delay if needed; keep deterministic here
            return { phase: 'GATHERING_INFO' };
          }

          return { phase: 'GATHERING_INFO' };
        })
        .addEdge(START, 'step')
        .addEdge('step', END);

      return workflow.compile({ checkpointer }) as unknown as ReturnType<
        ILangGraphDefinition<Partial<SchedulingAgentState>, SchedulingAgentState>['buildAndCompile']
      >;
    },
  };
}

function createFakeConversationRepo(
  records: ReadonlyArray<{ id: string; tenantId: string; userId: string }>,
): IAiConversationRepositoryPort {
  const byKey = new Map<string, AiConversation>();
  for (const rec of records) {
    byKey.set(
      `${rec.tenantId}::${rec.id}`,
      AiConversation.reconstitute({
        id: rec.id,
        tenantId: rec.tenantId,
        userId: rec.userId,
        title: 'Recovery Test Conversation',
        idempotencyKey: null,
        turnCounter: 1,
        messageCounter: 2,
        lastActivityAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }),
    );
  }

  const repo: Partial<IAiConversationRepositoryPort> = {
    findById: jest.fn(async (tenantId: string, conversationId: string) => {
      return byKey.get(`${tenantId}::${conversationId}`) ?? null;
    }),
  };

  return repo as IAiConversationRepositoryPort;
}

describe('Workflow Persistence & Recovery PostgreSQL Integration (AI-13.2.4)', () => {
  let prisma: PrismaService;
  const runSuffix = Date.now();
  const tenantA = `tenant-rec-a-${runSuffix}`;
  const tenantB = `tenant-rec-b-${runSuffix}`;

  const staffAuth: TrustedAiContext = {
    actorId: 'staff-rec-1',
    tenantId: tenantA,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const otherStaffAuth: TrustedAiContext = {
    actorId: 'staff-rec-2',
    tenantId: tenantA,
    roles: ['Trainer'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const tenantBAuth: TrustedAiContext = {
    actorId: 'staff-rec-1',
    tenantId: tenantB,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const convPersist = `conv-persist-${runSuffix}`;
  const convRestart = `conv-restart-${runSuffix}`;
  const convCrash = `conv-crash-${runSuffix}`;
  const convFail = `conv-fail-${runSuffix}`;
  const convIncompat = `conv-incompat-${runSuffix}`;
  const convConcurrent = `conv-concurrent-${runSuffix}`;
  const convRepeat = `conv-repeat-${runSuffix}`;

  const fakeRepo = createFakeConversationRepo([
    { id: convPersist, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convRestart, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convCrash, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convFail, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convIncompat, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convConcurrent, tenantId: tenantA, userId: staffAuth.actorId },
    { id: convRepeat, tenantId: tenantA, userId: staffAuth.actorId },
  ]);

  const postgresConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: 'postgres',
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
  };

  const createAppModule = async (
    extraGraphs: readonly ILangGraphDefinition<unknown, unknown>[] = [],
  ): Promise<TestingModule> => {
    return Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          postgresConfig,
          prisma,
          [
            buildRecoveryTestGraph() as unknown as ILangGraphDefinition<unknown, unknown>,
            ...extraGraphs,
          ],
          fakeRepo,
        ),
      ],
    }).compile();
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.$disconnect();
  });

  it('persists active workflow state in PostgreSQL across turns', async () => {
    const mod = await createAppModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    const turn1 = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convPersist,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-persist-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'Carlos' },
    });

    expect(turn1.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(turn1.recoveryStatus).toBe('NO_CHECKPOINT');
    expect(turn1.executionResult.output?.phase).toBe('GATHERING_INFO');

    const turn2 = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convPersist,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-persist-2',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawProfessionalQuery: 'Maria' },
    });

    expect(turn2.disposition).toBe('CONTINUED_ACTIVE_WORKFLOW');
    expect(turn2.recoveryStatus).toBe('ACTIVE_CONTINUABLE');
    expect(turn2.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Carlos');
    expect(turn2.executionResult.output?.untrustedExtraction.rawProfessionalQuery).toBe('Maria');

    await mod.close();
  });

  it('recovers and resumes an interrupted workflow after full NestJS runtime recreation', async () => {
    const mod1 = await createAppModule();
    const continuity1 = mod1.get(SchedulingConversationContinuityService);

    const interrupted = await continuity1.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convRestart,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-restart-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'NEED_APPROVAL' },
    });

    expect(interrupted.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(interrupted.executionResult.status).toBe('INTERRUPTED');

    // Simulate process restart by closing the NestJS module completely
    await mod1.close();

    // Boot a brand-new NestJS module connected to the same PostgreSQL database
    const mod2 = await createAppModule();
    const continuity2 = mod2.get(SchedulingConversationContinuityService);

    // Unauthorized actor/tenant cannot resume the persisted workflow after restart
    await expect(
      continuity2.continueOrStartWorkflow({
        trustedAuth: otherStaffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convRestart,
        turnId: 'turn-2-unauth',
        userMessageId: 'msg-2-unauth',
        executionId: 'exec-restart-unauth',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'YES',
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    await expect(
      continuity2.continueOrStartWorkflow({
        trustedAuth: tenantBAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convRestart,
        turnId: 'turn-2-tenantb',
        userMessageId: 'msg-2-tenantb',
        executionId: 'exec-restart-tenantb',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'YES',
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    // Actor who lost required permission cannot resume even with valid conversation ownership
    await expect(
      continuity2.continueOrStartWorkflow({
        trustedAuth: { ...staffAuth, permissions: ['appointments.read'] },
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convRestart,
        turnId: 'turn-2-noperm',
        userMessageId: 'msg-2-noperm',
        executionId: 'exec-restart-noperm',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'YES',
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Authorized actor resumes from PostgreSQL checkpoint
    const resumed = await continuity2.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convRestart,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-restart-2',
      requiredPermissions: ['appointments.create'],
      resumePayload: 'YES',
    });

    expect(resumed.disposition).toBe('RESUMED_INTERRUPTED_WORKFLOW');
    expect(resumed.recoveryStatus).toBe('INTERRUPTED_RESUMABLE');
    expect(resumed.executionResult.status).toBe('COMPLETED');
    expect(resumed.executionResult.output?.untrustedExtraction.rawReasonText).toBe('approved:YES');

    await mod2.close();
  });

  it('handles unexpected node failure without making incomplete checkpoint resumable', async () => {
    const mod = await createAppModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convCrash,
        turnId: 'turn-1',
        userMessageId: 'msg-1',
        executionId: 'exec-crash-1',
        requiredPermissions: ['appointments.create'],
        untrustedExtractionUpdate: { rawClientQuery: 'CRASH_ME' },
      }),
    ).rejects.toThrow(GraphExecutionException);

    // Attempting to resume a crashed (non-interrupted) execution must fail
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convCrash,
        turnId: 'turn-2',
        userMessageId: 'msg-2',
        executionId: 'exec-crash-2',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'RETRY',
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // A normal new turn resets cleanly from the crashed checkpoint
    const recovered = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convCrash,
      turnId: 'turn-3',
      userMessageId: 'msg-3',
      executionId: 'exec-crash-3',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'Carlos' },
    });

    expect(recovered.disposition).toBe('RESET_FROM_TERMINAL_WORKFLOW');
    expect(recovered.recoveryStatus).toBe('INCOMPLETE_CRASHED');
    expect(recovered.executionResult.output?.phase).toBe('GATHERING_INFO');

    await mod.close();
  });

  it('distinguishes FAILED terminal phase and resets on next non-resume turn', async () => {
    const mod = await createAppModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    const failed = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convFail,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-fail-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'FAIL_PHASE' },
    });

    expect(failed.executionResult.output?.phase).toBe('FAILED');

    const reset = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convFail,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-fail-2',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'Ana' },
    });

    expect(reset.disposition).toBe('RESET_FROM_TERMINAL_WORKFLOW');
    expect(reset.recoveryStatus).toBe('TERMINAL_FAILED');

    await mod.close();
  });

  it('rejects missing checkpoints and incompatible state schema versions safely', async () => {
    const mod = await createAppModule();
    const continuity = mod.get(SchedulingConversationContinuityService);

    // Missing checkpoint with expectExistingCheckpoint -> GraphCheckpointException
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convIncompat,
        turnId: 'turn-missing',
        userMessageId: 'msg-missing',
        executionId: 'exec-missing-1',
        requiredPermissions: ['appointments.create'],
        expectExistingCheckpoint: true,
      }),
    ).rejects.toThrow(GraphCheckpointException);

    // Pure policy check for incompatible stateSchemaVersion & prohibited auth fields
    const policy = new SchedulingWorkflowRecoveryPolicy();
    expect(() =>
      policy.assess({
        snapshot: {
          graphId: RECOVERY_TEST_GRAPH_ID,
          threadId: convIncompat,
          checkpointId: 'cp-old',
          next: [],
          isInterrupted: false,
          values: {
            phase: 'GATHERING_INFO',
            intent: 'CREATE_APPOINTMENT',
            conversationRef: {
              conversationId: convIncompat,
              lastTurnId: 't1',
              lastUserMessageId: 'm1',
            },
            untrustedExtraction: {
              rawClientQuery: null,
              rawProfessionalQuery: null,
              rawDateText: null,
              rawTimeText: null,
              rawServiceTypeText: null,
              rawReasonText: null,
            },
            validatedState: {
              clientRef: null,
              professionalRef: null,
              appointmentRef: null,
              requestedSlot: null,
              clarification: null,
              pendingOperation: null,
            },
            metadata: {
              stateSchemaVersion: 999 as unknown as 1,
              workflowId: 'kinergy.kinesiology.scheduling',
              correlationId: null,
              updatedAtIso: null,
            },
            error: null,
          },
        },
        conversationId: convIncompat,
      }),
    ).toThrow(GraphCheckpointIncompatibleException);

    await mod.close();
  });

  it('prevents concurrent same-thread continuation and repeated resume submissions', async () => {
    const slowGraphId = 'scheduling.slow.test';
    const slowGraph: ILangGraphDefinition<Partial<SchedulingAgentState>, SchedulingAgentState> = {
      graphId: slowGraphId,
      description: 'Slow deterministic graph for concurrency and shutdown tests',
      requiresCheckpointer: true,
      buildAndCompile: (checkpointer) => {
        const workflow = new StateGraph(SchedulingAgentAnnotation)
          .addNode('slow', async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return { phase: 'GATHERING_INFO' };
          })
          .addEdge(START, 'slow')
          .addEdge('slow', END);
        return workflow.compile({ checkpointer }) as unknown as ReturnType<
          ILangGraphDefinition<
            Partial<SchedulingAgentState>,
            SchedulingAgentState
          >['buildAndCompile']
        >;
      },
    };

    const mod = await createAppModule([
      slowGraph as unknown as ILangGraphDefinition<unknown, unknown>,
    ]);
    const continuity = mod.get(SchedulingConversationContinuityService);

    const first = continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: slowGraphId,
      conversationId: convConcurrent,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-conc-1',
      requiredPermissions: ['appointments.create'],
    });

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: slowGraphId,
        conversationId: convConcurrent,
        turnId: 'turn-2',
        userMessageId: 'msg-2',
        executionId: 'exec-conc-2',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(GraphThreadBusyException);

    await expect(first).resolves.toMatchObject({ disposition: 'STARTED_NEW_WORKFLOW' });

    // Repeated resume requests: first completes, second with new executionId is rejected
    await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convRepeat,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-rep-1',
      requiredPermissions: ['appointments.create'],
      untrustedExtractionUpdate: { rawClientQuery: 'NEED_APPROVAL' },
    });

    const firstResume = await continuity.continueOrStartWorkflow({
      trustedAuth: staffAuth,
      graphId: RECOVERY_TEST_GRAPH_ID,
      conversationId: convRepeat,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-rep-2',
      requiredPermissions: ['appointments.create'],
      resumePayload: 'CONFIRM',
    });
    expect(firstResume.executionResult.status).toBe('COMPLETED');

    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convRepeat,
        turnId: 'turn-3',
        userMessageId: 'msg-3',
        executionId: 'exec-rep-3',
        requiredPermissions: ['appointments.create'],
        resumePayload: 'CONFIRM',
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    await mod.close();
  });

  it('surfaces checkpointer failure as GraphCheckpointException and aborts in-flight work on shutdown', async () => {
    const failingPort: ILangGraphExecutionPort = {
      isEnabled: () => true,
      listRegisteredGraphIds: () => [RECOVERY_TEST_GRAPH_ID],
      execute: jest.fn(),
      getState: jest
        .fn()
        .mockRejectedValue(new GraphCheckpointException('PostgreSQL connection lost')),
    };

    const failingModule = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(postgresConfig, prisma, [], fakeRepo)],
    })
      .overrideProvider(LANGGRAPH_EXECUTION_PORT)
      .useValue(failingPort)
      .compile();

    const continuity = failingModule.get(SchedulingConversationContinuityService);
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: staffAuth,
        graphId: RECOVERY_TEST_GRAPH_ID,
        conversationId: convPersist,
        turnId: 'turn-err',
        userMessageId: 'msg-err',
        executionId: 'exec-err-1',
        requiredPermissions: ['appointments.create'],
      }),
    ).rejects.toThrow(GraphCheckpointException);
    await failingModule.close();

    // Graceful shutdown aborts in-flight graph execution
    const longGraphId = 'scheduling.shutdown.test';
    const longGraph: ILangGraphDefinition<Partial<SchedulingAgentState>, SchedulingAgentState> = {
      graphId: longGraphId,
      description: 'Shutdown abort test graph',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: (_input, config) =>
          new Promise((_resolve, reject) => {
            const signal = (config as { signal?: AbortSignal } | undefined)?.signal;
            if (signal?.aborted) {
              reject(new Error('Aborted'));
              return;
            }
            signal?.addEventListener('abort', () => reject(new Error('Aborted on shutdown')), {
              once: true,
            });
          }),
      }),
    };

    const shutdownMod = await createAppModule([
      longGraph as unknown as ILangGraphDefinition<unknown, unknown>,
    ]);
    const execPort = shutdownMod.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    const inflight = execPort.execute({
      graphId: longGraphId,
      threadId: `shutdown-thread-${runSuffix}`,
      trustedContext: {
        actorId: staffAuth.actorId,
        tenantId: tenantA,
        roles: staffAuth.roles,
        permissions: staffAuth.permissions,
        conversationId: convPersist,
        executionId: 'exec-shutdown-1',
      },
      input: {},
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    await shutdownMod.close();

    await expect(inflight).rejects.toThrow();
  });
});
