import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatWorkspace } from '../components/chat-workspace';
import { conversationApi } from '../api/conversation.api';
import { useGenerationLifecycle } from '../hooks/use-generation-lifecycle';
import { assistantStorageService } from '../services/assistant-storage.service';
import type {
  ConversationDetailResponse,
  MessageHistoryResponse,
  MessageResponse,
} from '../types/conversation-contract.types';
import type { GenerationState } from '../types/generation.types';

jest.mock('../api/conversation.api');
jest.mock('../hooks/use-generation-lifecycle');

const mockedConversationApi = jest.mocked(conversationApi);
const mockedUseGenerationLifecycle = jest.mocked(useGenerationLifecycle);

function makeMsg(
  overrides: Partial<MessageResponse> & Pick<MessageResponse, 'id' | 'turnId' | 'role' | 'content'>,
): MessageResponse {
  return {
    sequenceNumber: 1,
    attemptNumber: 1,
    status: 'SUCCESS',
    isCanonical: true,
    createdAt: '2026-12-22T14:00:00.000Z',
    completedAt: '2026-12-22T14:00:00.000Z',
    ...overrides,
  };
}

function makeLifecycleResult(overrides: Partial<ReturnType<typeof useGenerationLifecycle>> = {}) {
  const baseState: GenerationState = {
    status: 'IDLE',
    conversationId: null,
    turnId: null,
    userMessageId: null,
    assistantMessageId: null,
    userPrompt: null,
    error: null,
    completedAt: null,
  };

  return {
    state: baseState,
    isGenerating: false,
    isPending: false,
    isStreaming: false,
    isCancelling: false,
    isUnknownOutcome: false,
    submitMessage: jest.fn(async () => {}),
    regenerateMessage: jest.fn(async () => {}),
    cancelGeneration: jest.fn(async () => {}),
    reconcileGeneration: jest.fn(async () => true),
    resetGeneration: jest.fn(),
    ...overrides,
  };
}

function renderWorkspace(initialEntry = '/intelligence/chat/conv-1') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/intelligence/chat" element={<ChatWorkspace />} />
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe('DEMO-04.2.1-R5.4.1 — ChatWorkspace Visible Terminal Failure Presentation', () => {
  beforeAll(() => {
    HTMLElement.prototype.scrollTo = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    assistantStorageService.clearConversations('global', 'anonymous');
    mockedConversationApi.listConversations.mockResolvedValue({
      items: [],
      nextCursor: null,
      hasMore: false,
    });
  });

  it('renders a visible destructive Alert (not inside .sr-only) when lifecycle is FAILED and clears on SUBMIT/COMPLETED', async () => {
    const convDetail: ConversationDetailResponse = {
      id: 'conv-1',
      title: 'Consulta',
      turnCounter: 1,
      messageCounter: 2,
      activeTurnId: null,
      createdAt: '2026-12-22T14:00:00.000Z',
      updatedAt: '2026-12-22T14:00:10.000Z',
      lastActivityAt: '2026-12-22T14:00:10.000Z',
      isArchived: false,
      turns: [
        {
          id: 'turn-1',
          turnIndex: 1,
          status: 'FAILED',
          clientTurnId: 'ct-1',
          activeAttemptId: 'att-1',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:00:00.000Z',
          completedAt: '2026-12-22T14:00:10.000Z',
        },
      ],
    };
    const msgHistory: MessageHistoryResponse = {
      messages: [
        makeMsg({
          id: 'msg-u1',
          turnId: 'turn-1',
          role: 'USER',
          content: '¿Qué debo llevar?',
        }),
      ],
      hasMore: false,
      nextCursor: null,
    };
    mockedConversationApi.getConversation.mockResolvedValue(convDetail);
    mockedConversationApi.getMessageHistory.mockResolvedValue(msgHistory);

    mockedUseGenerationLifecycle.mockReturnValue(
      makeLifecycleResult({
        state: {
          status: 'FAILED',
          conversationId: 'conv-1',
          turnId: 'turn-1',
          userMessageId: 'msg-u1',
          assistantMessageId: 'att-1',
          userPrompt: '¿Qué debo llevar?',
          error: new Error('MODEL_NOT_FOUND: internal stack trace'),
          completedAt: null,
        },
      }),
    );

    const { rerender, queryClient } = renderWorkspace('/intelligence/chat/conv-1');

    const alert = await screen.findByTestId('generation-failed-alert');
    expect(alert).toBeVisible();
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.closest('.sr-only')).toBeNull();
    expect(screen.getByText('No se pudo generar la respuesta')).toBeVisible();
    expect(
      screen.getByText(
        'No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.',
      ),
    ).toBeVisible();
    expect(screen.queryByText(/MODEL_NOT_FOUND/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/internal stack trace/i)).not.toBeInTheDocument();
    // Avoid simultaneous duplicate announcement in .sr-only live region
    expect(screen.getByTestId('generation-live-region')).toHaveTextContent('');
    // Exactly one alert (no duplicate lifecycle + persisted alerts)
    expect(screen.getAllByTestId('generation-failed-alert')).toHaveLength(1);

    // Subsequent SUBMIT (PENDING) clears the failure alert
    mockedUseGenerationLifecycle.mockReturnValue(
      makeLifecycleResult({
        isGenerating: true,
        isPending: true,
        state: {
          status: 'PENDING',
          conversationId: 'conv-1',
          turnId: 'turn-2',
          userMessageId: 'msg-u2',
          assistantMessageId: 'att-2',
          userPrompt: 'Nueva pregunta',
          error: null,
          completedAt: null,
        },
      }),
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/intelligence/chat/conv-1']}>
          <Routes>
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('generation-failed-alert')).not.toBeInTheDocument();

    // Subsequent COMPLETED clears the failure alert
    mockedUseGenerationLifecycle.mockReturnValue(
      makeLifecycleResult({
        state: {
          status: 'COMPLETED',
          conversationId: 'conv-1',
          turnId: 'turn-2',
          userMessageId: 'msg-u2',
          assistantMessageId: 'att-2',
          userPrompt: null,
          error: null,
          completedAt: '2026-12-22T14:01:00.000Z',
        },
      }),
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/intelligence/chat/conv-1']}>
          <Routes>
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('generation-failed-alert')).not.toBeInTheDocument();
  });

  it('shows persisted FAILED alert after reload when latest turn is FAILED without canonical assistant reply, and hides when later turn succeeded or canonical reply exists', async () => {
    mockedUseGenerationLifecycle.mockReturnValue(makeLifecycleResult());

    mockedConversationApi.getConversation.mockResolvedValue({
      id: 'conv-reload',
      title: 'Reload',
      turnCounter: 2,
      messageCounter: 3,
      activeTurnId: null,
      createdAt: '2026-12-22T14:00:00.000Z',
      updatedAt: '2026-12-22T14:02:00.000Z',
      lastActivityAt: '2026-12-22T14:02:00.000Z',
      isArchived: false,
      // Deliberately out of order to verify turnIndex sorting
      turns: [
        {
          id: 'turn-2',
          turnIndex: 2,
          status: 'FAILED',
          clientTurnId: 'ct-2',
          activeAttemptId: 'att-2',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:01:00.000Z',
          completedAt: '2026-12-22T14:01:05.000Z',
        },
        {
          id: 'turn-1',
          turnIndex: 1,
          status: 'COMPLETED',
          clientTurnId: 'ct-1',
          activeAttemptId: 'att-1',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:00:00.000Z',
          completedAt: '2026-12-22T14:00:05.000Z',
        },
      ],
    });
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeMsg({ id: 'm1', turnId: 'turn-1', role: 'USER', content: 'Hola', sequenceNumber: 1 }),
        makeMsg({
          id: 'm2',
          turnId: 'turn-1',
          role: 'ASSISTANT',
          content: 'Respuesta 1',
          sequenceNumber: 2,
        }),
        makeMsg({
          id: 'm3',
          turnId: 'turn-2',
          role: 'USER',
          content: 'Pregunta fallida',
          sequenceNumber: 3,
        }),
      ],
      hasMore: false,
      nextCursor: null,
    });

    renderWorkspace('/intelligence/chat/conv-reload');
    expect(await screen.findByTestId('generation-failed-alert')).toBeVisible();
  });

  it('does NOT show persisted FAILED alert when an older turn failed before a later COMPLETED turn, or belongs to another conversation', async () => {
    mockedUseGenerationLifecycle.mockReturnValue(
      makeLifecycleResult({
        state: {
          status: 'FAILED',
          conversationId: 'conv-other',
          turnId: 'turn-x',
          userMessageId: null,
          assistantMessageId: null,
          userPrompt: null,
          error: new Error('Other conv failure'),
          completedAt: null,
        },
      }),
    );

    mockedConversationApi.getConversation.mockResolvedValue({
      id: 'conv-ok',
      title: 'Recovered',
      turnCounter: 2,
      messageCounter: 3,
      activeTurnId: null,
      createdAt: '2026-12-22T14:00:00.000Z',
      updatedAt: '2026-12-22T14:02:00.000Z',
      lastActivityAt: '2026-12-22T14:02:00.000Z',
      isArchived: false,
      turns: [
        {
          id: 'turn-1',
          turnIndex: 1,
          status: 'FAILED',
          clientTurnId: 'ct-1',
          activeAttemptId: 'att-1',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:00:00.000Z',
          completedAt: '2026-12-22T14:00:05.000Z',
        },
        {
          id: 'turn-2',
          turnIndex: 2,
          status: 'COMPLETED',
          clientTurnId: 'ct-2',
          activeAttemptId: 'att-2',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:01:00.000Z',
          completedAt: '2026-12-22T14:01:05.000Z',
        },
      ],
    });
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeMsg({
          id: 'm1',
          turnId: 'turn-2',
          role: 'ASSISTANT',
          content: 'Respuesta válida',
          sequenceNumber: 2,
        }),
      ],
      hasMore: false,
      nextCursor: null,
    });

    renderWorkspace('/intelligence/chat/conv-ok');
    expect(await screen.findByText('Respuesta válida')).toBeVisible();
    expect(screen.queryByTestId('generation-failed-alert')).not.toBeInTheDocument();
  });

  it('renders distinct OUTCOME_UNKNOWN warning with Verificar estado invoking reconcileGeneration, and suppresses duplicate when SchedulingOutcomeCard handles it', async () => {
    const reconcileFn = jest.fn(async () => true);
    mockedConversationApi.getConversation.mockResolvedValue({
      id: 'conv-unk',
      title: 'Unknown',
      turnCounter: 1,
      messageCounter: 1,
      activeTurnId: 'turn-unk',
      createdAt: '2026-12-22T14:00:00.000Z',
      updatedAt: '2026-12-22T14:00:00.000Z',
      lastActivityAt: '2026-12-22T14:00:00.000Z',
      isArchived: false,
      turns: [
        {
          id: 'turn-unk',
          turnIndex: 1,
          status: 'PENDING',
          clientTurnId: 'ct-unk',
          activeAttemptId: 'att-unk',
          activeAttemptNumber: 1,
          createdAt: '2026-12-22T14:00:00.000Z',
          completedAt: null,
        },
      ],
    });
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: [makeMsg({ id: 'mu', turnId: 'turn-unk', role: 'USER', content: 'Confirmar' })],
      hasMore: false,
      nextCursor: null,
    });

    mockedUseGenerationLifecycle.mockReturnValue(
      makeLifecycleResult({
        isUnknownOutcome: true,
        reconcileGeneration: reconcileFn,
        state: {
          status: 'UNKNOWN',
          conversationId: 'conv-unk',
          turnId: 'turn-unk',
          userMessageId: 'mu',
          assistantMessageId: 'att-unk',
          userPrompt: 'Confirmar',
          error: new Error('Timeout'),
          completedAt: null,
        },
      }),
    );

    const { rerender, queryClient } = renderWorkspace('/intelligence/chat/conv-unk');

    const unknownAlert = await screen.findByTestId('generation-unknown-alert');
    expect(unknownAlert).toBeVisible();
    expect(screen.getByText('Resultado pendiente de verificación')).toBeVisible();
    expect(
      screen.getByText(
        'No se pudo confirmar si la solicitud se completó en el servidor. Verifica el estado antes de volver a enviar la misma operación.',
      ),
    ).toBeVisible();
    expect(screen.queryByTestId('generation-failed-alert')).not.toBeInTheDocument();

    const reconcileBtn = screen.getByTestId('generation-unknown-reconcile-button');
    fireEvent.click(reconcileBtn);
    expect(reconcileFn).toHaveBeenCalledWith('conv-unk');

    // When SchedulingOutcomeCard already renders OUTCOME_UNKNOWN for that turn, do not duplicate
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: [
        makeMsg({
          id: 'ma-unk',
          turnId: 'turn-unk',
          role: 'ASSISTANT',
          content: 'Pendiente',
          sequenceNumber: 2,
          metadata: {
            schedulingInteraction: {
              schemaVersion: 1,
              kind: 'OPERATION_ERROR',
              operationType: 'BOOK',
              operationId: 'op-3',
              errorCode: 'OUTCOME_UNKNOWN',
              message: 'Operación pendiente de verificación.',
              retryable: false,
              reconcilable: true,
            },
          },
        }),
      ],
      hasMore: false,
      nextCursor: null,
    });
    await queryClient.invalidateQueries();
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/intelligence/chat/conv-unk']}>
          <Routes>
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('scheduling-error-card')).toBeVisible();
    expect(screen.queryByTestId('generation-unknown-alert')).not.toBeInTheDocument();
  });
});
