import { randomUUID } from 'crypto';
import {
  GenerationCancelledException,
  ProviderTimeoutException,
  type IGenerateGroundedAnswerUseCase,
  type RAGTurnExecutionCommand,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { OllamaChatToolLLMAdapter } from '../../adapters/llm/ollama-chat-tool-llm.adapter';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import {
  createSchedulingTurnBudget,
  DEFAULT_SCHEDULING_TURN_BUDGET_MS,
  getRemainingSchedulingBudgetMs,
  isSchedulingCallerCancelled,
} from '../contracts/scheduling-turn-budget';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import {
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingClarificationGraph,
} from '../graphs/scheduling-clarification.graph';
import type { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import type {
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
} from '../ports/scheduling-identity-lookup.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingIntentExtractorService } from '../services/scheduling-intent-extractor.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import type { SchedulingAgentState } from '../state/scheduling-agent-state.types';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

describe('DEMO-04.2.2-R5.6.2-R3 — Shared Per-Turn Execution Deadline (30,000 ms)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('creates a single 30,000 ms deadline whose remaining budget decreases over monotonic time', () => {
    jest.useFakeTimers();
    const { budget, dispose } = createSchedulingTurnBudget();
    try {
      expect(budget.totalBudgetMs).toBe(DEFAULT_SCHEDULING_TURN_BUDGET_MS);
      expect(DEFAULT_SCHEDULING_TURN_BUDGET_MS).toBe(30_000);
      const initialRemaining = getRemainingSchedulingBudgetMs(budget);
      expect(initialRemaining).toBeLessThanOrEqual(30_000);
      expect(initialRemaining).toBeGreaterThan(29_000);

      jest.advanceTimersByTime(12_000);
      const after12s = getRemainingSchedulingBudgetMs(budget);
      expect(after12s).toBeLessThanOrEqual(18_000);
      expect(after12s).toBeGreaterThan(17_000);
      expect(budget.deadlineSignal.aborted).toBe(false);

      jest.advanceTimersByTime(18_000);
      expect(getRemainingSchedulingBudgetMs(budget)).toBe(0);
      expect(budget.deadlineSignal.aborted).toBe(true);
      expect(isSchedulingCallerCancelled(budget)).toBe(false);
    } finally {
      dispose();
    }
  });

  it('distinguishes caller cancellation from deadline expiration in budget and OllamaChatToolLlmAdapter', async () => {
    const callerController = new AbortController();
    const { budget, dispose } = createSchedulingTurnBudget(30_000, callerController.signal);
    try {
      callerController.abort(new Error('User clicked stop'));
      expect(budget.deadlineSignal.aborted).toBe(true);
      expect(isSchedulingCallerCancelled(budget)).toBe(true);

      const adapter = new OllamaChatToolLLMAdapter({
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        chatModel: 'qwen3:4b',
        generationTimeoutMs: 20_000,
        requestTimeoutMs: 20_000,
        healthTimeoutMs: 2_000,
        chatTemperature: 0,
        chatMaxTokens: 512,
        chatContextWindow: 4096,
      } as never);

      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        const signal = (init as RequestInit | undefined)?.signal;
        return new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      // 1. Caller cancellation -> GenerationCancelledException
      await expect(
        adapter.generateChatWithTools([{ role: 'user', content: 'Hola' }], undefined, {
          signal: budget.deadlineSignal,
        }),
      ).rejects.toBeInstanceOf(GenerationCancelledException);

      // 2. Deadline expiration -> ProviderTimeoutException
      const deadlineBudget = createSchedulingTurnBudget(5);
      await new Promise((r) => setTimeout(r, 20));
      await expect(
        adapter.generateChatWithTools([{ role: 'user', content: 'Hola' }], undefined, {
          signal: deadlineBudget.budget.deadlineSignal,
          timeoutMs: 5,
        }),
      ).rejects.toBeInstanceOf(ProviderTimeoutException);
      deadlineBudget.dispose();
      fetchSpy.mockRestore();
    } finally {
      dispose();
    }
  });

  it('prevents extractor retries from exceeding the shared remaining budget', async () => {
    jest.useFakeTimers();
    const generateChatWithTools = jest.fn().mockImplementation(async () => {
      jest.advanceTimersByTime(100);
      return {
        content: 'not-valid-json',
        toolCalls: [],
        metadata: {
          modelIdentifier: 'qwen3:4b',
          promptTokens: 1,
          completionTokens: 1,
          finishReason: 'stop',
        },
      };
    });
    const extractor = new SchedulingIntentExtractorService({
      generateChatWithTools,
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: async () => ({ isHealthy: true, model: 'qwen3:4b', latencyMs: 1 }),
    });

    await expect(
      extractor.extract({
        currentMessage: 'Con Therapist Demo',
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: 'EXTRACTION_TIMEOUT' });
    // Attempt 1 took 100ms (> 50ms budget), so attempt 2 MUST NOT run!
    expect(generateChatWithTools).toHaveBeenCalledTimes(1);
  });

  it('reduces graph timeout to remaining budget and preserves NEEDS_CLARIFICATION when classifier exhausts budget', async () => {
    jest.useFakeTimers();
    const tenantId = 'tenant-kinergy-main';
    const userId = 'staff-rec-1';
    const defaultPermissions = [
      ...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []),
      PERMISSIONS.USERS.READ,
    ];

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const operationStore = new InMemorySchedulingBookingOperationStoreAdapter();
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn().mockResolvedValue({
        items: [{ id: 'c-joan', fullName: 'Joan Peterson', status: 'ACTIVE' }],
        total: 1,
      }),
      getClientById: jest.fn().mockResolvedValue(null),
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn().mockResolvedValue({
        items: [{ id: 'p-1', displayName: 'Therapist Demo', role: 'Therapist' }],
        total: 1,
      }),
      getProfessionalById: jest.fn().mockResolvedValue(null),
    };
    const conversationRepo = {
      findById: async (tId: string, cId: string) => ({
        id: { value: cId },
        tenantId: tId,
        userId,
        isArchived: () => false,
      }),
    } as never;

    const executionServiceRef: { current?: LangGraphExecutionService } = {};
    const executionPortProxy = {
      isEnabled: () => executionServiceRef.current!.isEnabled(),
      listRegisteredGraphIds: () => executionServiceRef.current!.listRegisteredGraphIds(),
      execute: (req: Parameters<LangGraphExecutionService['execute']>[0]) =>
        executionServiceRef.current!.execute(req),
      getState: (p: Parameters<LangGraphExecutionService['getState']>[0]) =>
        executionServiceRef.current!.getState(p),
    };
    const trustedContextService = new TrustedExecutionContextService(
      executionPortProxy as unknown as LangGraphExecutionService,
      conversationRepo,
    );
    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientLookup),
      undefined,
      new SearchProfessionalsToolHandler(professionalLookup),
    );

    const observedExtractorTimeouts: Array<number | undefined> = [];
    const extractMock = jest
      .fn()
      // Turn 1: classifier spends 12,000ms and succeeds -> graph skips extract(), remaining budget <= 18,000ms
      .mockImplementationOnce(async (req) => {
        observedExtractorTimeouts.push(req.timeoutMs);
        jest.advanceTimersByTime(12_000);
        const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
        return {
          extraction: {
            ...base,
            intentClassification: {
              intent: 'CREATE_APPOINTMENT',
              isClear: true,
              ambiguityReason: null,
            },
            entities: {
              ...base.entities,
              beneficiary: {
                status: 'PRESENT',
                rawMention: 'Joan Peterson',
                normalizedName: 'Joan Peterson',
                ambiguityNote: null,
              },
              requestedDate: {
                status: 'PRESENT',
                rawMention: '2026-12-29',
                normalizedIsoDate: '2026-12-29',
                ambiguityNote: null,
              },
              requestedTime: {
                status: 'PRESENT',
                rawMention: '10:00',
                normalizedTime24h: '10:00',
                ambiguityNote: null,
              },
            },
            metadata: { ...base.metadata, status: 'COMPLETE' },
          },
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1',
          attempts: 1,
          durationMs: 12_000,
        };
      })
      // Turn 2: classifier hits EXTRACTION_TIMEOUT after 30,000ms -> graph preserves NEEDS_CLARIFICATION without calling extract()
      .mockImplementationOnce(async (req) => {
        observedExtractorTimeouts.push(req.timeoutMs);
        jest.advanceTimersByTime(30_000);
        throw new SchedulingExtractionException(
          'EXTRACTION_TIMEOUT',
          'Scheduling extraction timed out waiting for the LLM provider.',
        );
      });

    const extractor: ISchedulingIntentExtractorPort = { extract: extractMock };
    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      new SchedulingIdentityResolverService(boundary),
      boundary,
    );
    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphExecutionTimeoutMs: 25_000,
      langgraphRecursionLimit: 25,
    } as never;
    const registry = new LangGraphRegistryService(checkpointer, [graph]);
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const tracing = new AiTracingService();
    const metrics = new AiMetricsService();
    executionServiceRef.current = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracing,
      metrics,
    );
    const invokeSpy = jest.spyOn(runtime, 'invoke');
    const continuityService = new SchedulingConversationContinuityService(
      executionServiceRef.current,
      trustedContextService,
      tracing,
      operationStore,
      metrics,
    );
    const turnRouter = new SchedulingTurnRouterService(continuityService);
    const classifier = new SchedulingRoutingClassifierService(extractor);
    const ragOrchestrator: IGenerateGroundedAnswerUseCase = {
      execute: jest.fn().mockResolvedValue({
        answer: 'Respuesta RAG normal sin límite de 30s.',
        grounded: true,
        sources: [],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 10, finishReason: 'stop' },
      }),
    };

    const adapter = new RAGTurnPipelineAdapter(ragOrchestrator, turnRouter, classifier, metrics);
    const convId = `conv-${randomUUID()}`;
    const makeCmd = (turnId: string, userPrompt: string): RAGTurnExecutionCommand => ({
      conversationId: convId,
      turnId,
      attemptId: `att-${turnId}`,
      attemptNumber: 1,
      userMessageId: `msg-${turnId}`,
      tenantId,
      userPrompt,
      canonicalHistory: [],
      actorContext: { userId, roles: ['Receptionist'], permissions: defaultPermissions },
    });

    // Turn 1: Classifier spent 12s, so graph timeoutMs passed to runtime.invoke MUST be <= 18,000ms (< 25,000ms)
    const r1 = await adapter.executeTurn(
      makeCmd('t1', 'Agendar Joan Peterson el 2026-12-29 a las 10:00'),
    );
    expect(r1.outcome).toBe('SUCCESS');
    expect(observedExtractorTimeouts[0]).toBeLessThanOrEqual(30_000);
    const graphInvokeOpts = invokeSpy.mock.calls[0]?.[2];
    expect(graphInvokeOpts?.timeoutMs).toBeLessThanOrEqual(18_000);

    // Turn 2: Classifier consumes full 30s budget and times out -> graph does NOT call extract() again and preserves NEEDS_CLARIFICATION
    const r2 = await adapter.executeTurn(makeCmd('t2', 'Con Therapist Demo'));
    expect(r2.outcome).toBe('SUCCESS');
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect((r2.metadata['schedulingInteraction'] as { kind?: string } | undefined)?.kind).toBe(
      'SCHEDULING_CLARIFICATION',
    );

    const trustedCtx = trustedContextService.buildTrustedContext({
      trustedAuth: {
        actorId: userId,
        tenantId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      conversationId: convId,
      executionId: 'exec-check',
    });
    const snap = await executionServiceRef.current.getState<SchedulingAgentState>({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
    });
    expect(snap?.values.phase).toBe('NEEDS_CLARIFICATION');
    expect(snap?.values.untrustedExtraction.rawClientQuery).toBe('Joan Peterson');

    // Ordinary RAG when LangGraph is disabled is unaffected by scheduling budget
    const ragOnlyRouter = new SchedulingTurnRouterService({
      ...continuityService,
      isWorkflowEnabled: () => false,
      isWorkflowEnabledForContext: () => false,
    } as unknown as SchedulingConversationContinuityService);
    const ragOnlyAdapter = new RAGTurnPipelineAdapter(
      ragOrchestrator,
      ragOnlyRouter,
      classifier,
      metrics,
    );
    const ragRes = await ragOnlyAdapter.executeTurn(makeCmd('t3-rag', '¿Qué servicios ofrecen?'));
    expect(ragRes.outcome).toBe('SUCCESS');
    expect(ragOrchestrator.execute).toHaveBeenCalled();
  });

  it('rejects zero-budget and negative-budget preExtractedOutcome, structured action, and caller-cancelled recovery without executing the graph (R5.6.2-R3-R1)', async () => {
    jest.useFakeTimers();
    const continueOrStartWorkflow = jest.fn().mockResolvedValue({
      disposition: 'CONTINUED_ACTIVE_WORKFLOW',
      recoveryStatus: 'ACTIVE_CONTINUABLE',
      conversationId: 'conv-r3r1',
      threadId: 'conv-r3r1',
      turnId: 't-ok',
      userMessageId: 'm-ok',
      executionResult: {
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'conv-r3r1',
        executionId: 'exec-ok',
        status: 'COMPLETED',
        lifecycleStatus: 'COMPLETED',
        output: {
          phase: 'NEEDS_CLARIFICATION',
          intent: 'CREATE_APPOINTMENT',
          conversationRef: {
            conversationId: 'conv-r3r1',
            lastTurnId: 't-ok',
            lastUserMessageId: 'm-ok',
          },
          untrustedExtraction: {
            rawClientQuery: 'Joan Peterson',
            rawProfessionalQuery: null,
            rawDateText: '2026-12-29',
            rawTimeText: null,
            rawServiceTypeText: null,
            rawReasonText: null,
          },
          validatedState: {
            clientRef: null,
            professionalRef: null,
            appointmentRef: null,
            requestedSlot: null,
            clarification: { field: 'time', prompt: 'Indica la hora.', candidateOptions: [] },
            pendingOperation: null,
            availabilityResult: null,
            availabilityQuerySignature: null,
            bookingOperation: null,
            rescheduleOperation: null,
            cancelOperation: null,
            responseMessage: 'Indica la hora.',
          },
          metadata: {
            stateSchemaVersion: 1,
            workflowId: 'scheduling',
            correlationId: null,
            updatedAtIso: null,
            lastActorId: 'staff-1',
          },
          error: null,
        },
      },
    });
    const router = new SchedulingTurnRouterService({
      continueOrStartWorkflow,
      isWorkflowEnabled: () => true,
      isWorkflowEnabledForContext: () => true,
    } as unknown as SchedulingConversationContinuityService);

    const makeBaseCmd = (metadata?: Record<string, unknown>): RAGTurnExecutionCommand => ({
      conversationId: 'conv-r3r1',
      turnId: 't-r3r1',
      attemptId: 'att-r3r1',
      attemptNumber: 1,
      userMessageId: 'm-r3r1',
      tenantId: 'tenant-kinergy-main',
      userPrompt: 'Confirmar cita',
      userMessageMetadata: metadata,
      canonicalHistory: [],
      actorContext: {
        userId: 'staff-1',
        roles: ['Receptionist'],
        permissions: [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ],
      },
    });

    const preOutcome = {
      extraction: createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 100,
    };

    // 1. Zero-budget preExtractedOutcome MUST NOT run graph
    const { budget: zeroBudget, dispose: d1 } = createSchedulingTurnBudget(30_000);
    jest.advanceTimersByTime(30_000);
    const resZeroOutcome = await router.executeSchedulingTurn(makeBaseCmd(), {
      preExtractedOutcome: preOutcome,
      turnBudget: zeroBudget,
    });
    expect(resZeroOutcome.outcome).toBe('FAILED');
    expect(resZeroOutcome.errorCode).toBe('SCHEDULING_TIMEOUT');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();
    d1();

    // 2. Zero-budget structured action MUST NOT run graph
    const resZeroAction = await router.executeSchedulingTurn(
      makeBaseCmd({
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-1',
          proposalHash: 'hash-1',
        },
      }),
      { turnBudget: zeroBudget },
    );
    expect(resZeroAction.outcome).toBe('FAILED');
    expect(resZeroAction.errorCode).toBe('SCHEDULING_TIMEOUT');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();

    // 3. Negative-budget execution (preExtractedOutcome & structured action) MUST NOT run graph
    const negativeBudget = {
      ...zeroBudget,
      deadlineMonotonicMs: performance.now() - 5_000,
    };
    const resNeg = await router.executeSchedulingTurn(makeBaseCmd(), {
      preExtractedOutcome: preOutcome,
      turnBudget: negativeBudget,
    });
    expect(resNeg.outcome).toBe('FAILED');
    expect(resNeg.errorCode).toBe('SCHEDULING_TIMEOUT');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();

    const resNegAction = await router.executeSchedulingTurn(
      makeBaseCmd({
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-neg',
          proposalHash: 'hash-neg',
        },
      }),
      { turnBudget: negativeBudget },
    );
    expect(resNegAction.outcome).toBe('FAILED');
    expect(resNegAction.errorCode).toBe('SCHEDULING_TIMEOUT');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();

    // 3b. Zero-budget ordinary graph execution (no preExtractedOutcome, no preExtractedFailure, no action) MUST NOT run graph
    const resZeroOrdinary = await router.executeSchedulingTurn(makeBaseCmd(), {
      turnBudget: zeroBudget,
    });
    expect(resZeroOrdinary.outcome).toBe('FAILED');
    expect(resZeroOrdinary.errorCode).toBe('SCHEDULING_TIMEOUT');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();

    // 4. Caller cancellation MUST NOT enter deadline-recovery exception even with preExtractedFailure
    const callerCtrl = new AbortController();
    const { budget: cancelBudget, dispose: d2 } = createSchedulingTurnBudget(
      30_000,
      callerCtrl.signal,
    );
    callerCtrl.abort(new Error('User cancelled'));
    const resCancelled = await router.executeSchedulingTurn(makeBaseCmd(), {
      preExtractedFailure: { code: 'EXTRACTION_TIMEOUT', message: 'Timed out' },
      turnBudget: cancelBudget,
    });
    expect(resCancelled.outcome).toBe('CANCELLED');
    expect(continueOrStartWorkflow).not.toHaveBeenCalled();
    d2();

    // 5. Eligible zero-budget EXTRACTION_TIMEOUT runs bounded deterministic clarification recovery (2,000 ms)
    const resRecovery = await router.executeSchedulingTurn(makeBaseCmd(), {
      preExtractedFailure: { code: 'EXTRACTION_TIMEOUT', message: 'Timed out' },
      turnBudget: zeroBudget,
    });
    expect(resRecovery.outcome).toBe('SUCCESS');
    expect(continueOrStartWorkflow).toHaveBeenCalledTimes(1);
    expect(continueOrStartWorkflow.mock.calls[0]?.[0]?.timeoutMs).toBe(2_000);

    // 6. Sufficient budget allows preExtractedOutcome and structured action normally
    const { budget: freshBudget, dispose: d3 } = createSchedulingTurnBudget(30_000);
    const resOkOutcome = await router.executeSchedulingTurn(makeBaseCmd(), {
      preExtractedOutcome: preOutcome,
      turnBudget: freshBudget,
    });
    expect(resOkOutcome.outcome).toBe('SUCCESS');
    expect(continueOrStartWorkflow).toHaveBeenCalledTimes(2);
    d3();
  });
});
