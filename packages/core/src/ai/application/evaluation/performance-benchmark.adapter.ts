import {
  AiConfigurationInvalidException,
  GenerationCancelledException,
  LLMProviderUnavailableException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { IPerformanceBenchmarkAdapter } from '../../domain/evaluation/evaluation-contracts';
import {
  aggregateMeasurementSamples,
  computeThroughputMetrics,
} from '../../domain/evaluation/performance-benchmark-aggregator';
import {
  BenchmarkAggregateStatistics,
  BenchmarkFailureCategory,
  BenchmarkFailureRecord,
  BenchmarkMeasurementSample,
  BenchmarkRunStatus,
  IBenchmarkEnvironmentProvider,
  IResourceMonitorPort,
  PerformanceBenchmarkDefinition,
  PerformanceBenchmarkResult,
  ResourceMonitoringReport,
  validateBenchmarkDefinition,
} from '../../domain/evaluation/performance-benchmark.contracts';
import { ResourceMonitoringLifecycle } from './resource-monitoring-lifecycle';
import {
  GenerateGroundedAnswerCommand,
  IGenerateGroundedAnswerUseCase,
} from '../../ports/inbound/generate-grounded-answer.use-case';
import {
  GenerateGroundedPromptCommand,
  IGroundedGenerationPort,
} from '../../ports/inbound/grounded-generation.port';
import {
  GenerateQueryEmbeddingCommand,
  IQueryEmbeddingUseCase,
} from '../../ports/inbound/query-embedding.use-case';
import {
  BuildContextCommand,
  IRAGContextBuilderPort,
} from '../../ports/inbound/rag-context-builder.port';
import {
  ISemanticSearchUseCase,
  SemanticSearchCommand,
} from '../../ports/inbound/semantic-search.use-case';

export interface PerformanceBenchmarkAdapterPorts {
  readonly queryEmbedding?: IQueryEmbeddingUseCase;
  readonly semanticSearch?: ISemanticSearchUseCase;
  readonly contextBuilder?: IRAGContextBuilderPort;
  readonly groundedGeneration?: IGroundedGenerationPort;
  readonly generateGroundedAnswer?: IGenerateGroundedAnswerUseCase;
}

export interface PerformanceBenchmarkIterationContext {
  readonly iterationIndex: number;
  readonly isWarmUp: boolean;
  readonly signal: AbortSignal;
}

export interface PerformanceBenchmarkStageOutput {
  readonly stageMetadata?: Readonly<Record<string, string | number | boolean>>;
  readonly subMeasurements?: ReadonlyArray<{
    readonly measurementName: string;
    readonly durationMs: number;
    readonly stageMetadata?: Readonly<Record<string, string | number | boolean>>;
  }>;
}

export interface ExecutePerformanceBenchmarkParams {
  readonly definition: PerformanceBenchmarkDefinition;
  readonly runId: string;
  readonly correlationId: string;
  readonly traceId?: string;
  readonly executeIteration: (
    ctx: PerformanceBenchmarkIterationContext,
  ) => Promise<PerformanceBenchmarkStageOutput | void>;
  readonly signal?: AbortSignal;
}

function nowMonotonicMs(): number {
  return typeof globalThis.performance?.now === 'function'
    ? globalThis.performance.now()
    : Date.now();
}

function unrefTimer(handle: unknown): void {
  if (
    typeof handle === 'object' &&
    handle !== null &&
    typeof (handle as { unref?: unknown }).unref === 'function'
  ) {
    (handle as { unref: () => void }).unref();
  }
}

function createFingerprint(parts: readonly (string | number | undefined | null)[]): string {
  const input = parts.map((p) => (p === undefined || p === null ? '' : String(p))).join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fp_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function classifyIterationFailure(
  error: unknown,
  isCancelled: boolean,
  isTimedOut: boolean,
): { category: BenchmarkFailureCategory; code: string; message: string } {
  if (isCancelled || error instanceof GenerationCancelledException) {
    return {
      category: 'CANCELLED',
      code: 'BENCHMARK_ITERATION_CANCELLED',
      message: 'Benchmark iteration was cancelled.',
    };
  }
  if (isTimedOut || error instanceof ProviderTimeoutException) {
    return {
      category: 'TIMEOUT',
      code: 'BENCHMARK_ITERATION_TIMEOUT',
      message: error instanceof Error ? error.message : 'Benchmark iteration timed out.',
    };
  }
  if (error instanceof ModelNotFoundException) {
    return {
      category: 'MODEL_UNAVAILABLE',
      code: 'MODEL_UNAVAILABLE',
      message: error.message,
    };
  }
  if (error instanceof LLMProviderUnavailableException) {
    return {
      category: 'PROVIDER_FAILURE',
      code: 'PROVIDER_UNAVAILABLE',
      message: error.message,
    };
  }
  if (error instanceof AiConfigurationInvalidException) {
    return {
      category: 'BENCHMARK_CONFIGURATION_FAILURE',
      code: 'CONFIGURATION_INVALID',
      message: error.message,
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out/i.test(msg)) {
    return {
      category: 'TIMEOUT',
      code: 'PROVIDER_TIMEOUT',
      message: msg,
    };
  }
  if (/ECONNREFUSED|ENOTFOUND|network|unavailable/i.test(msg)) {
    return {
      category: 'ENVIRONMENT_UNAVAILABLE',
      code: 'ENVIRONMENT_UNAVAILABLE',
      message: msg,
    };
  }
  return {
    category: 'REQUEST_FAILURE',
    code: 'BENCHMARK_REQUEST_FAILURE',
    message: msg,
  };
}

/**
 * Application-layer Performance Benchmark Adapter implementing IPerformanceBenchmarkAdapter.
 * Measures existing RAG inbound ports without touching HTTP controllers, mutating documents,
 * or persisting benchmark runs as user conversations.
 */
export class PerformanceBenchmarkAdapter implements IPerformanceBenchmarkAdapter {
  constructor(
    private readonly ports: PerformanceBenchmarkAdapterPorts,
    private readonly environmentProvider: IBenchmarkEnvironmentProvider,
    private readonly resourceMonitor?: IResourceMonitorPort,
  ) {}

  /**
   * Measures a single async stage using a monotonic clock.
   */
  public async measureStage<T>(
    _stageName: string,
    fn: () => Promise<T>,
  ): Promise<{ result: T; durationMs: number }> {
    const start = nowMonotonicMs();
    const result = await fn();
    const durationMs = Number((nowMonotonicMs() - start).toFixed(3));
    return { result, durationMs };
  }

  /**
   * Captures a non-sensitive environment snapshot for reproducibility.
   */
  public async captureEnvironmentSnapshot(): Promise<Readonly<Record<string, unknown>>> {
    const dummyDefinition: PerformanceBenchmarkDefinition = {
      benchmarkId: 'snapshot-probe',
      category: 'RESOURCE',
      version: '1.0.0',
      description: 'Environment snapshot probe',
      executionMode: 'COMPONENT_ONLY',
      warmUpPolicy: { warmUpIterations: 0, excludeFromAggregation: true },
      measuredIterations: 1,
      concurrency: 1,
      maxConcurrencyCeiling: 1,
      requestPattern: 'SEQUENTIAL',
      timeoutPolicy: { iterationTimeoutMs: 5000, runTimeoutMs: 5000 },
      samplingConfig: { resourceSamplingEnabled: false, resourceSampleIntervalMs: 500 },
    };
    const meta = await this.environmentProvider.captureReproducibilityMetadata(dummyDefinition);
    return { ...meta };
  }

  // ==========================================================================
  // Port-delegating stage runners (zero controller / persistence coupling)
  // ==========================================================================

  public async runEmbeddingIteration(command: GenerateQueryEmbeddingCommand) {
    if (!this.ports.queryEmbedding) {
      throw new Error(
        'IQueryEmbeddingUseCase port is not configured on PerformanceBenchmarkAdapter.',
      );
    }
    return this.ports.queryEmbedding.generateQueryEmbedding(command);
  }

  public async runRetrievalIteration(command: SemanticSearchCommand) {
    if (!this.ports.semanticSearch) {
      throw new Error(
        'ISemanticSearchUseCase port is not configured on PerformanceBenchmarkAdapter.',
      );
    }
    if (
      !command.authContext?.tenantId?.trim() ||
      command.authContext.allowedVisibilityScopes.length === 0
    ) {
      throw new Error('Retrieval benchmark requires valid server-resolved RetrievalAuthContext.');
    }
    return this.ports.semanticSearch.execute(command);
  }

  public async runContextBuildIteration(command: BuildContextCommand) {
    if (!this.ports.contextBuilder) {
      throw new Error('IRAGContextBuilderPort is not configured on PerformanceBenchmarkAdapter.');
    }
    return this.ports.contextBuilder.buildContext(command);
  }

  public async runGenerationIteration(command: GenerateGroundedPromptCommand) {
    if (!this.ports.groundedGeneration) {
      throw new Error('IGroundedGenerationPort is not configured on PerformanceBenchmarkAdapter.');
    }
    return this.ports.groundedGeneration.generateGroundedAnswer(command);
  }

  public async runEndToEndIteration(command: GenerateGroundedAnswerCommand) {
    if (!this.ports.generateGroundedAnswer) {
      throw new Error(
        'IGenerateGroundedAnswerUseCase port is not configured on PerformanceBenchmarkAdapter.',
      );
    }
    if (
      !command.authContext?.tenantId?.trim() ||
      command.authContext.allowedVisibilityScopes.length === 0
    ) {
      throw new Error('End-to-end benchmark requires valid server-resolved RetrievalAuthContext.');
    }
    // Strip conversationId so benchmark executions never persist as normal user conversations.
    return this.ports.generateGroundedAnswer.execute({
      ...command,
      conversationId: undefined,
    });
  }

  // ==========================================================================
  // Benchmark Execution & Measurement Collection
  // ==========================================================================

  public async executeBenchmark(
    params: ExecutePerformanceBenchmarkParams,
  ): Promise<PerformanceBenchmarkResult> {
    const { definition, runId, correlationId, traceId } = params;
    validateBenchmarkDefinition(definition);

    const startedAtIso = new Date().toISOString();
    const reproducibility =
      await this.environmentProvider.captureReproducibilityMetadata(definition);

    const runController = new AbortController();
    const runTimer = setTimeout(() => runController.abort(), definition.timeoutPolicy.runTimeoutMs);
    unrefTimer(runTimer);

    const onExternalAbort = (): void => runController.abort();
    if (params.signal) {
      if (params.signal.aborted) {
        runController.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const samples: BenchmarkMeasurementSample[] = [];
    const failures: BenchmarkFailureRecord[] = [];
    const limitations: string[] = [];

    if (definition.generationConfig?.streaming) {
      limitations.push(
        'Application-level TTFT requires streaming generation wiring; non-streaming paths report TTFT unavailable.',
      );
    }

    const resourceLifecycle = new ResourceMonitoringLifecycle(this.resourceMonitor, {
      enabled: definition.samplingConfig.resourceSamplingEnabled,
      samplingIntervalMs: definition.samplingConfig.resourceSampleIntervalMs,
      signal: runController.signal,
    });

    const baseConfigSnapshot: Record<string, string | number | boolean> = {
      category: definition.category,
      executionMode: definition.executionMode,
      concurrency: definition.concurrency,
      requestPattern: definition.requestPattern,
    };

    const runSingleIteration = async (
      iterationIndex: number,
      isWarmUp: boolean,
    ): Promise<{ ok: boolean; timedOut: boolean; cancelled: boolean }> => {
      const iterController = new AbortController();
      let timedOut = false;
      const iterTimer = setTimeout(() => {
        timedOut = true;
        iterController.abort();
      }, definition.timeoutPolicy.iterationTimeoutMs);
      unrefTimer(iterTimer);

      const onRunAbort = (): void => iterController.abort();
      if (runController.signal.aborted) {
        iterController.abort();
      } else {
        runController.signal.addEventListener('abort', onRunAbort, { once: true });
      }

      const iterationId = `${runId}_${isWarmUp ? 'warmup' : 'meas'}_${iterationIndex}`;
      const iterStart = nowMonotonicMs();
      try {
        if (iterController.signal.aborted) {
          throw new GenerationCancelledException();
        }
        const output = await params.executeIteration({
          iterationIndex,
          isWarmUp,
          signal: iterController.signal,
        });
        const duration = Number((nowMonotonicMs() - iterStart).toFixed(3));
        const ts = new Date().toISOString();

        samples.push({
          measurementName: `${definition.category.toLowerCase()}.duration_ms`,
          duration,
          unit: 'ms',
          iterationId,
          iterationIndex,
          isWarmUp,
          timestampIso: ts,
          executionContext: {
            runId,
            correlationId,
            benchmarkId: definition.benchmarkId,
            stage: definition.category,
          },
          configSnapshot: baseConfigSnapshot,
          success: true,
          stageMetadata: output?.stageMetadata,
        });

        if (output?.subMeasurements) {
          for (const sub of output.subMeasurements) {
            samples.push({
              measurementName: sub.measurementName,
              duration: Number(sub.durationMs.toFixed(3)),
              unit: 'ms',
              iterationId,
              iterationIndex,
              isWarmUp,
              timestampIso: ts,
              executionContext: {
                runId,
                correlationId,
                benchmarkId: definition.benchmarkId,
                stage: sub.measurementName,
              },
              configSnapshot: baseConfigSnapshot,
              success: true,
              stageMetadata: sub.stageMetadata,
            });
          }
        }
        return { ok: true, timedOut: false, cancelled: false };
      } catch (err: unknown) {
        const duration = Number((nowMonotonicMs() - iterStart).toFixed(3));
        const cancelled = runController.signal.aborted && !timedOut;
        const classified = classifyIterationFailure(err, cancelled, timedOut);
        const ts = new Date().toISOString();

        samples.push({
          measurementName: `${definition.category.toLowerCase()}.duration_ms`,
          duration,
          unit: 'ms',
          iterationId,
          iterationIndex,
          isWarmUp,
          timestampIso: ts,
          executionContext: {
            runId,
            correlationId,
            benchmarkId: definition.benchmarkId,
            stage: definition.category,
          },
          configSnapshot: baseConfigSnapshot,
          success: false,
          failureCategory: classified.category,
          errorCode: classified.code,
          errorMessage: classified.message,
        });

        if (!isWarmUp) {
          failures.push({
            category: classified.category,
            code: classified.code,
            message: classified.message,
            iterationIndex,
            occurredAtIso: ts,
          });
        }
        return { ok: false, timedOut: classified.category === 'TIMEOUT', cancelled };
      } finally {
        clearTimeout(iterTimer);
        runController.signal.removeEventListener('abort', onRunAbort);
      }
    };

    let completedIterations = 0;
    let failedIterations = 0;
    let timedOutIterations = 0;
    let cancelledIterations = 0;
    let measuredWindowMs: number;
    let resourceMonitoring: ResourceMonitoringReport;

    try {
      // 1. Warm-up phase (sequential)
      for (let i = 0; i < definition.warmUpPolicy.warmUpIterations; i++) {
        if (runController.signal.aborted) break;
        await runSingleIteration(i, true);
      }

      // 2. Start resource monitoring lifecycle (initial sample + periodic sampling)
      await resourceLifecycle.start();

      // 3. Measured phase (bounded concurrency pool)
      const measuredStart = nowMonotonicMs();
      let nextIndex = 0;

      const worker = async (): Promise<void> => {
        while (true) {
          if (runController.signal.aborted) return;
          const idx = nextIndex++;
          if (idx >= definition.measuredIterations) return;
          const outcome = await runSingleIteration(idx, false);
          if (outcome.ok) {
            completedIterations += 1;
          } else {
            failedIterations += 1;
            if (outcome.timedOut) timedOutIterations += 1;
            if (outcome.cancelled) cancelledIterations += 1;
          }
        }
      };

      const workers = Array.from({ length: definition.concurrency }, () => worker());
      await Promise.all(workers);
      measuredWindowMs = nowMonotonicMs() - measuredStart;
    } finally {
      resourceMonitoring = await resourceLifecycle.stop();
      failures.push(...resourceLifecycle.getFailureRecords());
      limitations.push(...resourceMonitoring.limitations);
      clearTimeout(runTimer);
      params.signal?.removeEventListener('abort', onExternalAbort);
    }

    const finishedAtIso = new Date().toISOString();

    let status: BenchmarkRunStatus;
    if (runController.signal.aborted && completedIterations === 0) {
      status = 'CANCELLED';
    } else if (completedIterations === 0 && failedIterations > 0) {
      status = 'FAILED';
    } else if (failedIterations > 0) {
      status = 'PARTIAL_COMPLETED';
    } else {
      status = 'COMPLETED';
    }

    const measurementNames = Array.from(new Set(samples.map((s) => s.measurementName)));
    const aggregates: Record<string, BenchmarkAggregateStatistics> = {};
    for (const name of measurementNames) {
      aggregates[name] = aggregateMeasurementSamples({
        measurementName: name,
        unit: 'ms',
        samples,
        excludeWarmUp: definition.warmUpPolicy.excludeFromAggregation,
      });
    }

    const throughput = computeThroughputMetrics({
      completedRequests: completedIterations,
      failedRequests: failedIterations,
      measurementWindowMs: measuredWindowMs,
      concurrency: definition.concurrency,
      basis: 'COMPLETED_REQUESTS',
    });

    const environmentFingerprint = createFingerprint([
      reproducibility.osPlatform,
      reproducibility.cpuModel,
      reproducibility.totalSystemMemoryBytes,
      reproducibility.gpuModel,
      reproducibility.nodeVersion,
    ]);

    const modelFingerprint = createFingerprint([
      reproducibility.embeddingConfig?.provider,
      reproducibility.embeddingConfig?.model,
      reproducibility.generationConfig?.provider,
      reproducibility.generationConfig?.model,
    ]);

    return {
      execution: {
        runId,
        benchmarkId: definition.benchmarkId,
        startedAtIso,
        finishedAtIso,
        status,
        requestedIterations: definition.measuredIterations,
        completedIterations,
        failedIterations,
        timedOutIterations,
        cancelledIterations,
        environmentFingerprint,
        modelFingerprint,
        datasetFingerprint: reproducibility.datasetContentHash,
        retrievalConfig: definition.retrievalConfig,
        correlation: {
          runId,
          correlationId,
          traceId,
        },
      },
      definition,
      reproducibility,
      samples,
      aggregates,
      throughput,
      resourceMonitoring,
      failures,
      limitations,
    };
  }
}
