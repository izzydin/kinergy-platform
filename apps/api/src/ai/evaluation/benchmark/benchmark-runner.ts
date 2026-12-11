import { performance } from 'perf_hooks';
import { randomUUID } from 'crypto';
import {
  AiFailureClassifier,
  ChatMessage,
  ChunkId,
  RetrievalProvenance,
  RetrievedChunk,
  SimilarityScore,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { LocalResourceTelemetryAdapter } from '../../adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../../adapters/health/nvidia-gpu-telemetry.adapter';
import { DeterministicBpeTokenizerAdapter } from '../../adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { EvaluationRunner } from '../evaluation-runner';
import {
  BENCHMARK_DEFAULT_MAX_DURATION_MS,
  BENCHMARK_MAX_CONCURRENCY_CEILING,
  BENCHMARK_SCHEMA_VERSION,
  BenchmarkExecutionOptions,
  BenchmarkFailureDetail,
  BenchmarkObservation,
  BenchmarkPipelineStage,
  BenchmarkResourceSnapshot,
  BenchmarkRunArtifact,
  BenchmarkSampleStatus,
  BenchmarkScenarioDefinition,
  BenchmarkScenarioResult,
  BenchmarkStageDurationsMs,
} from './benchmark.types';
import {
  computeScenarioFingerprint,
  DEFAULT_BENCHMARK_SCENARIOS,
  validateBenchmarkScenario,
} from './benchmark-scenarios';
import {
  captureResourceSnapshot,
  collectBenchmarkEnvironmentMetadata,
  EnvironmentMetadataDeps,
} from './benchmark-metadata';
import { computeBenchmarkStatistics } from './benchmark-statistics';

export interface StageExecutionOutput {
  readonly stageDurationsMs?: BenchmarkStageDurationsMs;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly retrievedChunkCount?: number;
  readonly includedChunkCount?: number;
  readonly grounded?: boolean;
}

export interface BenchmarkStageExecutor {
  prepare?(scenario: BenchmarkScenarioDefinition, signal: AbortSignal): Promise<void>;
  executeIteration(params: {
    readonly scenario: BenchmarkScenarioDefinition;
    readonly iterationIndex: number;
    readonly isWarmUp: boolean;
    readonly signal: AbortSignal;
  }): Promise<StageExecutionOutput>;
  cleanup?(scenario: BenchmarkScenarioDefinition): Promise<void>;
}

function buildSyntheticRetrievedChunks(count: number): RetrievedChunk[] {
  const chunks: RetrievedChunk[] = [];
  for (let i = 0; i < count; i++) {
    const score = Math.max(0.45, Number((0.92 - i * 0.03).toFixed(2)));
    chunks.push(
      RetrievedChunk.create({
        id: `bench-vec-${i + 1}`,
        chunkId: ChunkId.create(`00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`),
        documentId: '11111111-1111-4000-8000-000000000001',
        documentVersionId: '22222222-2222-4000-8000-000000000001',
        indexGenerationId: '33333333-3333-4000-8000-000000000001',
        content: `Sección ${i + 1}: Protocolo sintético de operación kinésica. Criterios de progresión controlada, verificación de carga y registro de parámetros funcionales estándar en sala de rehabilitación.`,
        tokenCount: 45,
        similarity: SimilarityScore.create(score),
        distance: Number((1 - score).toFixed(2)),
        provenance: RetrievalProvenance.create({
          documentTitle: 'Manual Sintético de Operaciones Kinergy',
          documentVersionNumber: 1,
          originalFileName: 'manual_sintetico_kinergy.md',
          mimeType: 'text/markdown',
          chunkSequence: i,
          pageNumber: (i % 3) + 1,
          language: 'es',
        }),
      }),
    );
  }
  return chunks;
}

function createDefaultChunkingExecutor(): BenchmarkStageExecutor {
  const runner = new EvaluationRunner();
  return {
    async executeIteration({ signal }) {
      if (signal.aborted) {
        throw new Error('Benchmark iteration cancelled.');
      }
      const summary = await runner.evaluateCorpus();
      return {
        includedChunkCount: summary.totalChunks,
        stageDurationsMs: {
          completionMs: summary.totalDurationMs,
        },
      };
    },
  };
}

function createDefaultContextBuilderExecutor(aiConfig: AiConfiguration): BenchmarkStageExecutor {
  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const builder = new RAGContextBuilderService(tokenizer, aiConfig);
  let cachedChunks: RetrievedChunk[] = [];
  let cachedHistory: ChatMessage[] = [];

  return {
    async prepare(scenario) {
      const count = scenario.contextParams?.candidateChunkCount ?? 5;
      const historyTurns = scenario.contextParams?.maxHistoryTurns ?? 4;
      cachedChunks = buildSyntheticRetrievedChunks(count);
      cachedHistory = Array.from({ length: historyTurns }, (_, idx) =>
        ChatMessage.create({
          role: idx % 2 === 0 ? 'user' : 'assistant',
          content: `Mensaje sintético de contexto turno ${idx + 1} sobre políticas generales.`,
        }),
      );
    },
    async executeIteration({ scenario, signal }) {
      if (signal.aborted) {
        throw new Error('Benchmark iteration cancelled.');
      }
      const start = performance.now();
      const ctx = await builder.buildContext({
        query: '¿Cuáles son los criterios de progresión estándar?',
        evidenceChunks: cachedChunks,
        conversationHistory: cachedHistory,
        options: {
          maxTotalContextTokens: scenario.contextParams?.maxTotalContextTokens ?? 4096,
          reservedCompletionTokens: scenario.contextParams?.reservedCompletionTokens ?? 512,
          maxHistoryTokens: scenario.contextParams?.maxHistoryTokens ?? 500,
        },
      });
      const durationMs = performance.now() - start;
      return {
        retrievedChunkCount: cachedChunks.length,
        includedChunkCount: ctx.includedChunks.length,
        promptTokens: ctx.totalContextTokens,
        stageDurationsMs: {
          contextConstructionMs: Number(durationMs.toFixed(2)),
        },
      };
    },
    async cleanup() {
      cachedChunks = [];
      cachedHistory = [];
    },
  };
}

function sanitizeFailure(
  error: unknown,
  isCancelled: boolean,
  isTimeout: boolean,
): {
  status: Exclude<BenchmarkSampleStatus, 'SUCCESS'>;
  errorCategory: string;
  errorCode: string;
  sanitizedMessage: string;
} {
  if (isCancelled) {
    return {
      status: 'CANCELLED',
      errorCategory: 'CANCELLED',
      errorCode: 'BENCHMARK_CANCELLED',
      sanitizedMessage: 'Benchmark iteration was cancelled.',
    };
  }
  if (isTimeout) {
    return {
      status: 'TIMEOUT',
      errorCategory: 'PROVIDER_TIMEOUT',
      errorCode: 'BENCHMARK_TIMEOUT',
      sanitizedMessage: 'Benchmark iteration exceeded configured timeout.',
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = AiFailureClassifier.sanitizeErrorMessage(raw);
  const code =
    typeof (error as { code?: unknown })?.code === 'string'
      ? String((error as { code: string }).code)
      : 'BENCHMARK_EXECUTION_ERROR';
  return {
    status: 'FAILED',
    errorCategory: 'EXECUTION_ERROR',
    errorCode: code,
    sanitizedMessage: sanitized,
  };
}

export class RagBenchmarkRunner {
  private readonly aiConfig: AiConfiguration;
  private readonly executors = new Map<BenchmarkPipelineStage, BenchmarkStageExecutor>();
  private readonly metadataDeps?: EnvironmentMetadataDeps;

  constructor(params?: {
    readonly aiConfig?: Partial<AiConfiguration>;
    readonly executors?: Partial<Record<BenchmarkPipelineStage, BenchmarkStageExecutor>>;
    readonly metadataDeps?: EnvironmentMetadataDeps;
  }) {
    this.aiConfig = { ...DEFAULT_AI_CONFIG, ...params?.aiConfig };
    this.metadataDeps = params?.metadataDeps;

    this.executors.set('CHUNKING', createDefaultChunkingExecutor());
    this.executors.set('CONTEXT_CONSTRUCTION', createDefaultContextBuilderExecutor(this.aiConfig));

    if (params?.executors) {
      for (const [stage, executor] of Object.entries(params.executors)) {
        if (executor) {
          this.executors.set(stage as BenchmarkPipelineStage, executor);
        }
      }
    }
  }

  public registerExecutor(stage: BenchmarkPipelineStage, executor: BenchmarkStageExecutor): void {
    this.executors.set(stage, executor);
  }

  public async runScenarios(
    scenarios: readonly BenchmarkScenarioDefinition[] = DEFAULT_BENCHMARK_SCENARIOS,
    options: BenchmarkExecutionOptions = {},
  ): Promise<BenchmarkRunArtifact> {
    const selected = options.scenarioIds?.length
      ? scenarios.filter((s) => options.scenarioIds!.includes(s.scenarioId))
      : [...scenarios];

    if (selected.length === 0) {
      throw new Error('No matching benchmark scenarios selected for execution.');
    }

    const normalizedScenarios = selected.map((s) => {
      const concurrency = options.concurrencyOverride ?? s.concurrency;
      const warmUpCount = options.warmUpOverride ?? s.warmUpCount;
      const measuredCount = options.measuredOverride ?? s.measuredCount;
      const candidate: BenchmarkScenarioDefinition = {
        ...s,
        concurrency,
        warmUpCount,
        measuredCount,
      };
      validateBenchmarkScenario(candidate);
      return candidate;
    });

    const maxDurationMs = options.maxDurationMs ?? BENCHMARK_DEFAULT_MAX_DURATION_MS;
    const runController = new AbortController();
    const runDeadlineTimer = setTimeout(() => runController.abort(), maxDurationMs);

    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(runDeadlineTimer);
        runController.abort();
      } else {
        options.signal.addEventListener('abort', () => runController.abort(), { once: true });
      }
    }

    const firstScenario = normalizedScenarios[0]!;
    const environment = await collectBenchmarkEnvironmentMetadata({
      runId: `bench_${Date.now()}_${randomUUID().slice(0, 8)}`,
      datasetVersion: normalizedScenarios.map((s) => s.datasetVersion).join(','),
      modelConfig: firstScenario.modelConfig,
      aiConfig: this.aiConfig,
      deps: this.metadataDeps,
    });

    const results: BenchmarkScenarioResult[] = [];

    try {
      for (const scenario of normalizedScenarios) {
        const result = await this.executeSingleScenario(
          scenario,
          runController.signal,
          options.includeRawObservations ?? true,
        );
        results.push(result);
        if (runController.signal.aborted) {
          break;
        }
      }
    } finally {
      clearTimeout(runDeadlineTimer);
    }

    return {
      schemaVersion: BENCHMARK_SCHEMA_VERSION,
      environment,
      results,
    };
  }

  private async executeSingleScenario(
    scenario: BenchmarkScenarioDefinition,
    runSignal: AbortSignal,
    includeRawObservations: boolean,
  ): Promise<BenchmarkScenarioResult> {
    const executor = this.executors.get(scenario.stage);
    if (!executor) {
      throw new Error(
        `No benchmark executor registered for stage '${scenario.stage}' (scenario '${scenario.scenarioId}').`,
      );
    }

    const resourceAdapter =
      this.metadataDeps?.resourceTelemetry ??
      new LocalResourceTelemetryAdapter({
        ...this.aiConfig,
        enabled: true,
        resourceTelemetryEnabled: true,
      });
    const gpuAdapter =
      this.metadataDeps?.gpuTelemetry ??
      new NvidiaGpuTelemetryAdapter({
        ...this.aiConfig,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      });

    const observations: BenchmarkObservation[] = [];
    const failures: BenchmarkFailureDetail[] = [];
    const resourceSnapshots: BenchmarkResourceSnapshot[] = [];
    const limitations: string[] = [];

    if (scenario.generationParams?.streaming) {
      limitations.push(
        'Streaming/TTFT requires OllamaLLMAdapter.generateStream() wired into GroundedGenerationService.',
      );
    }
    if (scenario.retrievalParams?.rerankerEnabled === false) {
      limitations.push('Cross-encoder reranking is disabled (retrievalRerankerEnabled=false).');
    }

    let cleanupCompleted: boolean;
    let measuredWallMs: number;

    try {
      if (executor.prepare) {
        await executor.prepare(scenario, runSignal);
      }

      resourceSnapshots.push(await captureResourceSnapshot(resourceAdapter, gpuAdapter, runSignal));

      // 1. Warm-up phase (always sequential or bounded, excluded from summary stats)
      for (let i = 0; i < scenario.warmUpCount; i++) {
        if (runSignal.aborted) {
          break;
        }
        const obs = await this.runIteration(executor, scenario, i, true, runSignal);
        observations.push(obs);
        if (obs.status !== 'SUCCESS') {
          failures.push({
            iterationIndex: i,
            isWarmUp: true,
            status: obs.status,
            errorCategory: obs.errorCategory ?? 'EXECUTION_ERROR',
            errorCode: obs.errorCode ?? 'WARMUP_FAILED',
            sanitizedMessage: obs.sanitizedError ?? 'Warm-up iteration failed.',
          });
        }
      }

      // 2. Measured phase (bounded concurrency pool)
      const measuredStart = performance.now();
      const totalMeasured = scenario.measuredCount;
      const concurrency = Math.min(scenario.concurrency, BENCHMARK_MAX_CONCURRENCY_CEILING);
      let nextIndex = 0;

      const worker = async (): Promise<void> => {
        while (true) {
          if (runSignal.aborted) {
            return;
          }
          const currentIndex = nextIndex++;
          if (currentIndex >= totalMeasured) {
            return;
          }
          const obs = await this.runIteration(executor, scenario, currentIndex, false, runSignal);
          observations.push(obs);
          if (obs.status !== 'SUCCESS') {
            failures.push({
              iterationIndex: currentIndex,
              isWarmUp: false,
              status: obs.status,
              errorCategory: obs.errorCategory ?? 'EXECUTION_ERROR',
              errorCode: obs.errorCode ?? 'ITERATION_FAILED',
              sanitizedMessage: obs.sanitizedError ?? 'Measured iteration failed.',
            });
          }
        }
      };

      const workers = Array.from({ length: concurrency }, () => worker());
      await Promise.all(workers);
      measuredWallMs = performance.now() - measuredStart;

      resourceSnapshots.push(await captureResourceSnapshot(resourceAdapter, gpuAdapter));
    } finally {
      if (executor.cleanup) {
        try {
          await executor.cleanup(scenario);
          cleanupCompleted = true;
        } catch {
          cleanupCompleted = false;
        }
      } else {
        cleanupCompleted = true;
      }
    }

    const sortedObservations = [...observations].sort((a, b) => {
      if (a.isWarmUp !== b.isWarmUp) return a.isWarmUp ? -1 : 1;
      return a.iterationIndex - b.iterationIndex;
    });

    const summary = computeBenchmarkStatistics({
      observations: sortedObservations,
      elapsedWallMs: measuredWallMs,
      throughputUnit: scenario.stage === 'CHUNKING' ? 'corpus-runs/s' : 'requests/s',
    });

    if (summary.p99Note) {
      limitations.push(summary.p99Note);
    }

    return {
      scenario,
      scenarioFingerprint: computeScenarioFingerprint(scenario),
      summary,
      observations: includeRawObservations ? sortedObservations : [],
      failures,
      resourceSnapshots,
      measurementLimitations: limitations,
      cleanupCompleted,
    };
  }

  private async runIteration(
    executor: BenchmarkStageExecutor,
    scenario: BenchmarkScenarioDefinition,
    iterationIndex: number,
    isWarmUp: boolean,
    runSignal: AbortSignal,
  ): Promise<BenchmarkObservation> {
    const startedAtIso = new Date().toISOString();
    const iterController = new AbortController();
    let timedOut = false;

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      iterController.abort();
    }, scenario.timeoutMs);

    const onRunAbort = (): void => iterController.abort();
    if (runSignal.aborted) {
      iterController.abort();
    } else {
      runSignal.addEventListener('abort', onRunAbort, { once: true });
    }

    const start = performance.now();
    try {
      if (iterController.signal.aborted) {
        throw new Error('Cancelled before execution');
      }
      const output = await executor.executeIteration({
        scenario,
        iterationIndex,
        isWarmUp,
        signal: iterController.signal,
      });
      const durationMs = Number((performance.now() - start).toFixed(2));
      return {
        iterationIndex,
        isWarmUp,
        status: 'SUCCESS',
        startedAtIso,
        durationMs,
        stageDurationsMs: output.stageDurationsMs,
        promptTokens: output.promptTokens,
        completionTokens: output.completionTokens,
        retrievedChunkCount: output.retrievedChunkCount,
        includedChunkCount: output.includedChunkCount,
        grounded: output.grounded,
      };
    } catch (error: unknown) {
      const durationMs = Number((performance.now() - start).toFixed(2));
      const cancelled = runSignal.aborted && !timedOut;
      const failure = sanitizeFailure(error, cancelled, timedOut);
      return {
        iterationIndex,
        isWarmUp,
        status: failure.status,
        startedAtIso,
        durationMs,
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        sanitizedError: failure.sanitizedMessage,
      };
    } finally {
      clearTimeout(timeoutHandle);
      runSignal.removeEventListener('abort', onRunAbort);
    }
  }
}
