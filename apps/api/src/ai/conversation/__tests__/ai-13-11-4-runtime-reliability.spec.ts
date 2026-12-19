import {
  AppointmentTypeEnum,
  GENERATE_GROUNDED_ANSWER_USE_CASE_PORT,
  type IGenerateGroundedAnswerUseCase,
  type RAGTurnExecutionCommand,
} from '@kinergy-platform/core';
import { Test } from '@nestjs/testing';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { GraphThreadBusyException } from '../../agent/errors/langgraph-runtime.exceptions';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../../agent/graphs/scheduling-clarification.graph';
import { SchedulingConversationContinuityService } from '../../agent/services/scheduling-conversation-continuity.service';
import { SchedulingTurnRouterService } from '../../agent/services/scheduling-turn-router.service';
import {
  createInitialSchedulingAgentState,
  type SchedulingAgentState,
} from '../../agent/state/scheduling-agent-state.types';

function makeCommand(overrides?: Partial<RAGTurnExecutionCommand>): RAGTurnExecutionCommand {
  return {
    tenantId: 'tenant-rel-1',
    conversationId: 'conv-rel-1',
    turnId: 'turn-rel-1',
    userMessageId: 'msg-u-1',
    userPrompt: 'Sí, confirmo',
    userMessageMetadata: {
      schedulingAction: {
        actionType: 'CONFIRM_OPERATION',
        operationId: 'op-rel-1',
        proposalHash: 'hash-rel-1',
      },
    },
    canonicalHistory: [],
    attemptId: 'attempt-1',
    attemptNumber: 1,
    actorContext: {
      userId: 'staff-1',
      roles: ['Receptionist'],
      permissions: ['ai.conversations.create', 'scheduling.appointments.create'],
    },
    ...overrides,
  };
}

describe('AI-13.11.4 — Runtime Reliability, Failure Injection & Unknown-Outcome Reconciliation', () => {
  let pipelineAdapter: RAGTurnPipelineAdapter;
  let continuityMock: { continueOrStartWorkflow: jest.Mock };
  let ragMock: jest.Mocked<IGenerateGroundedAnswerUseCase>;

  beforeEach(async () => {
    continuityMock = { continueOrStartWorkflow: jest.fn() };
    ragMock = { execute: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        RAGTurnPipelineAdapter,
        SchedulingTurnRouterService,
        { provide: GENERATE_GROUNDED_ANSWER_USE_CASE_PORT, useValue: ragMock },
        { provide: SchedulingConversationContinuityService, useValue: continuityMock },
      ],
    }).compile();

    pipelineAdapter = moduleRef.get(RAGTurnPipelineAdapter);
  });

  it('maps OUTCOME_UNKNOWN booking state to reconcilable OPERATION_ERROR without claiming success', async () => {
    const base = createInitialSchedulingAgentState({
      conversationId: 'conv-rel-1',
      lastTurnId: 'turn-rel-1',
      lastUserMessageId: 'msg-u-1',
      lastActorId: 'staff-1',
    });
    const unknownState: SchedulingAgentState = {
      ...base,
      phase: 'AWAITING_CONFIRMATION',
      intent: 'CREATE_APPOINTMENT',
      validatedState: {
        ...base.validatedState,
        bookingOperation: {
          schemaVersion: 1,
          operationId: 'op-rel-1',
          proposalHash: 'hash-rel-1',
          idempotencyKey: 'idem-rel-1',
          operationType: 'BOOK',
          status: 'OUTCOME_UNKNOWN',
          createdAtIso: '2026-12-18T10:00:00.000Z',
          expiresAtIso: '2026-12-20T14:30:00.000Z',
          confirmedAtIso: '2026-12-18T10:01:00.000Z',
          confirmedByActorId: 'staff-1',
          snapshot: {
            clientId: 'c-1',
            clientDisplayLabel: 'Carlos López',
            therapistId: 'p-1',
            therapistDisplayLabel: 'Lic. María Pérez',
            roomId: 'room-1',
            serviceType: Object.values(AppointmentTypeEnum)[0]!,
            facilityId: 'fac-1',
            facilityTimeZone: 'America/La_Paz',
            startTimeIso: '2026-12-20T14:00:00.000Z',
            endTimeIso: '2026-12-20T15:00:00.000Z',
            actorId: 'staff-1',
            tenantId: 'tenant-rel-1',
          },
          fieldProvenance: {
            clientId: 'BACKEND_RESOLVED',
            clientDisplayLabel: 'BACKEND_RESOLVED',
            therapistId: 'BACKEND_RESOLVED',
            therapistDisplayLabel: 'BACKEND_RESOLVED',
            roomId: 'BACKEND_VALIDATED',
            serviceType: 'NORMALIZED',
            facilityId: 'TRUSTED_CONTEXT',
            facilityTimeZone: 'TRUSTED_CONTEXT',
            startTimeIso: 'BACKEND_VALIDATED',
            endTimeIso: 'BACKEND_VALIDATED',
            actorId: 'TRUSTED_CONTEXT',
            tenantId: 'TRUSTED_CONTEXT',
          },
          executionResult: {
            status: 'OUTCOME_UNKNOWN',
            appointmentId: null,
            appointmentStatus: null,
            errorCode: 'OUTCOME_UNKNOWN',
            message: 'Lost response after commit.',
            recordedAtIso: '2026-12-18T10:01:05.000Z',
          },
        },
      },
    };

    continuityMock.continueOrStartWorkflow.mockResolvedValueOnce({
      disposition: 'RESUMED_INTERRUPTED_WORKFLOW',
      recoveryStatus: 'INTERRUPTED_RESUMABLE',
      conversationId: 'conv-rel-1',
      threadId: 'conv-rel-1',
      turnId: 'turn-rel-1',
      userMessageId: 'msg-u-1',
      executionResult: {
        executionId: 'exec_turn-rel-1_1',
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'conv-rel-1',
        status: 'INTERRUPTED',
        lifecycleStatus: 'INTERRUPTED',
        output: unknownState,
      },
    });

    const result = await pipelineAdapter.executeTurn(makeCommand());
    expect(ragMock.execute).not.toHaveBeenCalled();
    expect(result.outcome).toBe('SUCCESS');
    expect(result.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({
        kind: 'OPERATION_ERROR',
        errorCode: 'OUTCOME_UNKNOWN',
        reconcilable: true,
        retryable: false,
      }),
    );
  });

  it('returns typed SCHEDULING_WORKFLOW_ERROR on transient continuity timeout without RAG fallback', async () => {
    continuityMock.continueOrStartWorkflow.mockRejectedValueOnce(
      new Error('Timeout waiting for PostgreSQL checkpointer'),
    );

    const result = await pipelineAdapter.executeTurn(makeCommand());
    expect(ragMock.execute).not.toHaveBeenCalled();
    expect(result.outcome).toBe('FAILED');
    expect(result.errorCode).toBe('SCHEDULING_WORKFLOW_ERROR');
  });

  it('returns GRAPH_THREAD_BUSY on concurrent thread contention without RAG fallback', async () => {
    continuityMock.continueOrStartWorkflow.mockRejectedValueOnce(
      new GraphThreadBusyException('conv-rel-1'),
    );

    const result = await pipelineAdapter.executeTurn(makeCommand());
    expect(ragMock.execute).not.toHaveBeenCalled();
    expect(result.outcome).toBe('FAILED');
    expect(result.errorCode).toBe('GRAPH_THREAD_BUSY');
  });
});
