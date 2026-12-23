import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import {
  isValidGenerationTransition,
  generationStateReducer,
  INITIAL_GENERATION_STATE,
} from '../types/generation.types';
import { useGenerationLifecycle } from '../hooks/use-generation-lifecycle';
import { assistantApi } from '../api/assistant.api';
import { conversationApi } from '../api/conversation.api';
import { assistantStorageService } from '../services/assistant-storage.service';
import type { RAGAnswerResponseDto } from '../types/assistant.types';

jest.mock('../api/conversation.api', () => ({
  conversationApi: {
    createConversation: jest.fn().mockRejectedValue(new Error('Offline test mode')),
    reserveTurn: jest.fn().mockRejectedValue(new Error('Offline test mode')),
    cancelTurn: jest.fn().mockResolvedValue({}),
    getConversation: jest.fn().mockResolvedValue({
      id: 'conv_offline',
      title: 'Offline',
      turnCounter: 0,
      messageCounter: 0,
      lastActivityAt: '2026-12-22T00:00:00.000Z',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      isArchived: false,
      turns: [],
      activeTurnId: null,
    }),
    getMessageHistory: jest
      .fn()
      .mockResolvedValue({ messages: [], nextCursor: null, hasMore: false }),
  },
}));

function createTestWrapper() {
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

describe('Message Submission & Generation Lifecycle (AI-09.2.04)', () => {
  const tenantId = 'tenant_test';
  const userId = 'usr_test_1';

  beforeEach(() => {
    assistantStorageService.clearConversations(tenantId, userId);
    jest.clearAllMocks();
  });

  describe('1. State Machine Validity & Transition Rules', () => {
    it('accepts valid state transitions', () => {
      expect(isValidGenerationTransition('IDLE', 'PENDING')).toBe(true);
      expect(isValidGenerationTransition('PENDING', 'COMPLETED')).toBe(true);
      expect(isValidGenerationTransition('PENDING', 'FAILED')).toBe(true);
      expect(isValidGenerationTransition('PENDING', 'CANCELLED')).toBe(true);
      expect(isValidGenerationTransition('PENDING', 'INTERRUPTED')).toBe(true);
      expect(isValidGenerationTransition('PENDING', 'STREAMING')).toBe(true);
      expect(isValidGenerationTransition('STREAMING', 'COMPLETED')).toBe(true);
      expect(isValidGenerationTransition('STREAMING', 'INTERRUPTED')).toBe(true);
      expect(isValidGenerationTransition('STREAMING', 'CANCELLED')).toBe(true);
      expect(isValidGenerationTransition('STREAMING', 'FAILED')).toBe(true);
      expect(isValidGenerationTransition('COMPLETED', 'IDLE')).toBe(true);
      expect(isValidGenerationTransition('FAILED', 'IDLE')).toBe(true);
      expect(isValidGenerationTransition('CANCELLED', 'IDLE')).toBe(true);
      expect(isValidGenerationTransition('INTERRUPTED', 'IDLE')).toBe(true);
    });

    it('rejects invalid or premature state transitions', () => {
      expect(isValidGenerationTransition('IDLE', 'COMPLETED')).toBe(false);
      expect(isValidGenerationTransition('IDLE', 'STREAMING')).toBe(false);
      expect(isValidGenerationTransition('COMPLETED', 'STREAMING')).toBe(false);
      expect(isValidGenerationTransition('FAILED', 'STREAMING')).toBe(false);
      expect(isValidGenerationTransition('CANCELLED', 'COMPLETED')).toBe(false);
    });

    it('governs state mutations through pure reducer without silent overwrites', () => {
      let state = INITIAL_GENERATION_STATE;
      expect(state.status).toBe('IDLE');

      // Illegal transition should not mutate state
      state = generationStateReducer(state, { type: 'COMPLETE' });
      expect(state.status).toBe('IDLE');

      // Valid transition to PENDING
      state = generationStateReducer(state, {
        type: 'SUBMIT',
        conversationId: 'c1',
        userMessageId: 'u1',
        assistantMessageId: 'a1',
      });
      expect(state.status).toBe('PENDING');
      expect(state.conversationId).toBe('c1');
      expect(state.userMessageId).toBe('u1');

      // Transition to COMPLETED
      state = generationStateReducer(state, { type: 'COMPLETE' });
      expect(state.status).toBe('COMPLETED');
      expect(state.completedAt).toBeDefined();

      // Reset back to IDLE
      state = generationStateReducer(state, { type: 'RESET' });
      expect(state).toEqual(INITIAL_GENERATION_STATE);
    });
  });

  describe('2. Message Submission Lifecycle & Reconciliation', () => {
    it('executes successful prompt submission and reconciles authoritative server state', async () => {
      const conv = assistantStorageService.createConversation(
        tenantId,
        userId,
        'Test Conversation',
      );
      const mockResponse: RAGAnswerResponseDto = {
        answer: 'Respuesta clínica oficial fundamentada.',
        grounded: true,
        sources: [
          {
            documentId: 'doc_1',
            documentTitle: 'Guía Clínica',
            chunkId: 'chk_1',
            pageNumber: 5,
            relevanceScore: 0.95,
          },
        ],
        metadata: {
          model: 'claude-3-5-sonnet',
          retrievalCount: 1,
          latencyMs: 180,
        },
      };

      jest.spyOn(assistantApi, 'queryKnowledge').mockResolvedValueOnce(mockResponse);

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      expect(result.current.isGenerating).toBe(false);
      expect(result.current.state.status).toBe('IDLE');

      let submitPromise: Promise<void>;
      act(() => {
        submitPromise = result.current.submitMessage({
          prompt: '¿Cuáles son los ejercicios indicados?',
        });
      });

      // While in-flight: pending state
      expect(result.current.isGenerating).toBe(true);
      expect(result.current.isPending).toBe(true);
      expect(result.current.state.status).toBe('PENDING');

      // Wait for completion
      await act(async () => {
        await submitPromise;
      });

      expect(result.current.isGenerating).toBe(false);
      expect(result.current.state.status).toBe('COMPLETED');

      // Verify persisted turns in storage
      const stored = assistantStorageService.getConversation(tenantId, userId, conv.id);
      expect(stored?.messages).toHaveLength(2);

      const userMsg = stored?.messages[0];
      const asstMsg = stored?.messages[1];
      expect(userMsg?.role).toBe('user');
      expect(userMsg?.content).toBe('¿Cuáles son los ejercicios indicados?');
      expect(asstMsg?.role).toBe('assistant');
      expect(asstMsg?.content).toBe('Respuesta clínica oficial fundamentada.');
      expect(asstMsg?.status).toBe('success');
      expect(asstMsg?.grounded).toBe(true);
      expect(asstMsg?.sources).toHaveLength(1);
    });

    it('auto-provisions a new conversation when submitting from an uninitialized session', async () => {
      const onConversationCreated = jest.fn();
      const mockResponse: RAGAnswerResponseDto = {
        answer: 'Sesión iniciada correctamente.',
        grounded: false,
        sources: [],
        metadata: {
          model: 'mistral:latest',
          retrievalCount: 0,
          latencyMs: 120,
        },
      };

      jest.spyOn(assistantApi, 'queryKnowledge').mockResolvedValueOnce(mockResponse);

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: undefined,
            onConversationCreated,
          }),
        { wrapper: Wrapper },
      );

      await act(async () => {
        await result.current.submitMessage({
          prompt: 'Nueva consulta sobre protocolos clínicos',
        });
      });

      expect(onConversationCreated).toHaveBeenCalledTimes(1);
      const newId = onConversationCreated.mock.calls[0][0];
      expect(typeof newId).toBe('string');

      const saved = assistantStorageService.getConversation(tenantId, userId, newId);
      expect(saved).toBeDefined();
      expect(saved?.messages).toHaveLength(2);
    });
  });

  describe('3. Duplicate Submission Prevention (Mutex Lock)', () => {
    it('blocks rapid duplicate submissions while a request is in flight', async () => {
      const conv = assistantStorageService.createConversation(tenantId, userId, 'Mutex Test');

      let resolveQuery: (res: RAGAnswerResponseDto) => void;
      const delayedPromise = new Promise<RAGAnswerResponseDto>((resolve) => {
        resolveQuery = resolve;
      });

      const queryKnowledgeSpy = jest
        .spyOn(assistantApi, 'queryKnowledge')
        .mockReturnValueOnce(delayedPromise);

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      // First submit
      let firstPromise: Promise<void>;
      act(() => {
        firstPromise = result.current.submitMessage({ prompt: 'Primera consulta' });
      });

      // Second immediate submit (must be discarded by mutex)
      let secondPromise: Promise<void>;
      act(() => {
        secondPromise = result.current.submitMessage({ prompt: 'Segunda consulta duplicada' });
      });

      await waitFor(() => {
        expect(queryKnowledgeSpy).toHaveBeenCalledTimes(1);
      });

      // Resolve first query
      await act(async () => {
        resolveQuery!({
          answer: 'Respuesta única.',
          grounded: true,
          sources: [],
          metadata: { model: 'mistral:latest', retrievalCount: 0, latencyMs: 100 },
        });
        await firstPromise;
        await secondPromise;
      });

      const stored = assistantStorageService.getConversation(tenantId, userId, conv.id);
      // Only 2 messages (1 user, 1 assistant)
      expect(stored?.messages).toHaveLength(2);
      expect(stored?.messages[0]?.content).toBe('Primera consulta');
    });
  });

  describe('4. Draft Validation & Error Handling with Draft Preservation', () => {
    it('rejects prompts with length below minimum character limit', async () => {
      const conv = assistantStorageService.createConversation(tenantId, userId, 'Val Test');
      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      await act(async () => {
        await expect(result.current.submitMessage({ prompt: 'ab' })).rejects.toThrow(
          /entre 3 y 1000 caracteres/i,
        );
      });

      expect(result.current.state.status).toBe('IDLE');
    });

    it('preserves user draft by re-throwing backend API failures and reconciles error turn', async () => {
      const conv = assistantStorageService.createConversation(tenantId, userId, 'Error Test');

      jest
        .spyOn(assistantApi, 'queryKnowledge')
        .mockRejectedValueOnce(new Error('Fallo del servicio de inferencia local'));

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      let caughtError: Error | null = null;
      await act(async () => {
        try {
          await result.current.submitMessage({
            prompt: 'Pregunta que fallará en backend',
          });
        } catch (err: unknown) {
          caughtError = err as Error;
        }
      });

      expect(caughtError).not.toBeNull();
      expect((caughtError as unknown as Error).message).toBe(
        'Fallo del servicio de inferencia local',
      );
      expect(result.current.state.status).toBe('FAILED');

      // Verify the failed assistant turn is persisted in storage with status='error'
      const stored = assistantStorageService.getConversation(tenantId, userId, conv.id);
      expect(stored?.messages).toHaveLength(2);
      const asstMsg = stored?.messages[1];
      expect(asstMsg?.status).toBe('error');
      expect(asstMsg?.error).toBe('Fallo del servicio de inferencia local');
    });
  });

  describe('5. Cancellation Support via AbortController', () => {
    it('aborts active generation when cancelGeneration is invoked', async () => {
      const conv = assistantStorageService.createConversation(tenantId, userId, 'Cancel Test');

      jest.spyOn(assistantApi, 'queryKnowledge').mockImplementationOnce((_req, signal) => {
        return new Promise((_, reject) => {
          if (signal?.aborted) {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
          }
          if (signal) {
            signal.addEventListener('abort', () => {
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          }
        });
      });

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      let submitPromise: Promise<void>;
      act(() => {
        submitPromise = result.current.submitMessage({
          prompt: 'Consulta que será cancelada',
        });
      });

      expect(result.current.isPending).toBe(true);

      await waitFor(() => {
        expect(assistantApi.queryKnowledge).toHaveBeenCalled();
      });

      // Trigger user cancel
      act(() => {
        result.current.cancelGeneration();
      });

      expect(result.current.state.status).toBe('CANCELLED');
      expect(result.current.isGenerating).toBe(false);

      await act(async () => {
        try {
          await submitPromise;
        } catch {
          // Expected AbortError
        }
      });

      const stored = assistantStorageService.getConversation(tenantId, userId, conv.id);
      const asstMsg = stored?.messages[1];
      expect(asstMsg?.status).toBe('cancelled');
      expect(asstMsg?.error).toContain('Generación detenida en el cliente');
    });
  });

  describe('6. Stale Response Protection & Context Building', () => {
    it('constructs multi-turn conversation history omitting pending placeholder', async () => {
      const conv = assistantStorageService.createConversation(tenantId, userId, 'Context Test');
      assistantStorageService.appendMessage(tenantId, userId, conv.id, {
        id: 'prev-u',
        role: 'user',
        content: 'Turno previo 1',
        createdAt: '2026-11-21T09:00:00Z',
        status: 'success',
      });
      assistantStorageService.appendMessage(tenantId, userId, conv.id, {
        id: 'prev-a',
        role: 'assistant',
        content: 'Respuesta previa 1',
        createdAt: '2026-11-21T09:00:05Z',
        status: 'success',
      });

      const querySpy = jest.spyOn(assistantApi, 'queryKnowledge').mockResolvedValueOnce({
        answer: 'Respuesta turno 2',
        grounded: true,
        sources: [],
        metadata: { model: 'mistral:latest', retrievalCount: 1, latencyMs: 150 },
      });

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () =>
          useGenerationLifecycle({
            tenantId,
            userId,
            conversationId: conv.id,
          }),
        { wrapper: Wrapper },
      );

      await act(async () => {
        await result.current.submitMessage({ prompt: 'Turno nuevo 2' });
      });

      expect(querySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'Turno nuevo 2',
          conversationHistory: [
            { role: 'user', content: 'Turno previo 1' },
            { role: 'assistant', content: 'Respuesta previa 1' },
            { role: 'user', content: 'Turno nuevo 2' },
          ],
        }),
        expect.any(AbortSignal),
      );
    });
  });

  describe('3. DEMO-04.2.1-R2.2 — Authoritative Turn-Status Polling & Failure Visibility', () => {
    const mockedConvApi = conversationApi as jest.Mocked<typeof conversationApi>;

    const makeConvDetail = (
      turns: Array<{
        id: string;
        turnIndex: number;
        status: 'PENDING' | 'STREAMING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';
      }>,
    ) => ({
      id: 'conv_backend_1',
      title: 'Backend Conv',
      turnCounter: turns.length,
      messageCounter: turns.length * 2,
      lastActivityAt: '2026-12-22T12:00:00.000Z',
      createdAt: '2026-12-22T12:00:00.000Z',
      updatedAt: '2026-12-22T12:00:00.000Z',
      isArchived: false,
      activeTurnId:
        turns.find((t) => t.status === 'PENDING' || t.status === 'STREAMING')?.id ?? null,
      turns: turns.map((t) => ({
        ...t,
        clientTurnId: `client_${t.id}`,
        activeAttemptId: `asst_${t.id}`,
        activeAttemptNumber: 1,
        createdAt: '2026-12-22T12:00:00.000Z',
        completedAt:
          t.status === 'COMPLETED' || t.status === 'FAILED' ? '2026-12-22T12:00:05.000Z' : null,
      })),
    });

    beforeEach(() => {
      jest.useFakeTimers();
      mockedConvApi.createConversation.mockResolvedValue({
        conversationId: 'conv_backend_1',
        turnId: 'turn_1',
        clientTurnId: 'client_turn_1',
        turnIndex: 1,
        userMessageId: 'usr_1',
        assistantAttemptId: 'asst_1',
        title: 'Consulta',
        turnStatus: 'PENDING',
        isIdempotentReplay: false,
        idempotencyOutcome: 'CREATED',
        createdAt: '2026-12-22T12:00:00.000Z',
      });
      mockedConvApi.getMessageHistory.mockResolvedValue({
        messages: [
          {
            id: 'usr_1',
            turnId: 'turn_1',
            role: 'USER',
            sequenceNumber: 1,
            attemptNumber: 1,
            isCanonical: false,
            status: 'SUCCESS',
            content: '¿Qué debo llevar?',
            sources: null,
            createdAt: '2026-12-22T12:00:00.000Z',
            completedAt: '2026-12-22T12:00:00.000Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('continues polling on PENDING and STREAMING, then completes on COMPLETED', async () => {
      mockedConvApi.getConversation
        .mockResolvedValueOnce(makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'PENDING' }]))
        .mockResolvedValueOnce(
          makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'STREAMING' }]),
        )
        .mockResolvedValueOnce(
          makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'COMPLETED' }]),
        );

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(() => useGenerationLifecycle({ tenantId, userId }), {
        wrapper: Wrapper,
      });

      let done = false;
      const promise = result.current.submitMessage({ prompt: '¿Qué debo llevar?' }).then(() => {
        done = true;
      });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(done).toBe(false);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(800);
      });
      expect(result.current.state.status).toBe('STREAMING');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(800);
      });
      await promise;

      expect(done).toBe(true);
      expect(result.current.state.status).toBe('COMPLETED');
      expect(mockedConvApi.getMessageHistory).toHaveBeenCalledTimes(1);
    });

    it('detects terminal FAILED via getConversation immediately even when GET /messages omits non-canonical assistant attempt', async () => {
      mockedConvApi.getConversation
        .mockResolvedValueOnce(
          makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'STREAMING' }]),
        )
        .mockResolvedValueOnce(makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'FAILED' }]));

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(() => useGenerationLifecycle({ tenantId, userId }), {
        wrapper: Wrapper,
      });

      let caughtError: Error | undefined;
      const promise = result.current
        .submitMessage({ prompt: '¿Qué debo llevar?' })
        .catch((err: unknown) => {
          caughtError = err instanceof Error ? err : new Error(String(err));
        });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(900);
      });
      await promise;

      expect(caughtError).toBeDefined();
      expect(caughtError?.message).toContain('No se pudo completar la respuesta');
      expect(caughtError?.message).not.toContain('ROUTING_CLASSIFICATION_FAILED');
      expect(result.current.state.status).toBe('FAILED');
      expect(result.current.isUnknownOutcome).toBe(false);
      // Stops polling immediately after FAILED (2 calls total, not ~46)
      expect(mockedConvApi.getConversation).toHaveBeenCalledTimes(2);
    });

    it('ignores older FAILED turns and continues polling until the target turn resolves', async () => {
      mockedConvApi.reserveTurn.mockResolvedValue({
        conversationId: 'conv_backend_1',
        turnId: 'turn_2',
        clientTurnId: 'client_turn_2',
        turnIndex: 2,
        userMessageId: 'usr_2',
        assistantAttemptId: 'asst_2',
        turnStatus: 'PENDING',
        isIdempotentReplay: false,
        idempotencyOutcome: 'CREATED',
        createdAt: '2026-12-22T12:01:00.000Z',
      });

      mockedConvApi.getConversation
        .mockResolvedValueOnce(
          makeConvDetail([
            { id: 'turn_1', turnIndex: 1, status: 'FAILED' },
            { id: 'turn_2', turnIndex: 2, status: 'PENDING' },
          ]),
        )
        .mockResolvedValueOnce(
          makeConvDetail([
            { id: 'turn_1', turnIndex: 1, status: 'FAILED' },
            { id: 'turn_2', turnIndex: 2, status: 'COMPLETED' },
          ]),
        );

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(
        () => useGenerationLifecycle({ tenantId, userId, conversationId: 'conv_backend_1' }),
        { wrapper: Wrapper },
      );

      const promise = result.current.submitMessage({ prompt: 'Nueva consulta' });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(900);
      });
      await promise;

      expect(result.current.state.status).toBe('COMPLETED');
      expect(mockedConvApi.getConversation).toHaveBeenCalledTimes(2);
    });

    it('handles transient 503/network errors during polling within bounded limits and keeps OUTCOME_UNKNOWN distinct on timeout', async () => {
      mockedConvApi.getConversation
        .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { statusCode: 503 }))
        .mockResolvedValue(makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'PENDING' }]));

      const { Wrapper } = createTestWrapper();
      const { result } = renderHook(() => useGenerationLifecycle({ tenantId, userId }), {
        wrapper: Wrapper,
      });

      let caughtError: Error | undefined;
      const promise = result.current
        .submitMessage({ prompt: '¿Qué debo llevar?' })
        .catch((err: unknown) => {
          caughtError = err instanceof Error ? err : new Error(String(err));
        });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(36_000);
      });
      await promise;

      expect(caughtError?.message).toContain('Client timeout');
      expect(result.current.isUnknownOutcome).toBe(true);
      expect(result.current.state.status).not.toBe('FAILED');
    });

    it('prevents state updates after unmount while polling', async () => {
      mockedConvApi.getConversation.mockResolvedValue(
        makeConvDetail([{ id: 'turn_1', turnIndex: 1, status: 'PENDING' }]),
      );

      const { Wrapper } = createTestWrapper();
      const { result, unmount } = renderHook(() => useGenerationLifecycle({ tenantId, userId }), {
        wrapper: Wrapper,
      });

      const promise = result.current
        .submitMessage({ prompt: '¿Qué debo llevar?' })
        .catch(() => undefined);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      unmount();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      await promise;
      // Cleanly aborted on unmount without throwing unhandled errors
      expect(mockedConvApi.getConversation).toHaveBeenCalledTimes(1);
    });
  });
});
