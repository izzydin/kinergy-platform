import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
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
import { IAiRunTracerPort } from '../ai-run-tracer.port';
import { AiTracingService } from '../ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';
import { NoopRunTracerAdapter } from '../noop-run-tracer.adapter';

interface BenchStats {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly avg: number;
  readonly heapDeltaBytes: number;
}

function summarize(samples: number[], heapDeltaBytes: number): BenchStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  const avg = sorted.reduce((acc, v) => acc + v, 0) / Math.max(1, sorted.length);
  return {
    p50: Number(pct(0.5).toFixed(4)),
    p95: Number(pct(0.95).toFixed(4)),
    p99: Number(pct(0.99).toFixed(4)),
    avg: Number(avg.toFixed(4)),
    heapDeltaBytes,
  };
}

function makeTrustedCtx(execId: string): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-bench-1',
    roles: ['Receptionist'],
    tenantId: 'tenant-bench-1',
    facilityId: 'facility-bench-1',
    permissions: ['appointments.read', 'appointments.create'],
    conversationId: 'conv-bench-1',
    executionId: execId,
    correlationId: `corr-${execId}`,
    requestId: `req-${execId}`,
  };
}

describe('AI-15.7.7 RAG and LangGraph Scheduling Performance Benchmark', () => {
  const ITERATIONS = 100;
  const WARMUP = 20;

  const makeTracer = (mode: 'NOOP' | 'DISABLED' | 'ENABLED_100' | 'ENABLED_10' | 'OUTAGE') => {
    if (mode === 'NOOP') {
      return new NoopRunTracerAdapter();
    }
    if (mode === 'DISABLED') {
      return new LangSmithRunTracerAdapter({ langsmithEnabled: false });
    }
    const fetchImpl: typeof fetch =
      mode === 'OUTAGE'
        ? async () => {
            throw new Error('ECONNREFUSED');
          }
        : async () => new Response('{}', { status: 202 });

    return new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-bench-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-bench',
        langsmithSampleRate: mode === 'ENABLED_10' ? 0.1 : 1.0,
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMaxRetries: 0,
        langsmithTimeoutMs: 200,
        langsmithFlushTimeoutMs: 500,
      },
      { fetchImplementation: fetchImpl },
    );
  };

  it('benchmarks multi-span RAG trace topology overhead across all modes', async () => {
    const runRagWorkload = async (tracer: IAiRunTracerPort): Promise<BenchStats> => {
      const execOnce = async () =>
        tracer.runInSpan(
          {
            name: 'rag.execute',
            runType: 'chain',
            metadata: { subsystem: 'rag', operation: 'rag.execute' },
          },
          async () => {
            await tracer.runInSpan(
              {
                name: 'rag.embedding.generate',
                runType: 'embedding',
                metadata: { subsystem: 'rag', model: 'bge-m3:latest' },
              },
              async () => undefined,
            );
            await tracer.runInSpan(
              {
                name: 'rag.retrieval.hybrid',
                runType: 'retriever',
                metadata: { subsystem: 'rag', search_mode: 'HYBRID' },
              },
              async () => {
                await Promise.all([
                  tracer.runInSpan(
                    {
                      name: 'rag.retrieval.vector',
                      runType: 'retriever',
                      metadata: { subsystem: 'rag' },
                    },
                    async () => undefined,
                  ),
                  tracer.runInSpan(
                    {
                      name: 'rag.retrieval.fulltext',
                      runType: 'retriever',
                      metadata: { subsystem: 'rag' },
                    },
                    async () => undefined,
                  ),
                ]);
              },
            );
            await tracer.runInSpan(
              {
                name: 'rag.llm.generate',
                runType: 'llm',
                metadata: { subsystem: 'rag', model: 'qwen3:4b' },
              },
              async (run) => run.setOutcome('SUCCESS'),
            );
          },
        );

      for (let i = 0; i < WARMUP; i += 1) await execOnce();
      const heapBefore = process.memoryUsage().heapUsed;
      const samples: number[] = [];
      for (let i = 0; i < ITERATIONS; i += 1) {
        const t0 = performance.now();
        await execOnce();
        samples.push(performance.now() - t0);
      }
      await tracer.flush(500);
      const heapAfter = process.memoryUsage().heapUsed;
      await tracer.shutdown();
      return summarize(samples, heapAfter - heapBefore);
    };

    const noopStats = await runRagWorkload(makeTracer('NOOP'));
    const disabledStats = await runRagWorkload(makeTracer('DISABLED'));
    const enabled100Stats = await runRagWorkload(makeTracer('ENABLED_100'));
    const enabled10Stats = await runRagWorkload(makeTracer('ENABLED_10'));
    const outageStats = await runRagWorkload(makeTracer('OUTAGE'));

    console.warn(
      `[AI-15.7.7 RAG Benchmark 100-iter] noop=${JSON.stringify(noopStats)} disabled=${JSON.stringify(disabledStats)} ls100=${JSON.stringify(enabled100Stats)} ls10=${JSON.stringify(enabled10Stats)} outage=${JSON.stringify(outageStats)}`,
    );

    expect(disabledStats.p95 - noopStats.p95).toBeLessThan(2.0);
    expect(enabled100Stats.p95 - noopStats.p95).toBeLessThan(5.0);
    expect(enabled10Stats.p95 - noopStats.p95).toBeLessThan(2.5);
    expect(outageStats.p95 - noopStats.p95).toBeLessThan(5.0);
  }, 20000);

  it('benchmarks LangGraph + SchedulingToolBoundaryService overhead across all modes', async () => {
    const runSchedulingWorkload = async (tracer: IAiRunTracerPort): Promise<BenchStats> => {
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
        langgraphCanaryTenantIds: ['tenant-bench-1'],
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
      const trustedCtxService = new TrustedExecutionContextService(executionService);
      const boundary = new SchedulingToolBoundaryService(
        trustedCtxService,
        new AiTracingService(),
        new AiMetricsService(),
        tracer,
      );

      boundary.registerTool({
        definition: {
          name: 'check_appointment_availability',
          description: 'Bench availability',
          accessMode: 'READ_ONLY',
          requiredPermissions: ['appointments.read'],
          requiresConfirmation: false,
          inputSchema: z.object({}),
          outputSchema: z.object({ slots: z.array(z.unknown()) }),
        },
        execute: async () => ({ slots: [] }),
      });

      const BenchState = Annotation.Root({ count: Annotation<number>() });
      const builder = new StateGraph(BenchState)
        .addNode('check', async (_state, config) => {
          const ctx = (
            config as unknown as { configurable: { trustedContext: TrustedGraphExecutionContext } }
          ).configurable.trustedContext;
          await boundary.invoke({
            toolName: 'check_appointment_availability',
            rawArguments: {},
            trustedContext: ctx,
          });
          return { count: 1 };
        })
        .addEdge(START, 'check')
        .addEdge('check', END);

      registry.register({
        graphId: 'bench.scheduling.graph',
        description: 'Bench scheduling graph',
        buildAndCompile: (cp) =>
          builder.compile({ checkpointer: cp }) as unknown as ReturnType<
            import('../../agent/ports/langgraph-definition.port').ILangGraphDefinition['buildAndCompile']
          >,
      });

      const execOnce = async (idx: number) =>
        executionService.execute({
          graphId: 'bench.scheduling.graph',
          threadId: `bench-thread-${idx}`,
          input: { count: 0 },
          trustedContext: makeTrustedCtx(`bench-exec-${idx}`),
        });

      for (let i = 0; i < WARMUP; i += 1) await execOnce(i);
      const heapBefore = process.memoryUsage().heapUsed;
      const samples: number[] = [];
      for (let i = 0; i < ITERATIONS; i += 1) {
        const t0 = performance.now();
        await execOnce(WARMUP + i);
        samples.push(performance.now() - t0);
      }
      await tracer.flush(500);
      const heapAfter = process.memoryUsage().heapUsed;
      await tracer.shutdown();
      return summarize(samples, heapAfter - heapBefore);
    };

    const noopStats = await runSchedulingWorkload(makeTracer('NOOP'));
    const disabledStats = await runSchedulingWorkload(makeTracer('DISABLED'));
    const enabled100Stats = await runSchedulingWorkload(makeTracer('ENABLED_100'));
    const enabled10Stats = await runSchedulingWorkload(makeTracer('ENABLED_10'));
    const outageStats = await runSchedulingWorkload(makeTracer('OUTAGE'));

    console.warn(
      `[AI-15.7.7 Scheduling Benchmark 100-iter] noop=${JSON.stringify(noopStats)} disabled=${JSON.stringify(disabledStats)} ls100=${JSON.stringify(enabled100Stats)} ls10=${JSON.stringify(enabled10Stats)} outage=${JSON.stringify(outageStats)}`,
    );

    expect(disabledStats.p95 - noopStats.p95).toBeLessThan(2.0);
    expect(enabled100Stats.p95 - noopStats.p95).toBeLessThan(5.0);
    expect(enabled10Stats.p95 - noopStats.p95).toBeLessThan(2.5);
    expect(outageStats.p95 - noopStats.p95).toBeLessThan(5.0);
  }, 30000);
});
