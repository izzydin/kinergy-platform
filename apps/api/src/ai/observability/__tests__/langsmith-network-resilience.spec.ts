import { Annotation, END, MemorySaver, START, StateGraph, interrupt } from '@langchain/langgraph';
import { z } from 'zod';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { LangGraphRuntimeAdapter } from '../../agent/adapters/langgraph-runtime.adapter';
import { ILangGraphCheckpointerProvider } from '../../agent/ports/langgraph-checkpointer.port';
import { TrustedGraphExecutionContext } from '../../agent/ports/langgraph-execution.port';
import { TrustedExecutionContextService } from '../../agent/security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../../agent/services/langgraph-execution.service';
import { LangGraphRegistryService } from '../../agent/services/langgraph-registry.service';
import { SchedulingToolBoundaryService } from '../../agent/services/scheduling-tool-boundary.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

const SENSITIVE_MARKER_CLIENT = 'RES_SECRET_CLIENT_LUCIA_PAREDES';
const SENSITIVE_MARKER_SOAP = 'RES_SECRET_SOAP_MENISCUS_REHAB';

function makeTrustedContext(executionId: string): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-res-1',
    roles: ['Receptionist'],
    tenantId: 'tenant-res-1',
    facilityId: 'facility-res-1',
    permissions: ['appointments.read', 'appointments.create'],
    conversationId: 'conv-res-1',
    executionId,
    correlationId: `corr-${executionId}`,
    requestId: `req-${executionId}`,
  };
}

describe('AI-15.7.2 LangSmith API and Network Failure Resilience', () => {
  it.each([
    { label: 'ECONNREFUSED', mode: 'throw', errorCode: 'ECONNREFUSED' },
    { label: 'ENOTFOUND', mode: 'throw', errorCode: 'ENOTFOUND' },
    { label: 'ETIMEDOUT', mode: 'throw', errorCode: 'ETIMEDOUT' },
    { label: 'HTTP 401', mode: 'status', status: 401 },
    { label: 'HTTP 429', mode: 'status', status: 429 },
    { label: 'HTTP 500', mode: 'status', status: 500 },
    { label: 'HTTP 503', mode: 'status', status: 503 },
    { label: 'Malformed response', mode: 'malformed' },
  ])(
    'isolates %s without blocking business execution or leaking sensitive fixtures',
    async (scenario) => {
      const capturedBodies: string[] = [];
      let fetchCalls = 0;

      const fetchImpl: typeof fetch = async (_input, init) => {
        fetchCalls += 1;
        const body = init?.body
          ? typeof init.body === 'string'
            ? init.body
            : await new Response(init.body).text()
          : '';
        capturedBodies.push(body);

        if (scenario.mode === 'throw') {
          const err = new Error(`Simulated ${scenario.errorCode}`);
          (err as NodeJS.ErrnoException).code = scenario.errorCode;
          throw err;
        }
        if (scenario.mode === 'malformed') {
          return new Response('<<<NOT_JSON>>>', { status: 200 });
        }
        return new Response(JSON.stringify({ detail: 'error' }), { status: scenario.status });
      };

      const tracer = new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-resilience-secret-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithProject: 'kinergy-resilience-test',
          langsmithInputsEnabled: false,
          langsmithOutputsEnabled: false,
          langsmithTimeoutMs: 250,
          langsmithFlushTimeoutMs: 300,
          langsmithMaxRetries: 1,
        },
        { fetchImplementation: fetchImpl },
      );

      const metrics = new AiMetricsService();
      const tracing = new AiTracingService();
      const trustedCtxService = new TrustedExecutionContextService({
        isEnabled: () => true,
        listRegisteredGraphIds: () => [],
        execute: jest.fn(),
        getState: jest.fn(),
      });
      const boundary = new SchedulingToolBoundaryService(
        trustedCtxService,
        tracing,
        metrics,
        tracer,
      );

      let businessExecutions = 0;
      boundary.registerTool({
        definition: {
          name: 'create_appointment',
          description: 'Create appointment',
          accessMode: 'MUTATING',
          requiredPermissions: ['appointments.create'],
          requiresConfirmation: true,
          inputSchema: z.object({ operationId: z.string(), note: z.string().optional() }),
          outputSchema: z.object({ status: z.literal('CREATED'), clientName: z.string() }),
        },
        execute: async () => {
          businessExecutions += 1;
          return { status: 'CREATED', clientName: SENSITIVE_MARKER_CLIENT };
        },
      });

      const started = performance.now();
      const res = await boundary.invoke({
        toolName: 'create_appointment',
        rawArguments: { operationId: 'op-res-1', note: SENSITIVE_MARKER_SOAP },
        trustedContext: makeTrustedContext('exec-res-1'),
        governance: { readOnlyOnly: false },
      });
      const businessMs = performance.now() - started;

      expect(res.ok).toBe(true);
      expect(businessExecutions).toBe(1);
      expect(businessMs).toBeLessThan(100);
      expect(metrics.renderPrometheusMetrics()).toContain('scheduling.tool.create_appointment');

      await tracer.flush(300);
      await tracer.shutdown();

      // Bounded retries: should not loop infinitely
      expect(fetchCalls).toBeLessThanOrEqual(8);
      const allPayloads = capturedBodies.join('\n');
      expect(allPayloads).not.toContain(SENSITIVE_MARKER_CLIENT);
      expect(allPayloads).not.toContain(SENSITIVE_MARKER_SOAP);
      expect(allPayloads).not.toContain('ls-resilience-secret-key');
    },
    10000,
  );

  it('never blocks business path when LangSmith transport hangs (slow response / timeout)', async () => {
    const hungFetch: typeof fetch = async (_input, init) => {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 4000);
        if (t.unref) t.unref();
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve(undefined);
        });
      });
      return new Response('{}', { status: 202 });
    };

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-hung-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-hung-test',
        langsmithTimeoutMs: 150,
        langsmithFlushTimeoutMs: 200,
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: hungFetch },
    );

    const started = performance.now();
    const out = await tracer.runInSpan(
      { name: 'rag.execute', runType: 'chain', metadata: { subsystem: 'rag' } },
      async () => 'rag-answer-ok',
    );
    const elapsed = performance.now() - started;

    expect(out).toBe('rag-answer-ok');
    expect(elapsed).toBeLessThan(50);

    const flushStart = performance.now();
    await tracer.shutdown();
    expect(performance.now() - flushStart).toBeLessThan(1000);
  });

  it('recovers cleanly after outage across LangGraph interrupt & resume without duplicating mutations', async () => {
    let transportDown = true;
    const deliveredAfterRecovery: string[] = [];

    const intermittentFetch: typeof fetch = async (_input, init) => {
      if (transportDown) {
        throw new Error('ECONNREFUSED temporary outage');
      }
      const body = init?.body
        ? typeof init.body === 'string'
          ? init.body
          : await new Response(init.body).text()
        : '';
      deliveredAfterRecovery.push(body);
      return new Response('{}', { status: 202 });
    };

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-recovery-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-recovery-test',
        langsmithTimeoutMs: 200,
        langsmithFlushTimeoutMs: 300,
        langsmithMaxRetries: 1,
      },
      { fetchImplementation: intermittentFetch },
    );

    const memorySaver = new MemorySaver();
    const checkpointer: ILangGraphCheckpointerProvider = {
      getCheckpointer: () => memorySaver,
      getBackendType: () => 'memory',
      checkHealth: async () => ({ isHealthy: true, backend: 'memory' }),
    };
    const aiConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCanaryTenantIds: ['tenant-res-1'],
      langgraphCanaryUserIds: [],
    };
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer);
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      new AiTracingService(),
      new AiMetricsService(),
      tracer,
    );

    let mutations = 0;
    const HitlState = Annotation.Root({ answer: Annotation<string>() });
    const builder = new StateGraph(HitlState)
      .addNode('ask', () => {
        const reply = interrupt({ prompt: SENSITIVE_MARKER_CLIENT });
        return { answer: String(reply) };
      })
      .addNode('commit', () => {
        mutations += 1;
        return {};
      })
      .addEdge(START, 'ask')
      .addEdge('ask', 'commit')
      .addEdge('commit', END);

    registry.register({
      graphId: 'resilience.hitl.graph',
      description: 'Resilience HITL graph',
      buildAndCompile: (cp) =>
        builder.compile({ checkpointer: cp }) as unknown as ReturnType<
          import('../../agent/ports/langgraph-definition.port').ILangGraphDefinition['buildAndCompile']
        >,
    });

    // Turn 1 during outage
    const t1 = await executionService.execute({
      graphId: 'resilience.hitl.graph',
      threadId: 'thread-res-recovery-1',
      input: {},
      trustedContext: makeTrustedContext('exec-rec-1'),
    });
    expect(t1.status).toBe('INTERRUPTED');
    expect(mutations).toBe(0);

    // Transport recovers before Turn 2 resume
    transportDown = false;
    const t2 = await executionService.execute({
      graphId: 'resilience.hitl.graph',
      threadId: 'thread-res-recovery-1',
      resumePayload: 'CONFIRM',
      trustedContext: makeTrustedContext('exec-rec-2'),
    });
    expect(t2.status).toBe('COMPLETED');
    expect(mutations).toBe(1);

    await tracer.flush(500);
    await tracer.shutdown();

    const recoveredPayload = deliveredAfterRecovery.join('\n');
    expect(recoveredPayload).toContain('scheduling.graph.invoke');
    expect(recoveredPayload).not.toContain(SENSITIVE_MARKER_CLIENT);
  }, 10000);
});
