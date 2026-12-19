import { END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import {
  AiConversation,
  AppointmentTypeEnum,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { Test } from '@nestjs/testing';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { AgentRuntimeModule } from '../agent-runtime.module';
import {
  ForbiddenGraphAccessException,
  GraphCheckpointIncompatibleException,
  InvalidGraphLifecycleTransitionException,
} from '../errors/langgraph-runtime.exceptions';
import type { CompiledGraphHandle, ILangGraphDefinition } from '../ports/langgraph-definition.port';
import { SCHEDULING_BOOKING_OPERATION_STORE_PORT } from '../ports/scheduling-booking-operation-store.port';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingWorkflowRecoveryPolicy } from '../services/scheduling-workflow-recovery.policy';
import { SchedulingAgentAnnotation } from '../state/scheduling-agent.state';
import {
  type SchedulingAgentState,
  createInitialSchedulingAgentState,
} from '../state/scheduling-agent-state.types';

const TEST_RECOVERY_GRAPH_ID = 'test.scheduling.recovery' as const;

class EchoSchedulingStateGraph implements ILangGraphDefinition<
  SchedulingAgentState,
  SchedulingAgentState
> {
  public readonly graphId = TEST_RECOVERY_GRAPH_ID;
  public readonly description = 'Echo scheduling state graph for recovery tests';
  public readonly requiresCheckpointer = true;

  public buildAndCompile(
    checkpointer?: BaseCheckpointSaver,
  ): CompiledGraphHandle<SchedulingAgentState, SchedulingAgentState> {
    const graph = new StateGraph(SchedulingAgentAnnotation)
      .addNode('noop', () => ({ phase: 'GATHERING_INFO' as const }))
      .addEdge(START, 'noop')
      .addEdge('noop', END);

    return graph.compile({ checkpointer }) as unknown as CompiledGraphHandle<
      SchedulingAgentState,
      SchedulingAgentState
    >;
  }
}

describe('AI-13.8.5 Checkpoint, Resume and Failure Recovery Security', () => {
  const bookingLifecycle = new SchedulingBookingOperationLifecycle();

  const receptionistAuth: TrustedAiContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main-1',
    authorizedFacilityIds: ['facility-main-1', 'facility-branch-2'],
    roles: ['RECEPTIONIST'],
    permissions: [PERMISSIONS.APPOINTMENTS.READ, PERMISSIONS.APPOINTMENTS.CREATE],
  };

  function makeConv(id: string): AiConversation {
    return AiConversation.reconstitute({
      id,
      tenantId: 'tenant-clinic-a',
      userId: 'user-receptionist-1',
      title: 'Recovery Test',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: new Date('2026-12-18T10:00:00.000Z'),
      createdAt: new Date('2026-12-18T10:00:00.000Z'),
      updatedAt: new Date('2026-12-18T10:00:00.000Z'),
      deletedAt: null,
    });
  }

  async function buildHarness(conversations: Map<string, AiConversation>) {
    const repoMock: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) => {
        const conv = conversations.get(id);
        return conv && conv.tenantId === tenantId ? conv : null;
      }),
    };

    const store = new InMemorySchedulingBookingOperationStoreAdapter();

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
          [new EchoSchedulingStateGraph() as unknown as ILangGraphDefinition<unknown, unknown>],
          repoMock as IAiConversationRepositoryPort,
        ),
      ],
      providers: [{ provide: SCHEDULING_BOOKING_OPERATION_STORE_PORT, useValue: store }],
    })
      .overrideProvider(SCHEDULING_BOOKING_OPERATION_STORE_PORT)
      .useValue(store)
      .compile();

    return {
      moduleRef,
      store,
      continuityService: moduleRef.get(SchedulingConversationContinuityService),
      executionService: moduleRef.get(LangGraphExecutionService),
    };
  }

  function makeConfirmedOp(operationId: string) {
    const proposal = bookingLifecycle.createProposal({
      operationId,
      snapshot: {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-main-1',
        clientId: 'client-1',
        clientDisplayLabel: 'Carlos Perez',
        therapistId: 'therapist-1',
        therapistDisplayLabel: 'Maria Gomez',
        serviceType: AppointmentTypeEnum.TREATMENT,
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        facilityTimeZone: 'America/La_Paz',
      },
      now: new Date('2026-12-18T10:00:00.000Z'),
    });

    const confirmed = bookingLifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-main-1',
        confirmedAtIso: '2026-12-18T10:01:00.000Z',
        utterance: 'Sí',
      },
      trustedContext: {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-main-1',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: 'conv-rec-1',
        executionId: 'exec-rec-1',
      },
      now: new Date('2026-12-18T10:01:00.000Z'),
    });
    if (!confirmed.ok) throw new Error('Expected confirmation ok');
    return confirmed.operation;
  }

  it('rejects incompatible schema versions and mismatched conversationRef in checkpoints', () => {
    const policy = new SchedulingWorkflowRecoveryPolicy();
    const valid = createInitialSchedulingAgentState({
      conversationId: 'conv-1',
      lastActorId: 'user-1',
    });

    expect(() =>
      policy.assess({
        snapshot: {
          graphId: TEST_RECOVERY_GRAPH_ID,
          threadId: 'conv-1',
          isInterrupted: false,
          next: [],
          values: {
            ...valid,
            metadata: { ...valid.metadata, stateSchemaVersion: 999 as never },
          },
        },
        conversationId: 'conv-1',
      }),
    ).toThrow(GraphCheckpointIncompatibleException);

    expect(() =>
      policy.assess({
        snapshot: {
          graphId: TEST_RECOVERY_GRAPH_ID,
          threadId: 'conv-1',
          isInterrupted: false,
          next: [],
          values: {
            ...valid,
            conversationRef: { ...valid.conversationRef, conversationId: 'conv-other' },
          },
        },
        conversationId: 'conv-1',
      }),
    ).toThrow(GraphCheckpointIncompatibleException);
  });

  it('reconciles a stale CONFIRMED checkpoint operation against durable SUCCEEDED and OUTCOME_UNKNOWN store records', async () => {
    const conversations = new Map<string, AiConversation>([
      ['conv-rec-succeeded', makeConv('conv-rec-succeeded')],
      ['conv-rec-unknown', makeConv('conv-rec-unknown')],
      ['conv-rec-scope', makeConv('conv-rec-scope')],
    ]);
    const { moduleRef, store, continuityService, executionService } =
      await buildHarness(conversations);

    const trustedCtx = {
      actorId: receptionistAuth.actorId,
      tenantId: receptionistAuth.tenantId,
      facilityId: 'facility-main-1',
      roles: receptionistAuth.roles,
      permissions: receptionistAuth.permissions,
      conversationId: 'conv-rec-succeeded',
      executionId: 'exec-seed-1',
    };

    // 1. Seed checkpoint with CONFIRMED op, while durable store already recorded SUCCEEDED
    const opSucceeded = makeConfirmedOp('op-rec-suc-1');
    await store.acquireForExecution({ operation: opSucceeded, trustedContext: trustedCtx });
    await store.recordOutcome({
      operationId: opSucceeded.operationId,
      proposalHash: opSucceeded.proposalHash,
      status: 'SUCCEEDED',
      appointmentId: 'appt-done-1',
      appointmentStatus: 'SCHEDULED',
      errorCode: null,
      message: 'Created',
    });

    const baseSucceeded = createInitialSchedulingAgentState({
      conversationId: 'conv-rec-succeeded',
      lastActorId: receptionistAuth.actorId,
    });
    await executionService.execute({
      graphId: TEST_RECOVERY_GRAPH_ID,
      threadId: 'conv-rec-succeeded',
      trustedContext: trustedCtx,
      input: {
        ...baseSucceeded,
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...baseSucceeded.validatedState,
          bookingOperation: opSucceeded,
        },
      },
    });

    const resSucceeded = await continuityService.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: TEST_RECOVERY_GRAPH_ID,
      conversationId: 'conv-rec-succeeded',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-rec-2',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'facility-main-1',
    });

    expect(resSucceeded.disposition).toBe('CONTINUED_ACTIVE_WORKFLOW');
    expect(resSucceeded.executionResult.output?.validatedState.bookingOperation).toBeNull();

    // 2. Seed checkpoint with CONFIRMED op, while durable store has OUTCOME_UNKNOWN
    const opUnknown = makeConfirmedOp('op-rec-unk-1');
    await store.acquireForExecution({
      operation: opUnknown,
      trustedContext: { ...trustedCtx, conversationId: 'conv-rec-unknown' },
    });
    await store.recordOutcome({
      operationId: opUnknown.operationId,
      proposalHash: opUnknown.proposalHash,
      status: 'OUTCOME_UNKNOWN',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'TIMEOUT',
      message: 'Timed out',
    });

    const baseUnknown = createInitialSchedulingAgentState({
      conversationId: 'conv-rec-unknown',
      lastActorId: receptionistAuth.actorId,
    });
    await executionService.execute({
      graphId: TEST_RECOVERY_GRAPH_ID,
      threadId: 'conv-rec-unknown',
      trustedContext: { ...trustedCtx, conversationId: 'conv-rec-unknown' },
      input: {
        ...baseUnknown,
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...baseUnknown.validatedState,
          bookingOperation: opUnknown,
        },
      },
    });

    const resUnknown = await continuityService.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: TEST_RECOVERY_GRAPH_ID,
      conversationId: 'conv-rec-unknown',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-rec-3',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'facility-main-1',
    });

    expect(resUnknown.executionResult.output?.validatedState.bookingOperation?.status).toBe(
      'OUTCOME_UNKNOWN',
    );

    // 3. Facility scope change invalidates pending operation on CONTINUE_ACTIVE
    const opScope = makeConfirmedOp('op-rec-scope-1');
    const baseScope = createInitialSchedulingAgentState({
      conversationId: 'conv-rec-scope',
      lastActorId: receptionistAuth.actorId,
    });
    await executionService.execute({
      graphId: TEST_RECOVERY_GRAPH_ID,
      threadId: 'conv-rec-scope',
      trustedContext: { ...trustedCtx, conversationId: 'conv-rec-scope' },
      input: {
        ...baseScope,
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...baseScope.validatedState,
          bookingOperation: opScope,
        },
      },
    });

    const resScope = await continuityService.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: TEST_RECOVERY_GRAPH_ID,
      conversationId: 'conv-rec-scope',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-rec-4',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'facility-branch-2',
    });

    expect(resScope.executionResult.output?.validatedState.bookingOperation).toBeNull();

    // Ensure unused exception imports stay referenced for type assertions if needed
    expect(ForbiddenGraphAccessException).toBeDefined();
    expect(InvalidGraphLifecycleTransitionException).toBeDefined();

    await moduleRef.close();
  });
});
