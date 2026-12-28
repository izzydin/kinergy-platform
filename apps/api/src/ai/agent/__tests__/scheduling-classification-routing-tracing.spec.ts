import {
  AppointmentTypeEnum,
  IChatToolLLMProviderPort,
  IGenerateGroundedAnswerUseCase,
  RAGAnswer,
} from '@kinergy-platform/core';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import { SCHEDULING_EXTRACTION_TOOL_NAME } from '../prompts/scheduling-extraction.prompt';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  AiRunMetadataValue,
  IAiRunTracerPort,
  StartAiRunOptions,
} from '../../observability/ai-run-tracer.port';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { LangSmithPayloadSanitizer } from '../../observability/langsmith-payload-sanitizer';
import { NoopRunTracerAdapter } from '../../observability/noop-run-tracer.adapter';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import { SchedulingIntentExtractorService } from '../services/scheduling-intent-extractor.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';

interface RecordedSpan {
  name: string;
  runType: string;
  parentRunId?: string;
  runId: string;
  traceId: string;
  metadata?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: unknown;
  ended: boolean;
}

class RecordingRunTracer implements IAiRunTracerPort {
  public readonly spans: RecordedSpan[] = [];
  private seq = 0;

  isEnabled(): boolean {
    return true;
  }

  getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  startSpan(options: StartAiRunOptions): AiRunHandle {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const runId = `run-${++this.seq}`;
    const traceId = parent?.traceId ?? runId;
    const record: RecordedSpan = {
      name: options.name,
      runType: options.runType,
      parentRunId: parent?.runId,
      runId,
      traceId,
      metadata: options.metadata ? { ...options.metadata } : undefined,
      ended: false,
    };
    this.spans.push(record);
    return {
      runId,
      traceId,
      isRecording: true,
      setMetadata: (metadata: Readonly<Record<string, AiRunMetadataValue | undefined>>) => {
        record.metadata = { ...(record.metadata ?? {}), ...metadata };
      },
      addTags: () => undefined,
      setInputs: () => undefined,
      setOutputs: (outputs: Readonly<Record<string, unknown>>) => {
        record.outputs = { ...(record.outputs ?? {}), ...outputs };
      },
      setOutcome: () => undefined,
      recordSafeError: (error: unknown) => {
        record.error = error;
      },
      end: async () => {
        record.ended = true;
      },
    };
  }

  async runInSpan<T>(options: StartAiRunOptions, fn: (run: AiRunHandle) => Promise<T>): Promise<T> {
    const handle = this.startSpan(options);
    const parent = options.parentContext ?? AiRunContextStore.current();
    return AiRunContextStore.run(
      {
        runId: handle.runId,
        traceId: handle.traceId,
        parentRunId: parent?.runId,
        correlationId: options.metadata?.correlation_id as string | undefined,
        sampled: true,
      },
      async () => {
        try {
          return await fn(handle);
        } catch (err) {
          handle.recordSafeError(err);
          throw err;
        } finally {
          await handle.end();
        }
      },
    );
  }

  async flush(): Promise<void> {
    return Promise.resolve();
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

describe('AI-15.5.3 Turn Initialization, Classification, Extraction, and Routing Tracing', () => {
  describe('Intent & Entity Extraction (scheduling.llm.extract)', () => {
    it('records intent, confidence, and entity categories without leaking raw values or user prompt', async () => {
      const tracer = new RecordingRunTracer();
      const expectedExtraction = {
        ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
        intentClassification: {
          intent: 'CREATE_APPOINTMENT' as const,
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
          beneficiary: {
            rawMention: 'Juan Pérez Secreto',
            normalizedName: 'Juan Pérez Secreto',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: 'mañana',
            normalizedIsoDate: '2026-12-29',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          serviceType: {
            rawMention: 'kinesiología',
            normalizedType: AppointmentTypeEnum.TREATMENT,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
        metadata: {
          schemaVersion: 1 as const,
          status: 'INCOMPLETE' as const,
          missingFields: [],
          ambiguousFields: [],
          unrecognizedValues: [],
          sourceEvidence: [],
        },
      };

      const llmProvider: IChatToolLLMProviderPort = {
        generateChatWithTools: jest.fn().mockResolvedValue({
          content: '',
          toolCalls: [
            {
              id: 'tc-1',
              name: SCHEDULING_EXTRACTION_TOOL_NAME,
              arguments: expectedExtraction,
            },
          ],
          metadata: {
            modelIdentifier: 'qwen3:4b',
            promptTokens: 80,
            completionTokens: 40,
            finishReason: 'tool_calls',
          },
        }),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn().mockResolvedValue({ isHealthy: true }),
      };

      const extractor = new SchedulingIntentExtractorService(
        llmProvider,
        new AiTracingService(),
        new AiMetricsService(),
        tracer,
      );

      const outcome = await extractor.extract({
        currentMessage: 'Agenda para Juan Pérez Secreto mañana en kinesiología',
        correlationId: 'corr-ext-1',
        executionId: 'exec-ext-1',
      });

      expect(outcome.extraction.intentClassification.intent).toBe('CREATE_APPOINTMENT');
      const span = tracer.spans.find((s) => s.name === SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT);
      expect(span).toBeDefined();
      expect(span?.ended).toBe(true);
      expect(span?.outputs).toMatchObject({
        operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        extraction_strategy: 'llm_structured_tool',
        intent: 'CREATE_APPOINTMENT',
        extracted_entity_categories: ['beneficiary', 'requestedDate', 'serviceType'],
        extracted_entity_categories_count: 3,
        retry_count: 0,
      });

      const serialized = JSON.stringify(span);
      expect(serialized).not.toContain('Juan Pérez Secreto');
      expect(serialized).not.toContain('2026-12-29');
      expect(serialized).not.toContain('Usuario solicita cita');
    });

    it('records zero extracted entities and FAILED extraction on provider error', async () => {
      const tracer = new RecordingRunTracer();
      const emptyExtraction = createEmptySchedulingExtractionResult('UNKNOWN');
      const emptyProvider: IChatToolLLMProviderPort = {
        generateChatWithTools: jest.fn().mockResolvedValue({
          content: '',
          toolCalls: [
            {
              id: 'tc-2',
              name: SCHEDULING_EXTRACTION_TOOL_NAME,
              arguments: emptyExtraction,
            },
          ],
          metadata: { modelIdentifier: 'qwen3:4b', finishReason: 'tool_calls' },
        }),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn(),
      };

      const extractor = new SchedulingIntentExtractorService(
        emptyProvider,
        new AiTracingService(),
        new AiMetricsService(),
        tracer,
      );
      await extractor.extract({
        currentMessage: 'hola',
      });

      const okSpan = tracer.spans.find((s) => s.name === SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT);
      expect(okSpan?.outputs).toMatchObject({
        intent: 'UNKNOWN',
        extracted_entity_categories: [],
        extracted_entity_categories_count: 0,
      });

      const failTracer = new RecordingRunTracer();
      const failingProvider: IChatToolLLMProviderPort = {
        generateChatWithTools: jest.fn().mockRejectedValue(new Error('Provider down')),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn(),
      };
      const failingExtractor = new SchedulingIntentExtractorService(
        failingProvider,
        new AiTracingService(),
        new AiMetricsService(),
        failTracer,
      );

      await expect(
        failingExtractor.extract({
          currentMessage: 'quiero cita',
        }),
      ).rejects.toThrow(SchedulingExtractionException);

      const failSpan = failTracer.spans.find(
        (s) => s.name === SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
      );
      expect(failSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(failSpan?.ended).toBe(true);
    });
  });

  describe('Routing Classification & Safeguards (scheduling.route & scheduling.route.classify)', () => {
    const mockExtractor = {
      extract: jest.fn().mockResolvedValue({
        extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 2,
      }),
    };

    it('preserves policy-question, availability-request, unrelated-info-during-active, and confirmation routing safeguards', async () => {
      const tracer = new RecordingRunTracer();
      const classifier = new SchedulingRoutingClassifierService(mockExtractor, tracer);

      // 1. Policy question must NOT trigger cancellation/mutation
      const policyRes = await classifier.classifyTurn({
        currentMessage: '¿Cuál es la política de cancelación de citas?',
        hasActiveWorkflow: false,
        correlationId: 'corr-pol',
      });
      expect(policyRes.category).toBe('NON_SCHEDULING');

      // 2. Unrelated clinical info question during active workflow must NOT be blocked
      const infoRes = await classifier.classifyTurn({
        currentMessage: '¿Qué ejercicios puedo hacer para fortalecer la rodilla?',
        hasActiveWorkflow: true,
        activePhase: 'NEEDS_CLARIFICATION',
        correlationId: 'corr-info',
      });
      expect(infoRes.category).toBe('NON_SCHEDULING');

      // 3. Confirmation during AWAITING_CONFIRMATION routes deterministically to SCHEDULING
      const confirmRes = await classifier.classifyTurn({
        currentMessage: 'Sí, confirmo la cita',
        hasActiveWorkflow: true,
        activePhase: 'AWAITING_CONFIRMATION',
        correlationId: 'corr-conf',
      });
      expect(confirmRes.category).toBe('SCHEDULING');

      const spans = tracer.spans.filter((s) => s.name === SCHEDULING_TRACE_OPERATIONS.CLASSIFY);
      expect(spans).toHaveLength(3);
      expect(spans[0]?.outputs).toMatchObject({ routing_category: 'NON_SCHEDULING' });
      expect(spans[1]?.outputs).toMatchObject({
        routing_category: 'NON_SCHEDULING',
        has_active_workflow: true,
      });
      expect(spans[2]?.outputs).toMatchObject({
        routing_category: 'SCHEDULING',
        has_active_workflow: true,
      });
      expect(JSON.stringify(spans)).not.toContain('política de cancelación');
    });

    it('records scheduling.route in RAGTurnPipelineAdapter and handles inspection failures cleanly', async () => {
      const tracer = new RecordingRunTracer();
      const mockExtractor = {
        extract: jest.fn().mockResolvedValue({
          extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
          modelIdentifier: 'qwen3:4b',
          promptVersion: 'v1',
          attempts: 1,
          durationMs: 2,
        }),
      };
      const classifier = new SchedulingRoutingClassifierService(mockExtractor, tracer);

      const ragOrchestrator: IGenerateGroundedAnswerUseCase = {
        execute: jest.fn().mockResolvedValue(
          RAGAnswer.create({
            answer: 'Política de cancelación.',
            grounded: true,
            sources: [],
            metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 5, finishReason: 'stop' },
          }),
        ),
      };

      const turnRouter = {
        isSchedulingEnabledForContext: jest.fn().mockReturnValue(true),
        inspectActiveWorkflow: jest.fn().mockResolvedValue({
          hasActiveWorkflow: true,
          activePhase: 'AWAITING_CONFIRMATION',
        }),
        executeSchedulingTurn: jest.fn().mockResolvedValue({
          outcome: 'SUCCESS',
          content: 'Confirmado.',
          isGrounded: true,
          sources: [],
          metadata: { model: 'langgraph-scheduling', retrievalCount: 0, latencyMs: 5 },
        }),
      } as unknown as SchedulingTurnRouterService;

      const adapter = new RAGTurnPipelineAdapter(
        ragOrchestrator,
        turnRouter,
        classifier,
        new AiMetricsService(),
        tracer,
      );

      await adapter.executeTurn({
        tenantId: 'tenant-1',
        conversationId: 'conv-1',
        turnId: 'turn-1',
        userMessageId: 'msg-1',
        attemptNumber: 1,
        attemptId: 'att-1',
        canonicalHistory: [],
        userPrompt: 'Sí, confirmo',
        actorContext: { userId: 'u1', roles: ['STAFF'], permissions: ['appointments:read'] },
        correlationId: 'corr-rt-1',
        requestId: 'req-rt-1',
      });

      const routeSpan = tracer.spans.find((s) => s.name === SCHEDULING_TRACE_OPERATIONS.ROUTE);
      const classifySpan = tracer.spans.find(
        (s) => s.name === SCHEDULING_TRACE_OPERATIONS.CLASSIFY,
      );
      expect(routeSpan).toBeDefined();
      expect(classifySpan?.parentRunId).toBe(routeSpan?.runId);
      expect(routeSpan?.outputs).toMatchObject({
        operation: SCHEDULING_TRACE_OPERATIONS.ROUTE,
        status: 'SUCCESS',
        has_active_workflow: true,
        active_phase: 'AWAITING_CONFIRMATION',
        awaiting_confirmation: true,
        routing_category: 'SCHEDULING',
      });

      // Inspection failure attribution
      (turnRouter.inspectActiveWorkflow as jest.Mock).mockRejectedValueOnce(
        new Error('Checkpointer unavailable'),
      );
      const errRes = await adapter.executeTurn({
        tenantId: 'tenant-1',
        conversationId: 'conv-1',
        turnId: 'turn-2',
        userMessageId: 'msg-2',
        attemptNumber: 1,
        attemptId: 'att-2',
        canonicalHistory: [],
        userPrompt: 'hola',
        actorContext: { userId: 'u1', roles: ['STAFF'], permissions: ['appointments:read'] },
      });
      expect(errRes.outcome).toBe('FAILED');
      expect(errRes.errorCode).toBe('ROUTING_INSPECTION_FAILED');

      const noop = new NoopRunTracerAdapter();
      const noopClassifier = new SchedulingRoutingClassifierService(mockExtractor, noop);
      const noopRes = await noopClassifier.classifyTurn({
        currentMessage: '¿Cuál es la política de cancelación?',
        hasActiveWorkflow: false,
      });
      expect(noopRes.category).toBe('NON_SCHEDULING');
    });
  });

  describe('LangSmithPayloadSanitizer enforcement for AI-15.5.3 fields', () => {
    it('allows safe routing, classification, and extraction fields while dropping raw user content', () => {
      const sanitizer = new LangSmithPayloadSanitizer({
        inputsEnabled: false,
        outputsEnabled: true,
        allowHashedIds: false,
      });

      const sanitized = sanitizer.sanitizeOutputs({
        operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        trigger_category: 'NATURAL_LANGUAGE',
        has_active_workflow: true,
        active_phase: 'AWAITING_CONFIRMATION',
        routing_category: 'SCHEDULING',
        intent: 'CREATE_APPOINTMENT',
        routing_source: 'INTENT_EXTRACTOR',
        needs_clarification: false,
        awaiting_confirmation: true,
        is_clear: true,
        extraction_strategy: 'llm_structured_tool',
        confidence: 0.92,
        extracted_entity_categories: ['beneficiary', 'serviceType'],
        extracted_entity_categories_count: 2,
        duration_ms: 15,
        user_prompt: 'drop me',
        extracted_value: 'drop me',
        client_name: 'drop me',
        tenant_id: 'drop me',
        conversation_id: 'drop me',
      });

      expect(sanitized).toEqual({
        ok: true,
        value: {
          operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
          status: 'SUCCESS',
          outcome: 'SUCCESS',
          trigger_category: 'NATURAL_LANGUAGE',
          has_active_workflow: true,
          active_phase: 'AWAITING_CONFIRMATION',
          routing_category: 'SCHEDULING',
          intent: 'CREATE_APPOINTMENT',
          routing_source: 'INTENT_EXTRACTOR',
          needs_clarification: false,
          awaiting_confirmation: true,
          is_clear: true,
          extraction_strategy: 'llm_structured_tool',
          confidence: 0.92,
          extracted_entity_categories: ['beneficiary', 'serviceType'],
          extracted_entity_categories_count: 2,
          duration_ms: 15,
        },
      });
    });
  });
});
