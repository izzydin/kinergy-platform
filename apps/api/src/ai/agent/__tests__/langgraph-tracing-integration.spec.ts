import { END, START, StateGraph } from '@langchain/langgraph';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../../observability/langsmith-run-tracer.adapter';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../graphs/scheduling-clarification.graph';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import { SchedulingAgentAnnotation } from '../state/scheduling-agent.state';

interface CapturedRun {
  id?: string;
  name?: string;
  parent_run_id?: string | null;
  trace_id?: string;
  extra?: { metadata?: Record<string, unknown> };
}

describe('AI-15.5.2 LangGraph Tracing Integration & Execution Correlation', () => {
  const buildSchedulingStack = (tracer: LangSmithRunTracerAdapter) => {
    const config = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
      langgraphRecursionLimit: 10,
      langgraphExecutionTimeoutMs: 5000,
    };

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(config, checkpointer);

    const compiled = new StateGraph(SchedulingAgentAnnotation)
      .addNode('step', async () => {
        await new Promise((r) => setTimeout(r, 10));
        return {
          phase: 'READY' as const,
          userVisibleMessage: 'Respuesta sintética de agendamiento.',
        };
      })
      .addEdge(START, 'step')
      .addEdge('step', END)
      .compile({ checkpointer: checkpointer.getCheckpointer() });

    const registry = {
      getCompiled: jest.fn().mockReturnValue(compiled),
      listGraphIds: jest.fn().mockReturnValue([SCHEDULING_CLARIFICATION_GRAPH_ID]),
    } as unknown as LangGraphRegistryService;

    const metricsService = new AiMetricsService();
    const tracingService = new AiTracingService();

    const executionService = new LangGraphExecutionService(
      config,
      runtime,
      registry,
      tracingService,
      metricsService,
      tracer,
    );

    const trustedContextService = new TrustedExecutionContextService(executionService);
    jest.spyOn(trustedContextService, 'assertConversationOwnership').mockResolvedValue(undefined);
    const continuityService = new SchedulingConversationContinuityService(
      executionService,
      trustedContextService,
      tracingService,
      undefined,
      metricsService,
      tracer,
    );

    const router = new SchedulingTurnRouterService(continuityService, tracer);
    return { router, metricsService };
  };

  const makeFetchCapture = () => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body
        ? typeof init.body === 'string'
          ? init.body
          : await new Response(init.body).text()
        : '';
      requests.push({ url, body });
      return new Response('{}', { status: 202 });
    };
    return { fetchImpl, requests };
  };

  const extractRuns = (requests: Array<{ url: string; body: string }>): CapturedRun[] => {
    const byId = new Map<string, CapturedRun>();
    for (const req of requests) {
      if (!req.body) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(req.body) as Record<string, unknown>;
      } catch {
        continue;
      }
      const items = [
        ...(Array.isArray(parsed.post) ? parsed.post : []),
        ...(Array.isArray(parsed.patch) ? parsed.patch : []),
        ...(parsed.id ? [parsed] : []),
      ] as CapturedRun[];
      for (const item of items) {
        if (!item.id) continue;
        const prev = byId.get(item.id) ?? {};
        byId.set(item.id, { ...prev, ...item, extra: item.extra ?? prev.extra });
      }
    }
    return Array.from(byId.values());
  };

  it('creates scheduling.execute -> scheduling.continuity -> scheduling.graph.invoke hierarchy with zero sensitive leakage', async () => {
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const { router, metricsService } = buildSchedulingStack(tracer);

    const result = await router.executeSchedulingTurn({
      tenantId: 'tenant-sched-secret',
      conversationId: 'conv-sched-secret',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      attemptNumber: 1,
      attemptId: 'att-1',
      canonicalHistory: [],
      userPrompt: 'Quiero agendar con Juan Pérez mañana a las 10',
      actorContext: {
        userId: 'user-sched-secret',
        roles: ['STAFF'],
        permissions: ['appointments:read', 'appointments:create'],
      },
      correlationId: 'corr-sched-1',
      requestId: 'req-sched-1',
    });

    await tracer.flush(2000);
    await tracer.shutdown();

    expect(result.outcome).toBe('SUCCESS');
    const runs = extractRuns(requests);
    const byName = new Map<string, CapturedRun>();
    for (const r of runs) {
      if (r.name) byName.set(r.name, r);
    }

    const root = byName.get(SCHEDULING_TRACE_OPERATIONS.ROOT);
    const continuity = byName.get(SCHEDULING_TRACE_OPERATIONS.CONTINUITY);
    const graphInvoke = byName.get(SCHEDULING_TRACE_OPERATIONS.GRAPH_INVOKE);

    expect(root).toBeDefined();
    expect(continuity).toBeDefined();
    expect(graphInvoke).toBeDefined();
    expect(runs).toHaveLength(3); // No duplicate native/manual spans
    expect(root?.parent_run_id ?? null).toBeNull();
    expect(continuity?.parent_run_id).toBe(root?.id);
    expect(graphInvoke?.parent_run_id).toBe(continuity?.id);
    expect(continuity?.trace_id).toBe(root?.trace_id);
    expect(graphInvoke?.trace_id).toBe(root?.trace_id);

    const allPayloads = requests.map((r) => r.body).join('\n');
    expect(allPayloads).not.toContain('Juan Pérez');
    expect(allPayloads).not.toContain('tenant-sched-secret');
    expect(allPayloads).not.toContain('user-sched-secret');
    expect(allPayloads).not.toContain('conv-sched-secret');
    expect(allPayloads).not.toContain('ls-test-secret-key');

    // AI-11 Prometheus metrics remain functional
    const metrics = metricsService.renderPrometheusMetrics();
    expect(metrics).toContain('ai_scheduling_graph_executions_total');
  });

  it('isolates concurrent scheduling executions without cross-context contamination', async () => {
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const { router } = buildSchedulingStack(tracer);

    const [resA, resB] = await Promise.all([
      router.executeSchedulingTurn({
        tenantId: 'tenant-A',
        conversationId: 'conv-A',
        turnId: 'turn-A',
        userMessageId: 'msg-A',
        attemptNumber: 1,
        attemptId: 'att-1',
        canonicalHistory: [],
        userPrompt: 'consulta A',
        actorContext: { userId: 'user-A', roles: ['STAFF'], permissions: ['appointments:read'] },
        correlationId: 'corr-A',
        requestId: 'req-A',
      }),
      router.executeSchedulingTurn({
        tenantId: 'tenant-B',
        conversationId: 'conv-B',
        turnId: 'turn-B',
        userMessageId: 'msg-B',
        attemptNumber: 1,
        attemptId: 'att-1',
        canonicalHistory: [],
        userPrompt: 'consulta B',
        actorContext: { userId: 'user-B', roles: ['STAFF'], permissions: ['appointments:read'] },
        correlationId: 'corr-B',
        requestId: 'req-B',
      }),
    ]);

    await tracer.flush(2000);
    await tracer.shutdown();

    expect(resA.outcome).toBe('SUCCESS');
    expect(resB.outcome).toBe('SUCCESS');

    const runs = extractRuns(requests);
    const roots = runs.filter((r) => r.name === SCHEDULING_TRACE_OPERATIONS.ROOT);
    expect(roots).toHaveLength(2);
    expect(roots[0]?.trace_id).not.toBe(roots[1]?.trace_id);

    const traceA = roots.find((r) => r.extra?.metadata?.correlation_id === 'corr-A')?.trace_id;
    const traceB = roots.find((r) => r.extra?.metadata?.correlation_id === 'corr-B')?.trace_id;
    expect(traceA).toBeDefined();
    expect(traceB).toBeDefined();
    expect(traceA).not.toBe(traceB);

    const runsA = runs.filter((r) => r.trace_id === traceA);
    const runsB = runs.filter((r) => r.trace_id === traceB);
    expect(runsA).toHaveLength(3);
    expect(runsB).toHaveLength(3);
    for (const r of runsA) {
      expect(r.extra?.metadata?.correlation_id).toBe('corr-A');
    }
    for (const r of runsB) {
      expect(r.extra?.metadata?.correlation_id).toBe('corr-B');
    }
  });

  it('supports disabled mode with zero HTTP calls and fails open on exporter error', async () => {
    const { fetchImpl: disabledFetch, requests: disabledRequests } = makeFetchCapture();
    const disabledTracer = new LangSmithRunTracerAdapter(
      { langsmithEnabled: false },
      { fetchImplementation: disabledFetch },
    );
    const { router: disabledRouter } = buildSchedulingStack(disabledTracer);
    const disabledRes = await disabledRouter.executeSchedulingTurn({
      tenantId: 'tenant-1',
      conversationId: 'conv-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      attemptNumber: 1,
      attemptId: 'att-1',
      canonicalHistory: [],
      userPrompt: 'agendar',
      actorContext: { userId: 'u1', roles: ['STAFF'], permissions: ['appointments:read'] },
    });
    expect(disabledRes.outcome).toBe('SUCCESS');
    expect(disabledRequests).toHaveLength(0);

    const failingFetch: typeof fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const failingTracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: failingFetch },
    );
    const { router: failingRouter } = buildSchedulingStack(failingTracer);
    const failRes = await failingRouter.executeSchedulingTurn({
      tenantId: 'tenant-1',
      conversationId: 'conv-2',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      attemptNumber: 1,
      attemptId: 'att-1',
      canonicalHistory: [],
      userPrompt: 'agendar sin contexto de correlación',
      actorContext: { userId: 'u1', roles: ['STAFF'], permissions: ['appointments:read'] },
    });
    expect(failRes.outcome).toBe('SUCCESS');
    await failingTracer.flush(500);
    await failingTracer.shutdown();
  }, 15000);
});
