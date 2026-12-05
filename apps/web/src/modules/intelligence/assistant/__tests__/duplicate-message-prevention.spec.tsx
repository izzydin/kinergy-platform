import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatWorkspace } from '../components/chat-workspace';
import { conversationApi } from '../api/conversation.api';
import { assistantApi } from '../api/assistant.api';
import { assistantStorageService } from '../services/assistant-storage.service';
import { toDomainChatMessage } from '../adapters/conversation-status.adapter';
import type {
  CreateConversationResponse,
  ReserveTurnResponse,
  MessageResponse,
} from '../types/conversation-contract.types';

jest.mock('../api/conversation.api');
jest.mock('../api/assistant.api');

const mockedConversationApi = jest.mocked(conversationApi);
const mockedAssistantApi = jest.mocked(assistantApi);

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

describe('AI-09 Regression — Duplicate Message & Dual-Execution Prevention', () => {
  const tenantId = 'global';
  const userId = 'anonymous';

  beforeAll(() => {
    HTMLElement.prototype.scrollTo = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    assistantStorageService.clearConversations(tenantId, userId);
    mockedConversationApi.listConversations.mockResolvedValue({
      items: [],
      nextCursor: null,
      hasMore: false,
    });
  });

  it('1. produces exactly one user message and one canonical assistant message (qwen3:4b) without calling queryKnowledge', async () => {
    const convId = 'conv-nodup-1';
    const createResp: CreateConversationResponse = {
      conversationId: convId,
      turnId: 'turn-nodup-1',
      clientTurnId: 'ct-nodup-1',
      turnIndex: 1,
      userMessageId: 'msg-u-nodup-1',
      assistantAttemptId: 'msg-a-nodup-1',
      title: 'Protocolo de crioterapia',
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-05T10:00:00.000Z',
    };

    const persistedMessages: MessageResponse[] = [
      {
        id: 'msg-u-nodup-1',
        turnId: 'turn-nodup-1',
        role: 'USER',
        sequenceNumber: 1,
        attemptNumber: 1,
        isCanonical: false,
        status: 'SUCCESS',
        content: '¿Cuál es el protocolo de crioterapia?',
        sources: null,
        createdAt: '2026-12-05T10:00:00.000Z',
        completedAt: '2026-12-05T10:00:00.000Z',
      },
      {
        id: 'msg-a-nodup-1',
        turnId: 'turn-nodup-1',
        role: 'ASSISTANT',
        sequenceNumber: 2,
        attemptNumber: 1,
        isCanonical: true,
        status: 'SUCCESS',
        content: 'Aplicar frío local durante 15 minutos cada 2 horas en fase aguda.',
        sources: [],
        metadata: {
          model: 'qwen3:4b',
          retrievalCount: 2,
          latencyMs: 320,
          isGrounded: true,
        },
        createdAt: '2026-12-05T10:00:00.000Z',
        completedAt: '2026-12-05T10:00:01.000Z',
      },
    ];

    mockedConversationApi.createConversation.mockResolvedValueOnce(createResp);
    mockedConversationApi.getConversation.mockResolvedValue({
      id: convId,
      title: 'Protocolo de crioterapia',
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: '2026-12-05T10:00:01.000Z',
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:01.000Z',
      isArchived: false,
    });
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: persistedMessages,
      nextCursor: null,
      hasMore: false,
    });

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/intelligence/chat']}>
          <Routes>
            <Route path="/intelligence/chat" element={<ChatWorkspace />} />
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const textarea = screen.getByRole('textbox', {
      name: /Escribe tu consulta para el asistente/i,
    });
    fireEvent.change(textarea, { target: { value: '¿Cuál es el protocolo de crioterapia?' } });
    fireEvent.click(screen.getByRole('button', { name: /Enviar mensaje/i }));

    await waitFor(() => {
      expect(
        screen.getByText('Aplicar frío local durante 15 minutos cada 2 horas en fase aguda.'),
      ).toBeInTheDocument();
    });

    // Exactly 1 user message and 1 assistant message rendered
    expect(screen.getAllByText('¿Cuál es el protocolo de crioterapia?')).toHaveLength(1);
    expect(
      screen.getAllByText('Aplicar frío local durante 15 minutos cada 2 horas en fase aguda.'),
    ).toHaveLength(1);

    // Model badge displays qwen3:4b from canonical metadata, never duplicate 'assistant'
    expect(screen.getAllByText('qwen3:4b')).toHaveLength(1);
    expect(screen.queryByText('assistant')).not.toBeInTheDocument();

    // No duplicate stateless RAG call was made
    expect(mockedConversationApi.createConversation).toHaveBeenCalledTimes(1);
    expect(mockedAssistantApi.queryKnowledge).not.toHaveBeenCalled();

    // No duplicate localStorage entry created for backend-managed conversation
    expect(assistantStorageService.getConversation(tenantId, userId, convId)).toBeNull();
  });

  it('2. deduplicates stale localStorage entries sharing the same (turnId, role) as persisted messages', async () => {
    const convId = 'conv-stale-ls-1';
    assistantStorageService.createConversation(tenantId, userId, 'Stale Local Test', convId);
    assistantStorageService.appendMessage(tenantId, userId, convId, {
      id: 'client-uuid-user-stale',
      turnId: 'turn-1',
      role: 'user',
      content: 'Pregunta clínica',
      createdAt: '2026-12-05T10:00:00.000Z',
      status: 'success',
    });
    assistantStorageService.appendMessage(tenantId, userId, convId, {
      id: 'client-uuid-asst-stale',
      turnId: 'turn-1',
      role: 'assistant',
      content: 'Respuesta duplicada local',
      createdAt: '2026-12-05T10:00:01.000Z',
      status: 'success',
    });

    mockedConversationApi.getConversation.mockResolvedValue({
      id: convId,
      title: 'Stale Local Test',
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: '2026-12-05T10:00:01.000Z',
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:01.000Z',
      isArchived: false,
    });
    mockedConversationApi.getMessageHistory.mockResolvedValue({
      messages: [
        {
          id: 'server-u-1',
          turnId: 'turn-1',
          role: 'USER',
          sequenceNumber: 1,
          attemptNumber: 1,
          isCanonical: false,
          status: 'SUCCESS',
          content: 'Pregunta clínica',
          sources: null,
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:00.000Z',
        },
        {
          id: 'server-a-1',
          turnId: 'turn-1',
          role: 'ASSISTANT',
          sequenceNumber: 2,
          attemptNumber: 1,
          isCanonical: true,
          status: 'SUCCESS',
          content: 'Respuesta canónica del servidor',
          sources: [],
          metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 210, isGrounded: true },
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:01.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[`/intelligence/chat/${convId}`]}>
          <Routes>
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Respuesta canónica del servidor')).toBeInTheDocument();
    });

    expect(screen.getAllByText('Pregunta clínica')).toHaveLength(1);
    expect(screen.queryByText('Respuesta duplicada local')).not.toBeInTheDocument();
  });

  it('3. preserves two legitimate consecutive user messages with identical text on distinct turns', async () => {
    const convId = 'conv-identical-text';
    const reserveResp: ReserveTurnResponse = {
      conversationId: convId,
      turnId: 'turn-2',
      clientTurnId: 'ct-2',
      turnIndex: 2,
      userMessageId: 'server-u-2',
      assistantAttemptId: 'server-a-2',
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-05T10:02:00.000Z',
    };

    let turn2Committed = false;
    mockedConversationApi.getConversation.mockResolvedValue({
      id: convId,
      title: 'Consulta repetida',
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: '2026-12-05T10:00:01.000Z',
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:01.000Z',
      isArchived: false,
    });
    mockedConversationApi.getMessageHistory.mockImplementation(async () => {
      const turn1: MessageResponse[] = [
        {
          id: 'server-u-1',
          turnId: 'turn-1',
          role: 'USER',
          sequenceNumber: 1,
          attemptNumber: 1,
          isCanonical: false,
          status: 'SUCCESS',
          content: 'Protocolo cervical',
          sources: null,
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:00.000Z',
        },
        {
          id: 'server-a-1',
          turnId: 'turn-1',
          role: 'ASSISTANT',
          sequenceNumber: 2,
          attemptNumber: 1,
          isCanonical: true,
          status: 'SUCCESS',
          content: 'Respuesta turno 1.',
          sources: [],
          metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 180, isGrounded: true },
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:01.000Z',
        },
      ];
      if (!turn2Committed) {
        return { messages: turn1, nextCursor: null, hasMore: false };
      }
      return {
        messages: [
          ...turn1,
          {
            id: 'server-u-2',
            turnId: 'turn-2',
            role: 'USER',
            sequenceNumber: 3,
            attemptNumber: 1,
            isCanonical: false,
            status: 'SUCCESS',
            content: 'Protocolo cervical',
            sources: null,
            createdAt: '2026-12-05T10:02:00.000Z',
            completedAt: '2026-12-05T10:02:00.000Z',
          },
          {
            id: 'server-a-2',
            turnId: 'turn-2',
            role: 'ASSISTANT',
            sequenceNumber: 4,
            attemptNumber: 1,
            isCanonical: true,
            status: 'SUCCESS',
            content: 'Respuesta turno 2.',
            sources: [],
            metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 190, isGrounded: true },
            createdAt: '2026-12-05T10:02:00.000Z',
            completedAt: '2026-12-05T10:02:01.000Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      };
    });
    mockedConversationApi.reserveTurn.mockImplementation(async () => {
      turn2Committed = true;
      return reserveResp;
    });

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[`/intelligence/chat/${convId}`]}>
          <Routes>
            <Route path="/intelligence/chat/:conversationId" element={<ChatWorkspace />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Respuesta turno 1.')).toBeInTheDocument();
    });

    const textarea = screen.getByRole('textbox', {
      name: /Escribe tu consulta para el asistente/i,
    });
    fireEvent.change(textarea, { target: { value: 'Protocolo cervical' } });
    fireEvent.click(screen.getByRole('button', { name: /Enviar mensaje/i }));

    await waitFor(() => {
      expect(screen.getByText('Respuesta turno 2.')).toBeInTheDocument();
    });

    // Both legitimate consecutive user prompts with identical text are preserved
    expect(screen.getAllByText('Protocolo cervical')).toHaveLength(2);
    expect(mockedAssistantApi.queryKnowledge).not.toHaveBeenCalled();
  });

  it('4. toDomainChatMessage maps canonical server metadata (qwen3:4b, latencyMs, isGrounded)', () => {
    const mapped = toDomainChatMessage({
      id: 'msg-1',
      turnId: 'turn-1',
      role: 'ASSISTANT',
      sequenceNumber: 2,
      attemptNumber: 1,
      isCanonical: true,
      status: 'SUCCESS',
      content: 'Contenido clínico.',
      sources: [],
      metadata: {
        model: 'qwen3:4b',
        retrievalCount: 3,
        latencyMs: 412,
        isGrounded: false,
        finishReason: 'insufficient_context',
      },
      createdAt: '2026-12-05T10:00:00.000Z',
      completedAt: '2026-12-05T10:00:01.000Z',
    });

    expect(mapped.metadata?.model).toBe('qwen3:4b');
    expect(mapped.metadata?.latencyMs).toBe(412);
    expect(mapped.metadata?.retrievalCount).toBe(3);
    expect(mapped.metadata?.finishReason).toBe('insufficient_context');
    expect(mapped.grounded).toBe(false);
  });
});
