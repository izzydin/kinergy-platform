import '@testing-library/jest-dom';
import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { schedulingQueryKeys } from '../../../scheduling/api/scheduling-query-keys';
import { conversationQueryKeys } from '../api/conversation-query-keys';
import { ChatMessageFeed } from '../components/chat-message-feed';
import { toDomainChatMessage } from '../adapters/conversation-status.adapter';
import { useGenerationLifecycle } from '../hooks/use-generation-lifecycle';
import { conversationApi } from '../api/conversation.api';
import { assistantApi } from '../api/assistant.api';
import type { MessageResponse } from '../types/conversation-contract.types';
import { SCHEDULING_UI_INTERACTION_SCHEMA_VERSION } from '../types/scheduling-interaction.types';

jest.mock('../api/conversation.api', () => {
  const actual = jest.requireActual('../api/conversation.api');
  return {
    conversationApi: {
      ...actual.conversationApi,
      reserveTurn: jest.fn(),
      submitSchedulingActionTurn: jest.fn(),
      getConversation: jest.fn(),
      getMessageHistory: jest.fn(),
    },
  };
});

jest.mock('../api/assistant.api', () => {
  const actual = jest.requireActual('../api/assistant.api');
  return {
    assistantApi: {
      ...actual.assistantApi,
      queryKnowledge: jest.fn(),
    },
  };
});

const mockedConvApi = jest.mocked(conversationApi);
const mockedAssistantApi = jest.mocked(assistantApi);

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, Wrapper };
}

function makeBackendMessage(overrides: Partial<MessageResponse>): MessageResponse {
  return {
    id: 'msg-1',
    turnId: 'turn-1',
    role: 'ASSISTANT',
    sequenceNumber: 2,
    attemptNumber: 1,
    isCanonical: true,
    status: 'SUCCESS',
    content: 'Respuesta del asistente.',
    sources: [],
    createdAt: '2026-12-18T10:00:00.000Z',
    completedAt: '2026-12-18T10:00:01.000Z',
    ...overrides,
  };
}

const E2EHarness: React.FC<{
  readonly conversationId: string;
  readonly messages: readonly MessageResponse[];
}> = ({ conversationId, messages }) => {
  const { isGenerating, submitMessage, reconcileGeneration } = useGenerationLifecycle({
    tenantId: 'tenant-1',
    userId: 'user-staff-1',
    conversationId,
  });

  const domainMessages = messages.map(toDomainChatMessage);

  return (
    <ChatMessageFeed
      conversationId={conversationId}
      messages={domainMessages}
      isGenerating={isGenerating}
      onReconcileMessage={() => void reconcileGeneration()}
      onSchedulingAction={(params) =>
        void submitMessage({
          prompt: params.userPrompt,
          schedulingAction: params.action,
        })
      }
    />
  );
};

describe('AI-13.10.7 — End-to-End Frontend Evaluation and Acceptance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    mockedAssistantApi.queryKnowledge.mockResolvedValue({
      answer: 'Respuesta clínica.',
      grounded: true,
      sources: [],
      metadata: { model: 'qwen3', retrievalCount: 0, latencyMs: 10 },
    });
    mockedConvApi.getConversation.mockResolvedValue({
      id: 'conv-e2e-1',
      title: 'E2E',
      turnCounter: 10,
      messageCounter: 20,
      lastActivityAt: '2026-12-18T10:01:00.000Z',
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:01:00.000Z',
      isArchived: false,
      turns: ['turn-1', 'turn-2', 'turn-3', 'turn-10'].map((id, idx) => ({
        id,
        turnIndex: idx + 1,
        status: 'COMPLETED',
        clientTurnId: `client-${id}`,
        activeAttemptId: null,
        activeAttemptNumber: 1,
        errorCode: null,
        errorMessage: null,
        createdAt: '2026-12-18T10:01:00.000Z',
        completedAt: '2026-12-18T10:01:01.000Z',
      })),
    });
  });

  it('completes a full booking journey from slots -> proposal -> explicit confirmation -> authoritative result', async () => {
    mockedConvApi.submitSchedulingActionTurn.mockResolvedValue({
      conversationId: 'conv-e2e-1',
      turnId: 'turn-2',
      clientTurnId: 'client-turn-2',
      turnIndex: 2,
      userMessageId: 'u-2',
      assistantAttemptId: 'a-2',
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-18T10:01:00.000Z',
    });
    mockedConvApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeBackendMessage({
          id: 'a-2',
          turnId: 'turn-2',
          status: 'SUCCESS',
          content: 'Propuesta lista.',
        }),
      ],
      nextCursor: null,
      hasMore: false,
    });

    const { Wrapper } = createWrapper();
    const { rerender } = render(
      <E2EHarness
        conversationId="conv-e2e-1"
        messages={[
          makeBackendMessage({
            id: 'a-1',
            content: 'Horarios disponibles para Lic. María Pérez:',
            metadata: {
              schedulingInteraction: {
                kind: 'AVAILABILITY_SLOTS',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                therapistLabel: 'Lic. María Pérez',
                dateIso: '2026-12-20',
                facilityTimeZone: 'America/La_Paz',
                notice: 'Horarios sujetos a disponibilidad.',
                slots: [
                  {
                    slotId: 'slot-10',
                    label: '10:00 - 11:00',
                    startTimeIso: '2026-12-20T14:00:00.000Z',
                    endTimeIso: '2026-12-20T15:00:00.000Z',
                    roomId: 'room-1',
                  },
                ],
              },
            },
          }),
        ]}
      />,
      { wrapper: Wrapper },
    );

    // 1. Select slot
    fireEvent.click(screen.getByRole('button', { name: '10:00 - 11:00' }));

    await waitFor(() => {
      expect(mockedConvApi.submitSchedulingActionTurn).toHaveBeenCalledWith(
        'conv-e2e-1',
        expect.objectContaining({
          action: {
            actionType: 'SELECT_SLOT',
            slotId: 'slot-10',
            startTimeIso: '2026-12-20T14:00:00.000Z',
            endTimeIso: '2026-12-20T15:00:00.000Z',
            roomId: 'room-1',
          },
        }),
        expect.any(Object),
      );
    });

    // Security check: no tenantId/facilityId/actorId in submitted schedulingAction
    const sentAction = mockedConvApi.submitSchedulingActionTurn.mock.calls[0]?.[1].action;
    expect(sentAction).not.toHaveProperty('tenantId');
    expect(sentAction).not.toHaveProperty('facilityId');
    expect(sentAction).not.toHaveProperty('actorId');

    // 2. Backend returns PROPOSAL_CONFIRMATION
    rerender(
      <E2EHarness
        conversationId="conv-e2e-1"
        messages={[
          makeBackendMessage({
            id: 'a-2',
            turnId: 'turn-2',
            content: 'Por favor confirma la reserva:',
            metadata: {
              schedulingInteraction: {
                kind: 'PROPOSAL_CONFIRMATION',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                operationType: 'BOOK',
                operationId: 'op-book-e2e',
                proposalHash: 'hash-book-e2e',
                expiresAtIso: '2099-12-20T14:30:00.000Z',
                summary: 'Carlos López · Lic. María Pérez · 2026-12-20 10:00 - 11:00',
                status: 'AWAITING_CONFIRMATION',
              },
            },
          }),
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Confirmar reserva' }));

    await waitFor(() => {
      expect(mockedConvApi.submitSchedulingActionTurn).toHaveBeenLastCalledWith(
        'conv-e2e-1',
        expect.objectContaining({
          action: {
            actionType: 'CONFIRM_OPERATION',
            operationId: 'op-book-e2e',
            proposalHash: 'hash-book-e2e',
          },
        }),
        expect.any(Object),
      );
    });

    // 3. Backend returns authoritative OPERATION_RESULT
    rerender(
      <E2EHarness
        conversationId="conv-e2e-1"
        messages={[
          makeBackendMessage({
            id: 'a-3',
            turnId: 'turn-3',
            content: 'Listo.',
            metadata: {
              schedulingInteraction: {
                kind: 'OPERATION_RESULT',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                operationType: 'BOOK',
                operationId: 'op-book-e2e',
                outcome: 'CREATED',
                appointmentId: 'appt-e2e-1',
                summary: 'Cita agendada para Carlos López.',
              },
            },
          }),
        ]}
      />,
    );

    expect(screen.getByTestId('scheduling-result-card')).toHaveTextContent('Cita agendada');
    expect(screen.getByTestId('scheduling-result-card')).toHaveTextContent(
      'Cita agendada para Carlos López.',
    );
  });

  it('completes rescheduling and cancellation confirmation flows and handles unknown schema versions safely', async () => {
    mockedConvApi.submitSchedulingActionTurn.mockResolvedValue({
      conversationId: 'conv-e2e-2',
      turnId: 'turn-10',
      clientTurnId: 'client-turn-10',
      turnIndex: 10,
      userMessageId: 'u-10',
      assistantAttemptId: 'a-10',
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-18T10:05:00.000Z',
    });
    mockedConvApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeBackendMessage({
          id: 'a-10',
          turnId: 'turn-10',
          status: 'SUCCESS',
          content: 'Procesado.',
        }),
      ],
      nextCursor: null,
      hasMore: false,
    });

    const { Wrapper } = createWrapper();
    const { rerender } = render(
      <E2EHarness
        conversationId="conv-e2e-2"
        messages={[
          makeBackendMessage({
            id: 'a-resched',
            content: 'Propuesta de reprogramación:',
            metadata: {
              schedulingInteraction: {
                kind: 'PROPOSAL_CONFIRMATION',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                operationType: 'RESCHEDULE',
                operationId: 'op-resched-e2e',
                proposalHash: 'hash-resched-e2e',
                expiresAtIso: '2099-12-20T14:30:00.000Z',
                summary: 'Cambio de 10:00 a 15:00.',
                status: 'AWAITING_CONFIRMATION',
              },
            },
          }),
        ]}
      />,
      { wrapper: Wrapper },
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar cambio' }));
    });

    await waitFor(() => {
      expect(mockedConvApi.submitSchedulingActionTurn).toHaveBeenCalledWith(
        'conv-e2e-2',
        expect.objectContaining({
          action: {
            actionType: 'CONFIRM_OPERATION',
            operationId: 'op-resched-e2e',
            proposalHash: 'hash-resched-e2e',
          },
        }),
        expect.any(Object),
      );
    });

    // Cancellation + unknown future schemaVersion fallback
    rerender(
      <E2EHarness
        conversationId="conv-e2e-2"
        messages={[
          makeBackendMessage({
            id: 'a-cancel',
            sequenceNumber: 3,
            content: 'Confirmar cancelación:',
            metadata: {
              schedulingInteraction: {
                kind: 'PROPOSAL_CONFIRMATION',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                operationType: 'CANCEL',
                operationId: 'op-cancel-e2e',
                proposalHash: 'hash-cancel-e2e',
                expiresAtIso: '2099-12-20T14:30:00.000Z',
                summary: 'Cancelar cita de Carlos López.',
                status: 'AWAITING_CONFIRMATION',
              },
            },
          }),
          makeBackendMessage({
            id: 'a-unknown-ver',
            sequenceNumber: 4,
            content: 'Versión futura.',
            metadata: {
              schedulingInteraction: {
                kind: 'PROPOSAL_CONFIRMATION',
                schemaVersion: 99,
              },
            },
          }),
        ]}
      />,
    );

    expect(screen.getByRole('button', { name: 'Confirmar cancelación' })).toBeInTheDocument();
    expect(screen.getByTestId('scheduling-interaction-invalid')).toBeInTheDocument();
  });
});

describe('DEMO-05.2 — Scheduling Query Cache Invalidation on OPERATION_RESULT', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  function setupTurnMocks(interaction: Record<string, unknown>, messageId = 'msg-asst-sched') {
    mockedConvApi.reserveTurn.mockResolvedValue({
      conversationId: 'conv-cache-1',
      turnId: 'turn-cache-1',
      clientTurnId: 'client-turn-1',
      turnIndex: 1,
      userMessageId: 'msg-user-1',
      assistantAttemptId: messageId,
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-26T14:00:00.000Z',
    });

    mockedConvApi.getConversation.mockResolvedValue({
      id: 'conv-cache-1',
      title: 'Agenda',
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: '2026-12-26T14:00:01.000Z',
      createdAt: '2026-12-26T14:00:00.000Z',
      updatedAt: '2026-12-26T14:00:01.000Z',
      isArchived: false,
      activeTurnId: null,
      turns: [
        {
          id: 'turn-cache-1',
          turnIndex: 1,
          status: 'COMPLETED',
          clientTurnId: 'client-turn-1',
          activeAttemptId: messageId,
          activeAttemptNumber: 1,
          createdAt: '2026-12-26T14:00:00.000Z',
          completedAt: '2026-12-26T14:00:01.000Z',
        },
      ],
    });

    mockedConvApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeBackendMessage({
          id: messageId,
          turnId: 'turn-cache-1',
          metadata: { schedulingInteraction: interaction },
        }),
      ],
      nextCursor: null,
      hasMore: false,
    });
  }

  it.each(['CREATED', 'RESCHEDULED', 'CANCELLED'] as const)(
    'invalidates schedulingQueryKeys.all and preserves conversation invalidation for %s outcome',
    async (outcome) => {
      const { queryClient, Wrapper } = createWrapper();
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

      setupTurnMocks(
        {
          kind: 'OPERATION_RESULT',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType:
            outcome === 'CREATED' ? 'BOOK' : outcome === 'RESCHEDULED' ? 'RESCHEDULE' : 'CANCEL',
          operationId: `op-${outcome.toLowerCase()}`,
          outcome,
          appointmentId: 'appt-123',
          summary: `Operación ${outcome} completada.`,
        },
        `msg-${outcome.toLowerCase()}`,
      );

      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId: 'tenant-1',
            userId: 'user-staff-1',
            conversationId: 'conv-cache-1',
          }),
        { wrapper: Wrapper },
      );

      await act(async () => {
        await result.current.submitMessage({ prompt: 'Sí, confirmo la operación.' });
      });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: schedulingQueryKeys.all });
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: conversationQueryKeys.detail('conv-cache-1', {
            tenantId: 'tenant-1',
            userId: 'user-staff-1',
          }),
        }),
      );
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: conversationQueryKeys.lists({
            tenantId: 'tenant-1',
            userId: 'user-staff-1',
          }),
        }),
      );

      // Duplicate reconciliation for the same message ID must not re-invalidate scheduling queries
      const schedCallsBefore = invalidateSpy.mock.calls.filter(
        ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(schedulingQueryKeys.all),
      ).length;
      expect(schedCallsBefore).toBe(1);

      await act(async () => {
        await result.current.reconcileGeneration('conv-cache-1');
      });

      const schedCallsAfter = invalidateSpy.mock.calls.filter(
        ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(schedulingQueryKeys.all),
      ).length;
      expect(schedCallsAfter).toBe(1);
    },
  );

  it.each([
    [
      'AVAILABILITY_SLOTS',
      {
        kind: 'AVAILABILITY_SLOTS',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        therapistLabel: 'Therapist Demo',
        dateIso: '2026-12-28',
        facilityTimeZone: 'America/La_Paz',
        slots: [],
        notice: 'Point-in-time.',
      },
    ],
    [
      'PROPOSAL_CONFIRMATION (AWAITING_CONFIRMATION)',
      {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-await',
        proposalHash: 'hash-await',
        expiresAtIso: '2099-12-28T14:00:00.000Z',
        summary: 'Confirmar cita.',
        status: 'AWAITING_CONFIRMATION',
      },
    ],
    [
      'PROPOSAL_CONFIRMATION (REJECTED)',
      {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-rej',
        proposalHash: 'hash-rej',
        expiresAtIso: '2099-12-28T14:00:00.000Z',
        summary: 'Operación rechazada.',
        status: 'REJECTED',
      },
    ],
    [
      'OPERATION_ERROR',
      {
        kind: 'OPERATION_ERROR',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-err',
        errorCode: 'SLOT_CONFLICT',
        message: 'Conflicto de horario.',
        retryable: true,
        reconcilable: false,
      },
    ],
  ] as const)(
    'does NOT invalidate schedulingQueryKeys.all for non-mutating interaction: %s',
    async (label, interaction) => {
      const { queryClient, Wrapper } = createWrapper();
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

      setupTurnMocks(interaction, `msg-non-mut-${label.replace(/\W+/g, '-')}`);

      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId: 'tenant-1',
            userId: 'user-staff-1',
            conversationId: 'conv-cache-1',
          }),
        { wrapper: Wrapper },
      );

      await act(async () => {
        await result.current.submitMessage({ prompt: 'Consulta de disponibilidad.' });
      });

      const schedCalls = invalidateSpy.mock.calls.filter(
        ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(schedulingQueryKeys.all),
      );
      expect(schedCalls).toHaveLength(0);
    },
  );
});
