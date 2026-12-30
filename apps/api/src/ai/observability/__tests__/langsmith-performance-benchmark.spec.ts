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

type BenchmarkMode = 'NOOP' | 'DISABLED' | 'ENABLED_100' | 'ENABLED_10' | 'OUTAGE';

const BENCHMARK_MODES: readonly BenchmarkMode[] = [
  'NOOP',
  'DISABLED',
  'ENABLED_100',
  'ENABLED_10',
  'OUTAGE',
];

interface BenchStats {
  readonly iterations: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly avg: number;
  readonly heapDeltaBytes: number;
}

interface PairedRoundRecord {
  readonly round: number;
  readonly executionOrder: readonly BenchmarkMode[];
  readonly statsByMode: Readonly<Record<BenchmarkMode, BenchStats>>;
  readonly deltasMs: {
    readonly disabledVsNoopP95: number;
    readonly enabled100VsNoopP95: number;
    readonly enabled10VsNoopP95: number;
    readonly outageVsNoopP95: number;
  };
}

interface PairedBenchmarkSummary {
  readonly rounds: readonly PairedRoundRecord[];
  readonly medianP95DeltasMs: {
    readonly disabledVsNoop: number;
    readonly enabled100VsNoop: number;
    readonly enabled10VsNoop: number;
    readonly outageVsNoop: number;
  };
}

function summarize(
  samples: readonly number[],
  heapDeltaBytes: number,
  expectedIterations?: number,
): BenchStats {
  if (samples.length === 0) {
    throw new Error('Benchmark summarize() requires at least 1 sample.');
  }
  if (expectedIterations !== undefined && samples.length !== expectedIterations) {
    throw new Error(
      `Expected ${expectedIterations} benchmark samples, received ${samples.length}.`,
    );
  }
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < 0) {
      throw new Error(`Invalid benchmark sample encountered: ${sample}`);
    }
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  const avg = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    iterations: sorted.length,
    p50: Number(pct(0.5).toFixed(4)),
    p95: Number(pct(0.95).toFixed(4)),
    p99: Number(pct(0.99).toFixed(4)),
    avg: Number(avg.toFixed(4)),
    heapDeltaBytes,
  };
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) {
    throw new Error('computeMedian() requires at least 1 value.');
  }
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric value in computeMedian(): ${value}`);
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number(sorted[mid]!.toFixed(4));
  }
  return Number((((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2).toFixed(4));
}

function rotateModesForRound(roundIndex: number): readonly BenchmarkMode[] {
  if (!Number.isInteger(roundIndex) || roundIndex < 0) {
    throw new Error(`Invalid roundIndex: ${roundIndex}`);
  }
  const offset = roundIndex % BENCHMARK_MODES.length;
  return [...BENCHMARK_MODES.slice(offset), ...BENCHMARK_MODES.slice(0, offset)];
}

function aggregatePairedRounds(
  rounds: readonly {
    readonly round: number;
    readonly executionOrder: readonly BenchmarkMode[];
    readonly statsByMode: Readonly<Record<BenchmarkMode, BenchStats>>;
  }[],
): PairedBenchmarkSummary {
  if (rounds.length === 0) {
    throw new Error('aggregatePairedRounds() requires at least 1 round.');
  }

  const records: PairedRoundRecord[] = rounds.map((entry) => {
    for (const mode of BENCHMARK_MODES) {
      if (!entry.statsByMode[mode]) {
        throw new Error(`Missing benchmark stats for mode ${mode} in round ${entry.round}.`);
      }
    }
    const noopP95 = entry.statsByMode.NOOP.p95;
    return {
      round: entry.round,
      executionOrder: entry.executionOrder,
      statsByMode: entry.statsByMode,
      deltasMs: {
        disabledVsNoopP95: Number((entry.statsByMode.DISABLED.p95 - noopP95).toFixed(4)),
        enabled100VsNoopP95: Number((entry.statsByMode.ENABLED_100.p95 - noopP95).toFixed(4)),
        enabled10VsNoopP95: Number((entry.statsByMode.ENABLED_10.p95 - noopP95).toFixed(4)),
        outageVsNoopP95: Number((entry.statsByMode.OUTAGE.p95 - noopP95).toFixed(4)),
      },
    };
  });

  return {
    rounds: records,
    medianP95DeltasMs: {
      disabledVsNoop: computeMedian(records.map((r) => r.deltasMs.disabledVsNoopP95)),
      enabled100VsNoop: computeMedian(records.map((r) => r.deltasMs.enabled100VsNoopP95)),
      enabled10VsNoop: computeMedian(records.map((r) => r.deltasMs.enabled10VsNoopP95)),
      outageVsNoop: computeMedian(records.map((r) => r.deltasMs.outageVsNoopP95)),
    },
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

describe('AI-15.7.7 Benchmark Aggregation & Sensitivity Verification', () => {
  it('computes percentiles and average accurately for known sample sets and validates sample integrity', () => {
    const samples = Array.from({ length: 60 }, (_, idx) => idx + 1);
    const stats = summarize(samples, 1024, 60);
    expect(stats.iterations).toBe(60);
    expect(stats.p50).toBe(31);
    expect(stats.p95).toBe(58);
    expect(stats.p99).toBe(60);
    expect(stats.avg).toBe(30.5);
    expect(stats.heapDeltaBytes).toBe(1024);

    expect(() => summarize([], 0)).toThrow();
    expect(() => summarize([1, 2], 0, 3)).toThrow();
    expect(() => summarize([1, Number.NaN], 0, 2)).toThrow();
    expect(() => summarize([1, -0.5], 0, 2)).toThrow();
  });

  it('produces zero overhead for identical NOOP and DISABLED samples and detects persistent >2ms overhead', () => {
    const baseSamples = Array.from({ length: 60 }, () => 2.0);
    const identicalRounds = Array.from({ length: 5 }, (_, r) => ({
      round: r,
      executionOrder: rotateModesForRound(r),
      statsByMode: {
        NOOP: summarize(baseSamples, 0, 60),
        DISABLED: summarize(baseSamples, 0, 60),
        ENABLED_100: summarize(baseSamples, 0, 60),
        ENABLED_10: summarize(baseSamples, 0, 60),
        OUTAGE: summarize(baseSamples, 0, 60),
      },
    }));
    const identicalSummary = aggregatePairedRounds(identicalRounds);
    expect(identicalSummary.medianP95DeltasMs.disabledVsNoop).toBe(0);

    const regressedSamples = Array.from({ length: 60 }, () => 4.5);
    const regressedRounds = Array.from({ length: 5 }, (_, r) => ({
      round: r,
      executionOrder: rotateModesForRound(r),
      statsByMode: {
        NOOP: summarize(baseSamples, 0, 60),
        DISABLED: summarize(regressedSamples, 0, 60),
        ENABLED_100: summarize(baseSamples, 0, 60),
        ENABLED_10: summarize(baseSamples, 0, 60),
        OUTAGE: summarize(baseSamples, 0, 60),
      },
    }));
    const regressedSummary = aggregatePairedRounds(regressedRounds);
    expect(regressedSummary.medianP95DeltasMs.disabledVsNoop).toBe(2.5);
    expect(regressedSummary.medianP95DeltasMs.disabledVsNoop).toBeGreaterThanOrEqual(2.0);
  });

  it('prevents a single anomalous round from dominating median paired delta and rotates mode order deterministically', () => {
    const normalNoop = Array.from({ length: 60 }, () => 2.0);
    const normalDisabled = Array.from({ length: 60 }, () => 2.1);
    const anomalousDisabled = Array.from({ length: 60 }, () => 12.0);

    const rounds = Array.from({ length: 5 }, (_, r) => ({
      round: r,
      executionOrder: rotateModesForRound(r),
      statsByMode: {
        NOOP: summarize(normalNoop, 0, 60),
        DISABLED: summarize(r === 2 ? anomalousDisabled : normalDisabled, 0, 60),
        ENABLED_100: summarize(normalNoop, 0, 60),
        ENABLED_10: summarize(normalNoop, 0, 60),
        OUTAGE: summarize(normalNoop, 0, 60),
      },
    }));

    const summary = aggregatePairedRounds(rounds);
    expect(summary.rounds[2]?.deltasMs.disabledVsNoopP95).toBe(10);
    expect(summary.medianP95DeltasMs.disabledVsNoop).toBe(0.1);
    expect(summary.medianP95DeltasMs.disabledVsNoop).toBeLessThan(2.0);

    expect(rotateModesForRound(0)).toEqual([
      'NOOP',
      'DISABLED',
      'ENABLED_100',
      'ENABLED_10',
      'OUTAGE',
    ]);
    expect(rotateModesForRound(1)).toEqual([
      'DISABLED',
      'ENABLED_100',
      'ENABLED_10',
      'OUTAGE',
      'NOOP',
    ]);
    expect(rotateModesForRound(4)[4]).toBe('ENABLED_10');
  });
});

describe('AI-15.7.7 RAG and LangGraph Scheduling Performance Benchmark', () => {
  const ROUNDS = 5;
  const ITERATIONS_PER_ROUND = 60;
  const WARMUP = 20;

  const makeTracer = (mode: BenchmarkMode): IAiRunTracerPort => {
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

  async function runInterleavedRounds(
    executeMode: (mode: BenchmarkMode, tracer: IAiRunTracerPort) => Promise<BenchStats>,
  ): Promise<PairedBenchmarkSummary> {
    const rawRounds: Array<{
      round: number;
      executionOrder: readonly BenchmarkMode[];
      statsByMode: Record<BenchmarkMode, BenchStats>;
    }> = [];

    for (let round = 0; round < ROUNDS; round += 1) {
      const executionOrder = rotateModesForRound(round);
      const statsByMode = {} as Record<BenchmarkMode, BenchStats>;
      for (const mode of executionOrder) {
        const tracer = makeTracer(mode);
        statsByMode[mode] = await executeMode(mode, tracer);
      }
      rawRounds.push({ round, executionOrder, statsByMode });
    }

    return aggregatePairedRounds(rawRounds);
  }

  it('benchmarks multi-span RAG trace topology overhead across all modes', async () => {
    const runRagRound = async (
      _mode: BenchmarkMode,
      tracer: IAiRunTracerPort,
    ): Promise<BenchStats> => {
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
      for (let i = 0; i < ITERATIONS_PER_ROUND; i += 1) {
        const t0 = performance.now();
        await execOnce();
        samples.push(performance.now() - t0);
      }
      await tracer.flush(500);
      const heapAfter = process.memoryUsage().heapUsed;
      await tracer.shutdown();
      return summarize(samples, heapAfter - heapBefore, ITERATIONS_PER_ROUND);
    };

    const summary = await runInterleavedRounds(runRagRound);

    console.warn(
      `[AI-15.7.7 RAG Paired Benchmark ${ROUNDS}x${ITERATIONS_PER_ROUND}-iter] medianDeltasMs=${JSON.stringify(summary.medianP95DeltasMs)} rounds=${JSON.stringify(summary.rounds)}`,
    );

    expect(summary.medianP95DeltasMs.disabledVsNoop).toBeLessThan(2.0);
    expect(summary.medianP95DeltasMs.enabled100VsNoop).toBeLessThan(5.0);
    expect(summary.medianP95DeltasMs.enabled10VsNoop).toBeLessThan(2.5);
    expect(summary.medianP95DeltasMs.outageVsNoop).toBeLessThan(5.0);
  }, 30000);

  it('benchmarks LangGraph + SchedulingToolBoundaryService overhead across all modes', async () => {
    const runSchedulingRound = async (
      _mode: BenchmarkMode,
      tracer: IAiRunTracerPort,
    ): Promise<BenchStats> => {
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
      for (let i = 0; i < ITERATIONS_PER_ROUND; i += 1) {
        const t0 = performance.now();
        await execOnce(WARMUP + i);
        samples.push(performance.now() - t0);
      }
      await tracer.flush(500);
      const heapAfter = process.memoryUsage().heapUsed;
      await tracer.shutdown();
      return summarize(samples, heapAfter - heapBefore, ITERATIONS_PER_ROUND);
    };

    const summary = await runInterleavedRounds(runSchedulingRound);

    console.warn(
      `[AI-15.7.7 Scheduling Paired Benchmark ${ROUNDS}x${ITERATIONS_PER_ROUND}-iter] medianDeltasMs=${JSON.stringify(summary.medianP95DeltasMs)} rounds=${JSON.stringify(summary.rounds)}`,
    );

    expect(summary.medianP95DeltasMs.disabledVsNoop).toBeLessThan(2.0);
    expect(summary.medianP95DeltasMs.enabled100VsNoop).toBeLessThan(5.0);
    expect(summary.medianP95DeltasMs.enabled10VsNoop).toBeLessThan(2.5);
    expect(summary.medianP95DeltasMs.outageVsNoop).toBeLessThan(5.0);
  }, 60000);
});
