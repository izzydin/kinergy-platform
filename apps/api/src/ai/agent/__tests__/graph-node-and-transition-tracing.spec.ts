import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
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
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import {
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingClarificationGraph,
} from '../graphs/scheduling-clarification.graph';
import { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { createInitialSchedulingAgentState } from '../state/scheduling-agent-state.types';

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

describe('AI-15.5.4 Graph Node Execution and State Transition Instrumentation', () => {
  const buildExecutionService = (
    extractor: ISchedulingIntentExtractorPort,
    tracer?: IAiRunTracerPort,
  ) => {
    const config = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
      langgraphRecursionLimit: 15,
      langgraphExecutionTimeoutMs: 5000,
    };

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(config, checkpointer);
    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      undefined,
      undefined,
      tracer,
    );
    const compiled = graph.buildAndCompile(checkpointer.getCheckpointer());
    const registry = {
      getCompiled: jest.fn().mockReturnValue(compiled),
      listGraphIds: jest.fn().mockReturnValue([SCHEDULING_CLARIFICATION_GRAPH_ID]),
    } as unknown as LangGraphRegistryService;

    return new LangGraphExecutionService(
      config,
      runtime,
      registry,
      new AiTracingService(),
      new AiMetricsService(),
      tracer,
    );
  };

  it('traces executed graph nodes and phase transitions under scheduling.graph.invoke without raw state leakage', async () => {
    const tracer = new RecordingRunTracer();
    const incompleteExtraction = {
      ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
      intentClassification: {
        intent: 'CREATE_APPOINTMENT' as const,
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
        beneficiary: {
          rawMention: 'Carlos Secreto',
          normalizedName: 'Carlos Secreto',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
      },
    };

    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn().mockResolvedValue({
        extraction: incompleteExtraction,
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 2,
      }),
    };

    const execService = buildExecutionService(extractor, tracer);

    const res = await execService.execute({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: 'thread-node-1',
      trustedContext: {
        actorId: 'actor-secret',
        tenantId: 'tenant-secret',
        conversationId: 'conv-secret',
        executionId: 'exec-node-1',
        facilityId: null,
        authorizedFacilityIds: [],
        roles: ['STAFF'],
        permissions: ['appointments:read'],
        correlationId: 'corr-node-1',
        requestId: 'req-node-1',
      },
      input: createInitialSchedulingAgentState({
        conversationId: 'conv-secret',
        lastTurnId: 'turn-1',
        lastUserMessageId: 'msg-1',
        lastActorId: 'actor-secret',
        correlationId: 'corr-node-1',
      }),
      turnInput: {
        currentMessage: 'Quiero cita para Carlos Secreto',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    expect(res.status).toBe('COMPLETED');

    const invokeSpan = tracer.spans.find(
      (s) => s.name === SCHEDULING_TRACE_OPERATIONS.GRAPH_INVOKE,
    );
    const extractSpan = tracer.spans.find(
      (s) => s.name === SCHEDULING_TRACE_OPERATIONS.node('extract'),
    );
    const normalizeSpan = tracer.spans.find(
      (s) => s.name === SCHEDULING_TRACE_OPERATIONS.node('normalize'),
    );
    const clarifySpan = tracer.spans.find(
      (s) => s.name === SCHEDULING_TRACE_OPERATIONS.node('request_clarification'),
    );

    expect(invokeSpan).toBeDefined();
    expect(extractSpan).toBeDefined();
    expect(normalizeSpan).toBeDefined();
    expect(clarifySpan).toBeDefined();

    // Parent-child hierarchy & no duplicate node spans
    expect(extractSpan?.parentRunId).toBe(invokeSpan?.runId);
    expect(normalizeSpan?.parentRunId).toBe(invokeSpan?.runId);
    expect(clarifySpan?.parentRunId).toBe(invokeSpan?.runId);
    expect(
      tracer.spans.filter((s) => s.name === SCHEDULING_TRACE_OPERATIONS.node('extract')),
    ).toHaveLength(1);

    expect(normalizeSpan?.outputs).toMatchObject({
      graph_node: 'normalize',
      next_phase: 'NEEDS_CLARIFICATION',
      transition_category: 'PHASE_CHANGED',
      intent: 'CREATE_APPOINTMENT',
      status: 'SUCCESS',
    });

    expect(clarifySpan?.outputs).toMatchObject({
      graph_node: 'request_clarification',
      previous_phase: 'NEEDS_CLARIFICATION',
      next_phase: 'NEEDS_CLARIFICATION',
      transition_category: 'PHASE_UNCHANGED',
      intent: 'CREATE_APPOINTMENT',
      status: 'SUCCESS',
    });

    const serialized = JSON.stringify(tracer.spans);
    expect(serialized).not.toContain('Carlos Secreto');
    expect(serialized).not.toContain('tenant-secret');
    expect(serialized).not.toContain('actor-secret');
    expect(serialized).not.toContain('conv-secret');
  });

  it('traces handle_failure branch when extraction throws and isolates concurrent executions', async () => {
    const tracer = new RecordingRunTracer();
    const failingExtractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn().mockRejectedValue(new Error('LLM offline')),
    };

    const execService = buildExecutionService(failingExtractor, tracer);

    await Promise.all([
      execService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-fail-A',
        trustedContext: {
          actorId: 'a1',
          tenantId: 't1',
          conversationId: 'cA',
          executionId: 'exec-A',
          facilityId: null,
          authorizedFacilityIds: [],
          roles: ['STAFF'],
          permissions: ['appointments:read'],
          correlationId: 'corr-A',
          requestId: 'req-A',
        },
        input: createInitialSchedulingAgentState({
          conversationId: 'cA',
          lastTurnId: 'tA',
          lastUserMessageId: 'mA',
          lastActorId: 'a1',
          correlationId: 'corr-A',
        }),
        turnInput: { currentMessage: 'hola A', facilityTimeZone: 'America/La_Paz' },
      }),
      execService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-fail-B',
        trustedContext: {
          actorId: 'a2',
          tenantId: 't2',
          conversationId: 'cB',
          executionId: 'exec-B',
          facilityId: null,
          authorizedFacilityIds: [],
          roles: ['STAFF'],
          permissions: ['appointments:read'],
          correlationId: 'corr-B',
          requestId: 'req-B',
        },
        input: createInitialSchedulingAgentState({
          conversationId: 'cB',
          lastTurnId: 'tB',
          lastUserMessageId: 'mB',
          lastActorId: 'a2',
          correlationId: 'corr-B',
        }),
        turnInput: { currentMessage: 'hola B', facilityTimeZone: 'America/La_Paz' },
      }),
    ]);

    const failSpans = tracer.spans.filter(
      (s) => s.name === SCHEDULING_TRACE_OPERATIONS.node('handle_failure'),
    );
    expect(failSpans).toHaveLength(2);
    expect(failSpans[0]?.outputs).toMatchObject({
      graph_node: 'handle_failure',
      next_phase: 'FAILED',
      status: 'FAILED',
    });
    expect(failSpans[0]?.traceId).not.toBe(failSpans[1]?.traceId);

    // Disabled mode
    const noop = new NoopRunTracerAdapter();
    const noopExec = buildExecutionService(failingExtractor, noop);
    const noopRes = await noopExec.execute({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: 'thread-noop',
      trustedContext: {
        actorId: 'a1',
        tenantId: 't1',
        conversationId: 'c1',
        executionId: 'exec-noop',
        facilityId: null,
        authorizedFacilityIds: [],
        roles: ['STAFF'],
        permissions: ['appointments:read'],
      },
      input: createInitialSchedulingAgentState({
        conversationId: 'c1',
        lastTurnId: 't1',
        lastUserMessageId: 'm1',
        lastActorId: 'a1',
      }),
      turnInput: { currentMessage: 'hola', facilityTimeZone: 'America/La_Paz' },
    });
    expect(noopRes.status).toBe('COMPLETED');
  });

  it('enforces LangSmithPayloadSanitizer for AI-15.5.4 state transition fields', () => {
    const sanitizer = new LangSmithPayloadSanitizer({
      inputsEnabled: false,
      outputsEnabled: true,
      allowHashedIds: false,
    });

    const sanitized = sanitizer.sanitizeOutputs({
      operation: SCHEDULING_TRACE_OPERATIONS.node('request_clarification'),
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      graph_id: SCHEDULING_CLARIFICATION_GRAPH_ID,
      graph_node: 'request_clarification',
      previous_phase: 'INITIAL',
      next_phase: 'NEEDS_CLARIFICATION',
      transition_category: 'PHASE_CHANGED',
      intent: 'CREATE_APPOINTMENT',
      duration_ms: 4.1,
      raw_state: { secret: 'drop me' },
      client_name: 'drop me',
      tenant_id: 't1',
    });

    expect(sanitized).toEqual({
      ok: true,
      value: {
        operation: SCHEDULING_TRACE_OPERATIONS.node('request_clarification'),
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        graph_id: SCHEDULING_CLARIFICATION_GRAPH_ID,
        graph_node: 'request_clarification',
        previous_phase: 'INITIAL',
        next_phase: 'NEEDS_CLARIFICATION',
        transition_category: 'PHASE_CHANGED',
        intent: 'CREATE_APPOINTMENT',
        duration_ms: 4.1,
      },
    });
  });
});
