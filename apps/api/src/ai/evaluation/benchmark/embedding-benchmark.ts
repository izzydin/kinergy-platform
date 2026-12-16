import {
  BenchmarkAggregateStatistics,
  IBenchmarkEnvironmentProvider,
  IEmbeddingProviderPort,
  IQueryEmbeddingUseCase,
  IResourceMonitorPort,
  PerformanceBenchmarkAdapter,
  PerformanceBenchmarkDefinition,
  PerformanceBenchmarkResult,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { DeterministicBpeTokenizerAdapter } from '../../adapters/tokenizers/deterministic-bpe-tokenizer.adapter';

export const EMBEDDING_BENCHMARK_INPUT_SET_VERSION = '1.0.0' as const;

export interface EmbeddingBenchmarkInputItem {
  readonly inputId: string;
  readonly lengthClass: 'SHORT' | 'MEDIUM' | 'LONG';
  readonly language: 'es' | 'en';
  readonly text: string;
  readonly charLength: number;
  readonly tokenCount: number;
}

const tokenizer = new DeterministicBpeTokenizerAdapter();

function buildInputItem(
  inputId: string,
  lengthClass: 'SHORT' | 'MEDIUM' | 'LONG',
  language: 'es' | 'en',
  text: string,
): EmbeddingBenchmarkInputItem {
  return {
    inputId,
    lengthClass,
    language,
    text,
    charLength: text.length,
    tokenCount: tokenizer.countTokens(text),
  };
}

/**
 * Fixed, versioned synthetic benchmark input corpus for BGE-M3 embedding benchmarks.
 */
export const EMBEDDING_BENCHMARK_CORPUS_V1: readonly EmbeddingBenchmarkInputItem[] = [
  buildInputItem('emb-01', 'SHORT', 'es', '¿Cuál es el arancel de evaluación kinésica funcional?'),
  buildInputItem(
    'emb-02',
    'SHORT',
    'en',
    'What is the cancellation policy for monthly gym memberships?',
  ),
  buildInputItem(
    'emb-03',
    'SHORT',
    'es',
    'Requisitos para alta médica en rehabilitación de rodilla.',
  ),
  buildInputItem('emb-04', 'SHORT', 'en', 'Maximum capacity for group strength training sessions.'),
  buildInputItem(
    'emb-05',
    'MEDIUM',
    'es',
    'Considerando las políticas vigentes de socios y el protocolo de alta clínica en kinesiología, ¿qué evaluaciones funcionales deben registrarse antes de finalizar un ciclo de sesiones?',
  ),
  buildInputItem(
    'emb-06',
    'MEDIUM',
    'en',
    'Describe the standard warm-up progression, load monitoring thresholds, and pain scale criteria required before advancing a patient to plyometric exercises.',
  ),
  buildInputItem(
    'emb-07',
    'MEDIUM',
    'es',
    '¿Qué documentación administrativa, consentimiento informado y autorización de cobertura médica se exigen al ingresar un paciente postoperatorio de ligamento cruzado anterior?',
  ),
  buildInputItem(
    'emb-08',
    'MEDIUM',
    'en',
    'Explain how force plate telemetry readings and rate of force development metrics are archived and validated during weekly athletic performance assessments.',
  ),
  buildInputItem(
    'emb-09',
    'LONG',
    'es',
    'En el marco del reglamento clínico y operativo de Kinergy, detalle paso a paso el procedimiento para gestionar una reprogramación de turno por lesión aguda, incluyendo los plazos mínimos de aviso sin penalidad arancelaria, la notificación al kinesiólogo tratante, la actualización de la historia clínica funcional, y los criterios objetivos para autorizar el reintegro seguro a sala de musculación.',
  ),
  buildInputItem(
    'emb-10',
    'LONG',
    'en',
    'Provide a comprehensive summary of facility safety protocols for high-load eccentric rehabilitation exercises, covering equipment calibration checks, spotter requirements, contraindications for acute inflammation, documentation of adverse events in the clinical log, and escalation paths when a patient reports sharp joint pain during resistance testing.',
  ),
];

export interface EmbeddingBenchmarkRunResult {
  readonly workloadType: 'SINGLE_QUERY' | 'BATCH_EMBEDDING';
  readonly inputSetVersion: string;
  readonly batchSize: number;
  readonly benchmarkResult: PerformanceBenchmarkResult;
  readonly steadyStateStats: BenchmarkAggregateStatistics | null;
  readonly coldStartWarmUpDurationsMs: readonly number[];
  readonly effectivePerItemLatencyMs: number | null;
  readonly itemsPerSecond: number;
}

export interface RunSingleQueryEmbeddingBenchmarkParams {
  readonly queryEmbeddingUseCase: IQueryEmbeddingUseCase;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly inputs?: readonly EmbeddingBenchmarkInputItem[];
  readonly warmUpIterations?: number;
  readonly measuredIterations?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly modelName?: string;
  readonly providerName?: string;
  readonly signal?: AbortSignal;
}

export interface RunBatchEmbeddingBenchmarkParams {
  readonly embeddingProvider: IEmbeddingProviderPort;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly inputs?: readonly EmbeddingBenchmarkInputItem[];
  readonly batchSize?: number;
  readonly warmUpIterations?: number;
  readonly measuredIterations?: number;
  readonly timeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly modelName?: string;
  readonly providerName?: string;
  readonly signal?: AbortSignal;
}

/**
 * Executes a controlled single-query embedding benchmark through IQueryEmbeddingUseCase.
 * Separates warm-up/cold-start durations from steady-state percentiles.
 */
export async function runSingleQueryEmbeddingBenchmark(
  params: RunSingleQueryEmbeddingBenchmarkParams,
): Promise<EmbeddingBenchmarkRunResult> {
  const inputs = params.inputs ?? EMBEDDING_BENCHMARK_CORPUS_V1;
  if (inputs.length === 0) {
    throw new Error('Embedding benchmark requires at least one input item.');
  }

  const warmUpIterations = params.warmUpIterations ?? 2;
  const measuredIterations = params.measuredIterations ?? 20;
  const concurrency = params.concurrency ?? 1;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.requestTimeoutMs;
  const modelName = params.modelName ?? DEFAULT_AI_CONFIG.embeddingModel;
  const providerName = params.providerName ?? 'ollama';

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: 'ai-12.5.4-single-query-embedding',
    category: 'COMPONENT_EMBEDDING',
    version: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
    description: `Single-query embedding benchmark (${modelName}) via IQueryEmbeddingUseCase.`,
    executionMode: 'COMPONENT_ONLY',
    warmUpPolicy: { warmUpIterations, excludeFromAggregation: true },
    measuredIterations,
    concurrency,
    maxConcurrencyCeiling: 4,
    requestPattern: concurrency > 1 ? 'BOUNDED_CONCURRENT' : 'SEQUENTIAL',
    timeoutPolicy: {
      iterationTimeoutMs: timeoutMs,
      runTimeoutMs: Math.max(timeoutMs * (measuredIterations + warmUpIterations), 30_000),
    },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
    embeddingConfig: {
      provider: providerName,
      model: modelName,
      dimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
      batchSize: 1,
    },
    customConfig: {
      inputSetVersion: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
      inputCount: inputs.length,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    { queryEmbedding: params.queryEmbeddingUseCase },
    params.environmentProvider,
    params.resourceMonitor,
  );

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `emb_single_${Date.now()}`,
    correlationId: params.correlationId ?? `corr_emb_single_${Date.now()}`,
    signal: params.signal,
    executeIteration: async ({ iterationIndex, signal }) => {
      const item = inputs[iterationIndex % inputs.length]!;
      const res = await adapter.runEmbeddingIteration({
        query: item.text,
        expectedDimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
        timeoutMs,
        signal,
      });
      return {
        stageMetadata: {
          inputId: item.inputId,
          lengthClass: item.lengthClass,
          charLength: item.charLength,
          tokenCount: item.tokenCount,
          dimensions: res.dimensions,
          modelIdentifier: res.modelIdentifier,
        },
      };
    },
  });

  const measurementKey = 'component_embedding.duration_ms';
  const steadyStateStats = benchmarkResult.aggregates[measurementKey] ?? null;
  const coldStartWarmUpDurationsMs = benchmarkResult.samples
    .filter((s) => s.measurementName === measurementKey && s.isWarmUp && s.success)
    .map((s) => s.duration);

  return {
    workloadType: 'SINGLE_QUERY',
    inputSetVersion: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
    batchSize: 1,
    benchmarkResult,
    steadyStateStats,
    coldStartWarmUpDurationsMs,
    effectivePerItemLatencyMs: steadyStateStats?.mean ?? null,
    itemsPerSecond: benchmarkResult.throughput.requestsPerSecond,
  };
}

/**
 * Executes a controlled batch embedding benchmark through IEmbeddingProviderPort.generateBatchEmbeddings().
 * Computes both batch-level request latency and effective per-item latency / items-per-second.
 */
export async function runBatchEmbeddingBenchmark(
  params: RunBatchEmbeddingBenchmarkParams,
): Promise<EmbeddingBenchmarkRunResult> {
  const inputs = params.inputs ?? EMBEDDING_BENCHMARK_CORPUS_V1;
  if (inputs.length === 0) {
    throw new Error('Batch embedding benchmark requires at least one input item.');
  }

  const batchSize = params.batchSize ?? DEFAULT_AI_CONFIG.embeddingBatchSize;
  const warmUpIterations = params.warmUpIterations ?? 1;
  const measuredIterations = params.measuredIterations ?? 10;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.requestTimeoutMs;
  const modelName = params.modelName ?? DEFAULT_AI_CONFIG.embeddingModel;
  const providerName = params.providerName ?? 'ollama';

  const batchItems: EmbeddingBenchmarkInputItem[] = Array.from(
    { length: batchSize },
    (_, idx) => inputs[idx % inputs.length]!,
  );
  const batchTexts = batchItems.map((i) => i.text);
  const totalBatchTokens = batchItems.reduce((acc, i) => acc + i.tokenCount, 0);

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: `ai-12.5.4-batch-embedding-b${batchSize}`,
    category: 'COMPONENT_EMBEDDING',
    version: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
    description: `Batch embedding benchmark (batchSize=${batchSize}, ${modelName}) via IEmbeddingProviderPort.`,
    executionMode: 'COMPONENT_ONLY',
    warmUpPolicy: { warmUpIterations, excludeFromAggregation: true },
    measuredIterations,
    concurrency: 1,
    maxConcurrencyCeiling: 2,
    requestPattern: 'SEQUENTIAL',
    timeoutPolicy: {
      iterationTimeoutMs: timeoutMs,
      runTimeoutMs: Math.max(timeoutMs * (measuredIterations + warmUpIterations), 30_000),
    },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
    embeddingConfig: {
      provider: providerName,
      model: modelName,
      dimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
      batchSize,
    },
    customConfig: {
      inputSetVersion: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
      batchSize,
      totalBatchTokens,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    {},
    params.environmentProvider,
    params.resourceMonitor,
  );

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `emb_batch_${batchSize}_${Date.now()}`,
    correlationId: params.correlationId ?? `corr_emb_batch_${batchSize}_${Date.now()}`,
    signal: params.signal,
    executeIteration: async ({ signal }) => {
      const vectors = await params.embeddingProvider.generateBatchEmbeddings(batchTexts, {
        timeoutMs,
        signal,
      });
      return {
        stageMetadata: {
          batchSize,
          returnedVectors: vectors.length,
          dimensions: vectors[0]?.length ?? 0,
          totalBatchTokens,
        },
      };
    },
  });

  const measurementKey = 'component_embedding.duration_ms';
  const steadyStateStats = benchmarkResult.aggregates[measurementKey] ?? null;
  const coldStartWarmUpDurationsMs = benchmarkResult.samples
    .filter((s) => s.measurementName === measurementKey && s.isWarmUp && s.success)
    .map((s) => s.duration);

  const effectivePerItemLatencyMs =
    steadyStateStats?.mean !== null && steadyStateStats?.mean !== undefined && batchSize > 0
      ? Number((steadyStateStats.mean / batchSize).toFixed(3))
      : null;

  const completedItems = benchmarkResult.execution.completedIterations * batchSize;
  const windowMs = benchmarkResult.throughput.measurementWindowMs;
  const itemsPerSecond = windowMs > 0 ? Number(((completedItems / windowMs) * 1000).toFixed(4)) : 0;

  return {
    workloadType: 'BATCH_EMBEDDING',
    inputSetVersion: EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
    batchSize,
    benchmarkResult,
    steadyStateStats,
    coldStartWarmUpDurationsMs,
    effectivePerItemLatencyMs,
    itemsPerSecond,
  };
}
