import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AppointmentTypeEnum,
  GENERATE_GROUNDED_ANSWER_USE_CASE_PORT,
  type IGenerateGroundedAnswerUseCase,
  type MessageHistoryResultDto,
  type RAGTurnExecutionCommand,
} from '@kinergy-platform/core';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import {
  ForbiddenGraphAccessException,
  GraphThreadBusyException,
} from '../../agent/errors/langgraph-runtime.exceptions';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../../agent/graphs/scheduling-clarification.graph';
import { SchedulingConversationContinuityService } from '../../agent/services/scheduling-conversation-continuity.service';
import { SchedulingTurnRouterService } from '../../agent/services/scheduling-turn-router.service';
import {
  createInitialSchedulingAgentState,
  type SchedulingAgentState,
} from '../../agent/state/scheduling-agent-state.types';
import { AiConversationController } from '../ai-conversation.controller';
import { AiConversationResponseMapper } from '../mappers/ai-conversation-response.mapper';
import type { TrustedAiContext } from '../decorators/trusted-ai-context.decorator';

function makeCommand(overrides?: Partial<RAGTurnExecutionCommand>): RAGTurnExecutionCommand {
  return {
    tenantId: 'tenant-1',
    conversationId: 'conv-1',
    turnId: 'turn-1',
    userMessageId: 'msg-u-1',
    userPrompt: 'Selecciono el horario 10:00 - 11:00',
    userMessageMetadata: {
      schedulingAction: {
        actionType: 'SELECT_SLOT',
        slotId: 'slot-1',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T15:00:00.000Z',
        roomId: 'room-1',
      },
    },
    canonicalHistory: [],
    attemptId: 'attempt-1',
    attemptNumber: 1,
    actorContext: {
      userId: 'staff-1',
      roles: ['RECEPTIONIST'],
      permissions: ['ai.conversations.create', 'scheduling.appointments.create'],
    },
    ...overrides,
  };
}

describe('AI-13.10.1 — Backend Scheduling Conversation Runtime Integration', () => {
  let pipelineAdapter: RAGTurnPipelineAdapter;
  let continuityMock: jest.Mocked<
    Pick<SchedulingConversationContinuityService, 'continueOrStartWorkflow'>
  >;
  let ragMock: jest.Mocked<IGenerateGroundedAnswerUseCase>;

  beforeEach(async () => {
    continuityMock = {
      continueOrStartWorkflow: jest.fn(),
    };
    ragMock = {
      execute: jest.fn().mockResolvedValue({
        answer: 'Respuesta clínica RAG.',
        grounded: true,
        sources: [],
        metadata: {
          model: 'qwen3:4b',
          retrievalCount: 2,
          latencyMs: 42,
          finishReason: 'stop',
        },
      }),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        RAGTurnPipelineAdapter,
        SchedulingTurnRouterService,
        {
          provide: GENERATE_GROUNDED_ANSWER_USE_CASE_PORT,
          useValue: ragMock,
        },
        {
          provide: SchedulingConversationContinuityService,
          useValue: continuityMock,
        },
      ],
    }).compile();

    pipelineAdapter = moduleRef.get(RAGTurnPipelineAdapter);
  });

  describe('A. Ordinary conversation regression', () => {
    it('routes turns without schedulingAction to RAG and omits schedulingInteraction', async () => {
      const result = await pipelineAdapter.executeTurn(
        makeCommand({
          userPrompt: '¿Cuáles son las contraindicaciones de la crioterapia?',
          userMessageMetadata: undefined,
        }),
      );

      expect(ragMock.execute).toHaveBeenCalledTimes(1);
      expect(continuityMock.continueOrStartWorkflow).not.toHaveBeenCalled();
      expect(result.outcome).toBe('SUCCESS');
      expect(result.content).toBe('Respuesta clínica RAG.');
      expect(result.metadata['schedulingInteraction']).toBeUndefined();
    });
  });

  describe('B & C. Inbound routing and outbound schedulingInteraction mapping', () => {
    it('routes schedulingAction through SchedulingConversationContinuityService and maps PROPOSAL_CONFIRMATION', async () => {
      const state = createInitialSchedulingAgentState({
        conversationId: 'conv-1',
        lastTurnId: 'turn-1',
        lastUserMessageId: 'msg-u-1',
        lastActorId: 'staff-1',
      });
      const outputState: SchedulingAgentState = {
        ...state,
        phase: 'AWAITING_CONFIRMATION',
        intent: 'CREATE_APPOINTMENT',
        validatedState: {
          ...state.validatedState,
          responseMessage: 'Confirma la cita para Carlos López.',
          bookingOperation: {
            schemaVersion: 1,
            operationId: 'op-book-1',
            proposalHash: 'hash-book-1',
            idempotencyKey: 'idem-book-1',
            operationType: 'BOOK',
            status: 'READY_FOR_CONFIRMATION',
            createdAtIso: '2026-12-18T10:00:00.000Z',
            expiresAtIso: '2026-12-20T14:30:00.000Z',
            confirmedAtIso: null,
            confirmedByActorId: null,
            snapshot: {
              clientId: 'client-1',
              clientDisplayLabel: 'Carlos López',
              therapistId: 'prof-1',
              therapistDisplayLabel: 'Lic. María Pérez',
              roomId: 'room-1',
              serviceType: Object.values(AppointmentTypeEnum)[0]!,
              facilityId: 'fac-1',
              facilityTimeZone: 'America/La_Paz',
              startTimeIso: '2026-12-20T14:00:00.000Z',
              endTimeIso: '2026-12-20T15:00:00.000Z',
              actorId: 'staff-1',
              tenantId: 'tenant-1',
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
            executionResult: null,
          },
        },
      };

      continuityMock.continueOrStartWorkflow.mockResolvedValue({
        disposition: 'CONTINUED_ACTIVE_WORKFLOW',
        recoveryStatus: 'INTERRUPTED_RESUMABLE',
        conversationId: 'conv-1',
        threadId: 'conv-1',
        turnId: 'turn-1',
        userMessageId: 'msg-u-1',
        executionResult: {
          executionId: 'exec_turn-1_1',
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          threadId: 'conv-1',
          status: 'INTERRUPTED',
          lifecycleStatus: 'INTERRUPTED',
          output: outputState,
        },
      });

      const result = await pipelineAdapter.executeTurn(makeCommand());

      expect(ragMock.execute).not.toHaveBeenCalled();
      expect(continuityMock.continueOrStartWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: 'conv-1',
          turnId: 'turn-1',
          trustedAuth: expect.objectContaining({
            tenantId: 'tenant-1',
            actorId: 'staff-1',
          }),
        }),
      );
      expect(result.outcome).toBe('SUCCESS');
      expect(result.metadata['schedulingInteraction']).toEqual(
        expect.objectContaining({
          kind: 'PROPOSAL_CONFIRMATION',
          schemaVersion: 1,
          operationType: 'BOOK',
          operationId: 'op-book-1',
          proposalHash: 'hash-book-1',
          status: 'AWAITING_CONFIRMATION',
        }),
      );

      // Verify AiConversationResponseMapper preserves schedulingInteraction + existing metadata
      const historyResult: MessageHistoryResultDto = {
        messages: [
          {
            id: 'msg-a-1',
            turnId: 'turn-1',
            role: 'ASSISTANT',
            sequenceNumber: 2,
            attemptNumber: 1,
            isCanonical: true,
            status: 'SUCCESS',
            content: result.content,
            sources: [],
            metadata: {
              ...result.metadata,
              isGrounded: false,
            },
            createdAt: '2026-12-18T10:00:01.000Z',
            completedAt: '2026-12-18T10:00:01.000Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      };

      const mapped = AiConversationResponseMapper.toMessageHistoryResponse(historyResult);
      expect(mapped.messages[0]?.metadata?.['schedulingInteraction']).toEqual(
        result.metadata['schedulingInteraction'],
      );
      expect(mapped.messages[0]?.metadata?.['model']).toBe('langgraph-scheduling');
    });

    it('rejects malformed metadata.schedulingAction at AiConversationController.reserveTurn boundary', async () => {
      const reserveUseCaseMock = { execute: jest.fn() };
      const controller = new AiConversationController(
        { execute: jest.fn() } as never,
        reserveUseCaseMock as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
        { execute: jest.fn() } as never,
      );

      const auth: TrustedAiContext = {
        actorId: 'staff-1',
        tenantId: 'tenant-1',
        roles: ['RECEPTIONIST'],
        permissions: ['ai.conversations.create'],
        facilityId: null,
        authorizedFacilityIds: [],
      };

      await expect(
        controller.reserveTurn(auth, 'conv-1', {
          clientTurnId: 'turn-bad',
          userPrompt: 'Confirmar',
          metadata: {
            schedulingAction: {
              actionType: 'CONFIRM_OPERATION',
              // missing operationId and proposalHash
            },
          },
        }),
      ).rejects.toThrow(BadRequestException);

      expect(reserveUseCaseMock.execute).not.toHaveBeenCalled();
    });
  });

  describe('D & E. Security, failure handling, and no RAG fallback', () => {
    it('maps ForbiddenGraphAccessException to typed UNAUTHORIZED failure without calling RAG', async () => {
      continuityMock.continueOrStartWorkflow.mockRejectedValue(
        new ForbiddenGraphAccessException('Cross-actor resume forbidden'),
      );

      const result = await pipelineAdapter.executeTurn(makeCommand());

      expect(ragMock.execute).not.toHaveBeenCalled();
      expect(result.outcome).toBe('FAILED');
      expect(result.errorCode).toBe('UNAUTHORIZED');
    });

    it('maps GraphThreadBusyException to GRAPH_THREAD_BUSY without calling RAG', async () => {
      continuityMock.continueOrStartWorkflow.mockRejectedValue(
        new GraphThreadBusyException('conv-1'),
      );

      const result = await pipelineAdapter.executeTurn(makeCommand());

      expect(ragMock.execute).not.toHaveBeenCalled();
      expect(result.outcome).toBe('FAILED');
      expect(result.errorCode).toBe('GRAPH_THREAD_BUSY');
    });

    it('returns SCHEDULING_UNAVAILABLE when SchedulingTurnRouterService is not wired instead of falling back to RAG', async () => {
      const bareAdapter = new RAGTurnPipelineAdapter(ragMock);
      const result = await bareAdapter.executeTurn(makeCommand());

      expect(ragMock.execute).not.toHaveBeenCalled();
      expect(result.outcome).toBe('FAILED');
      expect(result.errorCode).toBe('SCHEDULING_UNAVAILABLE');
    });
  });
});
