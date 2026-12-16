import {
  BenchmarkAggregateStatistics,
  BenchmarkMeasurementSample,
  BenchmarkReproducibilityMetadata,
  BenchmarkRunStatus,
  IBenchmarkEnvironmentProvider,
  IGenerateGroundedAnswerUseCase,
  IResourceMonitorPort,
  OptionalMeasurement,
  PerformanceBenchmarkAdapter,
  PerformanceBenchmarkDefinition,
  PerformanceBenchmarkResult,
  PerformanceBenchmarkStageOutput,
  ResourceMonitoringLifecycle,
  ResourceMonitoringReport,
  RetrievalAuthContext,
  RetrievalSearchMode,
  VisibilityScope,
  aggregateMeasurementSamples,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { SYNTHETIC_BENCHMARK_QUERIES, SyntheticBenchmarkQuery } from './benchmark-scenarios';

export const E2E_BENCHMARK_QUERY_SET_VERSION = '1.0.0' as const;

export type ControlledLoadPattern =
  'SEQUENTIAL' | 'LOW_CONCURRENCY' | 'MODERATE_CONCURRENCY' | 'SUSTAINED_WORKLOAD';

export interface E2ERagBenchmarkResult {
  readonly workloadType: 'END_TO_END_RAG';
  readonly querySetVersion: string;
  readonly benchmarkResult: PerformanceBenchmarkResult;
  readonly endToEndLatencyStats: BenchmarkAggregateStatistics | null;
  readonly coldStartWarmUpDurationsMs: readonly number[];
  readonly stageAvailability: {
    readonly totalEndToEnd: OptionalMeasurement<BenchmarkAggregateStatistics>;
    readonly retrieval: OptionalMeasurement<string>;
    readonly generation: OptionalMeasurement<string>;
    readonly ttft: OptionalMeasurement<string>;
    readonly persistence: OptionalMeasurement<string>;
  };
  readonly outcomes: {
    readonly groundedAnswers: number;
    readonly abstentions: number;
    readonly failures: number;
  };
}

export interface ControlledLoadBenchmarkResult {
  readonly workloadType: 'CONTROLLED_LOAD';
  readonly pattern: ControlledLoadPattern;
  readonly loadModel: 'CLOSED_LOOP';
  readonly runStatus: BenchmarkRunStatus;
  readonly querySetVersion: string;
  readonly reproducibility: BenchmarkReproducibilityMetadata;
  readonly counters: {
    readonly requestsSubmitted: number;
    readonly requestsStarted: number;
    readonly requestsCompleted: number;
    readonly requestsFailed: number;
    readonly requestsTimedOut: number;
    readonly requestsRejected: number;
    readonly requestsCancelled: number;
    readonly peakActiveRequests: number;
  };
  readonly throughput: {
    readonly measurementWindowMs: number;
    readonly completedRequestsPerSec: number;
    readonly attemptedRequestsPerSec: number;
    readonly concurrency: number;
  };
  readonly latencyStats: BenchmarkAggregateStatistics | null;
  readonly queueWaitStats: BenchmarkAggregateStatistics | null;
  readonly resourceMonitoring: ResourceMonitoringReport;
  readonly saturationIndicators: readonly string[];
  readonly limitations: readonly string[];
}

const DEFAULT_EVAL_AUTH_CONTEXT: RetrievalAuthContext = {
  tenantId: 'tenant-kinergy-main',
  userId: 'benchmark-runner',
  roles: ['ADMIN'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

/**
 * Executes an end-to-end RAG benchmark through IGenerateGroundedAnswerUseCase
 * without persisting conversations (`conversationId` stripped by PerformanceBenchmarkAdapter).
 */
export async function runEndToEndRagBenchmark(params: {
  readonly generateGroundedAnswerUseCase: IGenerateGroundedAnswerUseCase;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly authContext?: RetrievalAuthContext;
  readonly queries?: readonly SyntheticBenchmarkQuery[];
  readonly searchMode?: RetrievalSearchMode;
  readonly topK?: number;
  readonly minSimilarity?: number;
  readonly warmUpIterations?: number;
  readonly measuredIterations?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
}): Promise<E2ERagBenchmarkResult> {
  const queries = params.queries ?? SYNTHETIC_BENCHMARK_QUERIES;
  if (queries.length === 0) {
    throw new Error('End-to-end benchmark requires at least one query.');
  }

  const authContext = params.authContext ?? DEFAULT_EVAL_AUTH_CONTEXT;
  const searchMode = params.searchMode ?? RetrievalSearchMode.SEMANTIC;
  const topK = params.topK ?? DEFAULT_AI_CONFIG.retrievalDefaultTopK;
  const minSimilarity = params.minSimilarity ?? DEFAULT_AI_CONFIG.retrievalSimilarityThreshold;
  const warmUpIterations = params.warmUpIterations ?? 1;
  const measuredIterations = params.measuredIterations ?? 6;
  const concurrency = params.concurrency ?? 1;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.requestTimeoutMs;
  const correlationId = params.correlationId ?? `corr_e2e_${Date.now()}`;

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: 'ai-12.5.7-e2e-rag',
    category: 'END_TO_END',
    version: E2E_BENCHMARK_QUERY_SET_VERSION,
    description: `End-to-end RAG benchmark (${searchMode}, ${DEFAULT_AI_CONFIG.chatModel}) via IGenerateGroundedAnswerUseCase.`,
    executionMode: 'END_TO_END',
    warmUpPolicy: { warmUpIterations, excludeFromAggregation: true },
    measuredIterations,
    concurrency,
    maxConcurrencyCeiling: 4,
    requestPattern: concurrency > 1 ? 'BOUNDED_CONCURRENT' : 'SEQUENTIAL',
    timeoutPolicy: {
      iterationTimeoutMs: timeoutMs,
      runTimeoutMs: Math.max(timeoutMs * (measuredIterations + warmUpIterations), 60_000),
    },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
    embeddingConfig: {
      provider: 'ollama',
      model: DEFAULT_AI_CONFIG.embeddingModel,
      dimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
      batchSize: 1,
    },
    retrievalConfig: {
      searchMode: searchMode as 'SEMANTIC' | 'KEYWORD' | 'HYBRID',
      strategy: searchMode as 'SEMANTIC' | 'KEYWORD' | 'HYBRID',
      topK,
      minSimilarity,
      rerankerEnabled: false,
    },
    generationConfig: {
      provider: 'ollama',
      model: DEFAULT_AI_CONFIG.chatModel,
      temperature: DEFAULT_AI_CONFIG.chatTemperature,
      maxTokens: DEFAULT_AI_CONFIG.chatMaxTokens,
      contextWindow: DEFAULT_AI_CONFIG.chatContextWindow,
      streaming: false,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    { generateGroundedAnswer: params.generateGroundedAnswerUseCase },
    params.environmentProvider,
    params.resourceMonitor,
  );

  let groundedAnswers = 0;
  let abstentions = 0;
  let failures = 0;

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `e2e_${Date.now()}`,
    correlationId,
    signal: params.signal,
    executeIteration: async ({
      iterationIndex,
      isWarmUp,
      signal,
    }): Promise<PerformanceBenchmarkStageOutput> => {
      const q = queries[iterationIndex % queries.length]!;
      try {
        const answer = await adapter.runEndToEndIteration({
          query: q.queryText,
          authContext,
          searchMode,
          topK,
          minSimilarity,
          signal,
          requestId: `e2e-req-${iterationIndex}`,
          correlationId,
        });
        if (!isWarmUp) {
          if (answer.grounded) groundedAnswers += 1;
          else abstentions += 1;
        }
        return {
          stageMetadata: {
            queryId: q.id,
            grounded: answer.grounded,
            retrievalCount: answer.metadata.retrievalCount,
            finishReason: answer.metadata.finishReason ?? 'unknown',
          },
        };
      } catch (err: unknown) {
        if (!isWarmUp) failures += 1;
        throw err;
      }
    },
  });

  const totalStats = benchmarkResult.aggregates['end_to_end.duration_ms'] ?? null;
  const coldStartWarmUpDurationsMs = benchmarkResult.samples
    .filter((s) => s.measurementName === 'end_to_end.duration_ms' && s.isWarmUp && s.success)
    .map((s) => s.duration);

  return {
    workloadType: 'END_TO_END_RAG',
    querySetVersion: E2E_BENCHMARK_QUERY_SET_VERSION,
    benchmarkResult,
    endToEndLatencyStats: totalStats,
    coldStartWarmUpDurationsMs,
    stageAvailability: {
      totalEndToEnd: totalStats
        ? { available: true, value: totalStats }
        : { available: false, reason: 'NO_SAMPLES' },
      retrieval: { available: false, reason: 'NOT_EXPOSED_ON_RAG_ANSWER' },
      generation: { available: false, reason: 'NOT_EXPOSED_ON_RAG_ANSWER' },
      ttft: { available: false, reason: 'NON_STREAMING_MODE' },
      persistence: { available: false, reason: 'EXCLUDED_BY_BENCHMARK_ISOLATION' },
    },
    outcomes: { groundedAnswers, abstentions, failures },
  };
}

/**
 * Executes a bounded, closed-loop controlled load test across SEQUENTIAL,
 * LOW_CONCURRENCY, MODERATE_CONCURRENCY, or SUSTAINED_WORKLOAD patterns.
 */
export async function runControlledLoadBenchmark(params: {
  readonly pattern: ControlledLoadPattern;
  readonly generateGroundedAnswerUseCase: IGenerateGroundedAnswerUseCase;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly authContext?: RetrievalAuthContext;
  readonly queries?: readonly SyntheticBenchmarkQuery[];
  readonly searchMode?: RetrievalSearchMode;
  readonly concurrency?: number;
  readonly maxRequests?: number;
  readonly maxDurationMs?: number;
  readonly iterationTimeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
}): Promise<ControlledLoadBenchmarkResult> {
  const queries = params.queries ?? SYNTHETIC_BENCHMARK_QUERIES;
  const authContext = params.authContext ?? DEFAULT_EVAL_AUTH_CONTEXT;
  const searchMode = params.searchMode ?? RetrievalSearchMode.SEMANTIC;

  const defaultConcurrency =
    params.pattern === 'SEQUENTIAL'
      ? 1
      : params.pattern === 'LOW_CONCURRENCY'
        ? 2
        : params.pattern === 'MODERATE_CONCURRENCY'
          ? 4
          : 2;

  const concurrency = Math.max(1, Math.min(params.concurrency ?? defaultConcurrency, 4));
  const maxRequests = Math.max(1, Math.min(params.maxRequests ?? 12, 100));
  const maxDurationMs = Math.max(500, params.maxDurationMs ?? 60_000);
  const iterationTimeoutMs = Math.max(
    100,
    params.iterationTimeoutMs ?? DEFAULT_AI_CONFIG.requestTimeoutMs,
  );
  const runId = params.runId ?? `load_${params.pattern.toLowerCase()}_${Date.now()}`;
  const correlationId = params.correlationId ?? `corr_load_${Date.now()}`;

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: `ai-12.5.7-load-${params.pattern.toLowerCase()}`,
    category: 'CONTROLLED_LOAD',
    version: E2E_BENCHMARK_QUERY_SET_VERSION,
    description: `Controlled closed-loop load benchmark (${params.pattern}, concurrency=${concurrency}).`,
    executionMode: 'END_TO_END',
    warmUpPolicy: { warmUpIterations: 0, excludeFromAggregation: true },
    measuredIterations: maxRequests,
    concurrency,
    maxConcurrencyCeiling: 4,
    requestPattern: concurrency > 1 ? 'BOUNDED_CONCURRENT' : 'SEQUENTIAL',
    timeoutPolicy: { iterationTimeoutMs, runTimeoutMs: maxDurationMs },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
  };

  const reproducibility =
    await params.environmentProvider.captureReproducibilityMetadata(definition);

  const runController = new AbortController();
  const runTimer = setTimeout(() => runController.abort(), maxDurationMs);
  const onExternalAbort = (): void => runController.abort();
  if (params.signal) {
    if (params.signal.aborted) runController.abort();
    else params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const resourceLifecycle = new ResourceMonitoringLifecycle(params.resourceMonitor, {
    enabled: params.resourceSamplingEnabled ?? true,
    samplingIntervalMs: params.resourceSampleIntervalMs ?? 250,
    monitoringSource: 'controlled-load',
    signal: runController.signal,
  });

  const latencySamples: BenchmarkMeasurementSample[] = [];
  const queueWaitSamples: BenchmarkMeasurementSample[] = [];

  let requestsSubmitted = 0;
  let requestsStarted = 0;
  let requestsCompleted = 0;
  let requestsFailed = 0;
  let requestsTimedOut = 0;
  let requestsRejected = 0;
  let requestsCancelled = 0;
  let activeRequests = 0;
  let peakActiveRequests = 0;

  const adapter = new PerformanceBenchmarkAdapter(
    { generateGroundedAnswer: params.generateGroundedAnswerUseCase },
    params.environmentProvider,
    params.resourceMonitor,
  );

  let measurementWindowMs: number;
  let resourceMonitoring: ResourceMonitoringReport;

  try {
    await resourceLifecycle.start();
    const windowStart = performance.now();
    const submittedAtMs = windowStart;
    let nextIdx = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        if (runController.signal.aborted) return;
        if (params.pattern !== 'SUSTAINED_WORKLOAD' && nextIdx >= maxRequests) return;
        if (params.pattern === 'SUSTAINED_WORKLOAD' && nextIdx >= maxRequests) return;

        const idx = nextIdx++;
        requestsSubmitted += 1;
        const queueWaitMs = Number((performance.now() - submittedAtMs).toFixed(3));
        queueWaitSamples.push({
          measurementName: 'load.queue_wait_ms',
          duration: queueWaitMs,
          unit: 'ms',
          iterationId: `${runId}_${idx}`,
          iterationIndex: idx,
          isWarmUp: false,
          timestampIso: new Date().toISOString(),
          executionContext: {
            runId,
            correlationId,
            benchmarkId: definition.benchmarkId,
            stage: 'QUEUE',
          },
          configSnapshot: { concurrency },
          success: true,
        });

        requestsStarted += 1;
        activeRequests += 1;
        peakActiveRequests = Math.max(peakActiveRequests, activeRequests);

        const iterController = new AbortController();
        let timedOut = false;
        const iterTimer = setTimeout(() => {
          timedOut = true;
          iterController.abort();
        }, iterationTimeoutMs);
        const onRunAbort = (): void => iterController.abort();
        runController.signal.addEventListener('abort', onRunAbort, { once: true });

        const iterStart = performance.now();
        try {
          const q = queries[idx % queries.length]!;
          await adapter.runEndToEndIteration({
            query: q.queryText,
            authContext,
            searchMode,
            signal: iterController.signal,
            requestId: `load-req-${idx}`,
            correlationId,
          });
          const duration = Number((performance.now() - iterStart).toFixed(3));
          requestsCompleted += 1;
          latencySamples.push({
            measurementName: 'load.e2e_duration_ms',
            duration,
            unit: 'ms',
            iterationId: `${runId}_${idx}`,
            iterationIndex: idx,
            isWarmUp: false,
            timestampIso: new Date().toISOString(),
            executionContext: {
              runId,
              correlationId,
              benchmarkId: definition.benchmarkId,
              stage: 'LOAD',
            },
            configSnapshot: { concurrency },
            success: true,
          });
        } catch (err: unknown) {
          const duration = Number((performance.now() - iterStart).toFixed(3));
          const msg = err instanceof Error ? err.message : String(err);
          const isCapacityRejected = /capacity saturated|saturated|429/i.test(msg);
          const isCancelled = runController.signal.aborted && !timedOut;
          requestsFailed += 1;
          if (timedOut) requestsTimedOut += 1;
          if (isCapacityRejected) requestsRejected += 1;
          if (isCancelled) requestsCancelled += 1;

          latencySamples.push({
            measurementName: 'load.e2e_duration_ms',
            duration,
            unit: 'ms',
            iterationId: `${runId}_${idx}`,
            iterationIndex: idx,
            isWarmUp: false,
            timestampIso: new Date().toISOString(),
            executionContext: {
              runId,
              correlationId,
              benchmarkId: definition.benchmarkId,
              stage: 'LOAD',
            },
            configSnapshot: { concurrency },
            success: false,
            errorMessage: msg,
          });
        } finally {
          activeRequests -= 1;
          clearTimeout(iterTimer);
          runController.signal.removeEventListener('abort', onRunAbort);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    measurementWindowMs = performance.now() - windowStart;
  } finally {
    resourceMonitoring = await resourceLifecycle.stop();
    clearTimeout(runTimer);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }

  const runStatus: BenchmarkRunStatus =
    runController.signal.aborted && requestsCompleted === 0
      ? 'CANCELLED'
      : requestsCompleted === 0 && requestsFailed > 0
        ? 'FAILED'
        : requestsFailed > 0
          ? 'PARTIAL_COMPLETED'
          : 'COMPLETED';

  const safeWindowSec = measurementWindowMs > 0 ? measurementWindowMs / 1000 : 0;
  const completedRequestsPerSec =
    safeWindowSec > 0 ? Number((requestsCompleted / safeWindowSec).toFixed(4)) : 0;
  const attemptedRequestsPerSec =
    safeWindowSec > 0 ? Number((requestsStarted / safeWindowSec).toFixed(4)) : 0;

  const saturationIndicators: string[] = [];
  if (requestsRejected > 0) {
    saturationIndicators.push(`CAPACITY_REJECTED: ${requestsRejected} request(s) rejected.`);
  }
  if (requestsTimedOut > 0) {
    saturationIndicators.push(`TIMEOUTS: ${requestsTimedOut} request(s) timed out.`);
  }

  return {
    workloadType: 'CONTROLLED_LOAD',
    pattern: params.pattern,
    loadModel: 'CLOSED_LOOP',
    runStatus,
    querySetVersion: E2E_BENCHMARK_QUERY_SET_VERSION,
    reproducibility,
    counters: {
      requestsSubmitted,
      requestsStarted,
      requestsCompleted,
      requestsFailed,
      requestsTimedOut,
      requestsRejected,
      requestsCancelled,
      peakActiveRequests,
    },
    throughput: {
      measurementWindowMs: Number(measurementWindowMs.toFixed(2)),
      completedRequestsPerSec,
      attemptedRequestsPerSec,
      concurrency,
    },
    latencyStats: aggregateMeasurementSamples({
      measurementName: 'load.e2e_duration_ms',
      unit: 'ms',
      samples: latencySamples,
      excludeWarmUp: false,
    }),
    queueWaitStats: aggregateMeasurementSamples({
      measurementName: 'load.queue_wait_ms',
      unit: 'ms',
      samples: queueWaitSamples,
      excludeWarmUp: false,
    }),
    resourceMonitoring,
    saturationIndicators,
    limitations: [
      'Closed-loop worker pool concurrency only; does not simulate open-loop Poisson arrival rates.',
      'Local development hardware benchmarks do not establish production scalability.',
      ...resourceMonitoring.limitations,
    ],
  };
}
