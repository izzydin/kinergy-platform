import { Test } from '@nestjs/testing';
import {
  AiConversation,
  ConversationNotFoundError,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { END, START, StateGraph, interrupt } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import {
  AgentRuntimeModule,
  CompiledGraphHandle,
  GraphCheckpointException,
  ILangGraphDefinition,
  InvalidGraphLifecycleTransitionException,
  SchedulingAgentAnnotation,
  SchedulingAgentState,
  SchedulingConversationContinuityService,
} from '../index';

const CONTINUITY_TEST_GRAPH_ID = 'test.scheduling.continuity';

/**
 * Deterministic multi-turn test graph over SchedulingAgentAnnotation.
 * Simulates gathering -> interrupt -> completed without LLM or scheduling tools.
 */
class ContinuityTestGraph implements ILangGraphDefinition<
  SchedulingAgentState,
  SchedulingAgentState
> {
  public readonly graphId = CONTINUITY_TEST_GRAPH_ID;
  public readonly description = 'Deterministic continuity test graph';
  public readonly requiresCheckpointer = true;

  public buildAndCompile(
    checkpointer?: BaseCheckpointSaver,
  ): CompiledGraphHandle<SchedulingAgentState, SchedulingAgentState> {
    const graph = new StateGraph(SchedulingAgentAnnotation)
      .addNode('step', (state) => {
        // Turn 1: client only -> stay GATHERING_INFO
        if (state.untrustedExtraction.rawClientQuery && !state.untrustedExtraction.rawDateText) {
          return { phase: 'GATHERING_INFO' as const, intent: 'CREATE_APPOINTMENT' as const };
        }
        // Turn 2: date added -> interrupt for confirmation, then complete on resume
        if (state.untrustedExtraction.rawDateText) {
          const decision = interrupt({
            client: state.untrustedExtraction.rawClientQuery,
            date: state.untrustedExtraction.rawDateText,
          });
          return {
            phase: 'COMPLETED' as const,
            intent: 'CREATE_APPOINTMENT' as const,
            validatedState: {
              ...state.validatedState,
              pendingOperation:
                decision && (decision as { approved?: boolean }).approved
                  ? null
                  : state.validatedState.pendingOperation,
            },
          };
        }
        return { phase: 'GATHERING_INFO' as const };
      })
      .addEdge(START, 'step')
      .addEdge('step', END);

    return graph.compile({ checkpointer }) as unknown as CompiledGraphHandle<
      SchedulingAgentState,
      SchedulingAgentState
    >;
  }
}

describe('SchedulingConversationContinuityService (AI-13.2.3)', () => {
  const receptionistA: TrustedAiContext = {
    actorId: 'staff-a',
    tenantId: 'tenant-a',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
  };

  const receptionistB: TrustedAiContext = {
    actorId: 'staff-b',
    tenantId: 'tenant-a',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
  };

  const tenantBUser: TrustedAiContext = {
    actorId: 'staff-a',
    tenantId: 'tenant-b',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
  };

  const makeConv = (id: string, tenantId: string, userId: string): AiConversation =>
    AiConversation.reconstitute({
      id,
      tenantId,
      userId,
      title: 'Chat',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });

  const setup = async (conversations: Map<string, AiConversation>) => {
    const mockConvRepo: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) => {
        const conv = conversations.get(id);
        if (!conv || conv.tenantId !== tenantId) {
          return null;
        }
        return conv;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          {
            ...DEFAULT_AI_CONFIG,
            enabled: true,
            langgraphEnabled: true,
            langgraphCheckpointerProvider: 'memory',
          },
          undefined,
          [new ContinuityTestGraph() as unknown as ILangGraphDefinition<unknown, unknown>],
          mockConvRepo as IAiConversationRepositoryPort,
        ),
      ],
    }).compile();

    return {
      moduleRef,
      continuity: moduleRef.get(SchedulingConversationContinuityService),
    };
  };

  it('continues workflow across multiple turns, preserves distinct IDs, interrupts/resumes, and resets after COMPLETED', async () => {
    const conversations = new Map<string, AiConversation>([
      ['conv-1', makeConv('conv-1', 'tenant-a', 'staff-a')],
    ]);
    const { moduleRef, continuity } = await setup(conversations);

    // 1. First invocation in conversation
    const turn1 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-1',
      correlationId: 'corr-1',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      untrustedExtractionUpdate: { rawClientQuery: 'Carlos' },
    });

    expect(turn1.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(turn1.conversationId).toBe('conv-1');
    expect(turn1.threadId).toBe('conv-1');
    expect(turn1.turnId).toBe('turn-1');
    expect(turn1.userMessageId).toBe('msg-1');
    expect(turn1.executionResult.executionId).toBe('exec-1');
    expect(turn1.executionResult.output?.phase).toBe('GATHERING_INFO');
    expect(turn1.executionResult.output?.conversationRef.lastTurnId).toBe('turn-1');

    // 2. Second message continues active workflow and triggers interrupt()
    const turn2 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-1',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-2',
      correlationId: 'corr-2',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      untrustedExtractionUpdate: { rawDateText: 'tomorrow 10am' },
    });

    expect(turn2.disposition).toBe('CONTINUED_ACTIVE_WORKFLOW');
    expect(turn2.executionResult.status).toBe('INTERRUPTED');

    // 3. Attempting to send non-resume message while INTERRUPTED is rejected
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistA,
        graphId: CONTINUITY_TEST_GRAPH_ID,
        conversationId: 'conv-1',
        turnId: 'turn-3',
        userMessageId: 'msg-3',
        executionId: 'exec-3-bad',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // 4. Resume interrupted workflow -> COMPLETED
    const turn3 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-1',
      turnId: 'turn-3',
      userMessageId: 'msg-3',
      executionId: 'exec-3',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      resumePayload: { approved: true },
    });

    expect(turn3.disposition).toBe('RESUMED_INTERRUPTED_WORKFLOW');
    expect(turn3.executionResult.status).toBe('COMPLETED');
    expect(turn3.executionResult.output?.phase).toBe('COMPLETED');

    // 5. Subsequent message after COMPLETED starts fresh workflow state without leaking prior extraction
    const turn4 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-1',
      turnId: 'turn-4',
      userMessageId: 'msg-4',
      executionId: 'exec-4',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      untrustedExtractionUpdate: { rawClientQuery: 'Lucia' },
    });

    expect(turn4.disposition).toBe('RESET_FROM_TERMINAL_WORKFLOW');
    expect(turn4.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Lucia');
    expect(turn4.executionResult.output?.untrustedExtraction.rawDateText).toBeNull();

    await moduleRef.close();
  });

  it('isolates workflows between conversations, tenants, and unauthorized actors, and fails closed on missing checkpoints', async () => {
    const conversations = new Map<string, AiConversation>([
      ['conv-iso-1', makeConv('conv-iso-1', 'tenant-a', 'staff-a')],
      ['conv-iso-2', makeConv('conv-iso-2', 'tenant-a', 'staff-a')],
      ['conv-iso-b', makeConv('conv-iso-b', 'tenant-b', 'staff-a')],
    ]);
    const { moduleRef, continuity } = await setup(conversations);

    // Start conv-iso-1
    await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-iso-1',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e1',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      untrustedExtractionUpdate: { rawClientQuery: 'Carlos' },
    });

    // conv-iso-2 must start fresh (no state leak from conv-iso-1)
    const conv2Result = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistA,
      graphId: CONTINUITY_TEST_GRAPH_ID,
      conversationId: 'conv-iso-2',
      turnId: 't2',
      userMessageId: 'm2',
      executionId: 'e2',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
    });
    expect(conv2Result.disposition).toBe('STARTED_NEW_WORKFLOW');
    expect(conv2Result.executionResult.output?.untrustedExtraction.rawClientQuery).toBeNull();

    // Cross-tenant access to conv-iso-1 rejected
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: tenantBUser,
        graphId: CONTINUITY_TEST_GRAPH_ID,
        conversationId: 'conv-iso-1',
        turnId: 't3',
        userMessageId: 'm3',
        executionId: 'e3',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    // Unauthorized peer user in same tenant rejected
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: receptionistB,
        graphId: CONTINUITY_TEST_GRAPH_ID,
        conversationId: 'conv-iso-1',
        turnId: 't4',
        userMessageId: 'm4',
        executionId: 'e4',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    // Missing checkpoint when caller expects continuation/resume -> GraphCheckpointException (fail closed)
    await expect(
      continuity.continueOrStartWorkflow({
        trustedAuth: tenantBUser,
        graphId: CONTINUITY_TEST_GRAPH_ID,
        conversationId: 'conv-iso-b',
        turnId: 't5',
        userMessageId: 'm5',
        executionId: 'e5',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
        expectExistingCheckpoint: true,
      }),
    ).rejects.toThrow(GraphCheckpointException);

    await moduleRef.close();
  });
});
