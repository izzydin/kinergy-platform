import { createHash } from 'crypto';
import {
  BenchmarkAggregateStatistics,
  ControlledContextFixture,
  EvaluationLanguage,
  GenerationEvaluationAdapter,
  IBenchmarkEnvironmentProvider,
  ILLMProviderPort,
  IResourceMonitorPort,
  OptionalMeasurement,
  PerformanceBenchmarkAdapter,
  PerformanceBenchmarkDefinition,
  PerformanceBenchmarkResult,
  PerformanceBenchmarkStageOutput,
  RetrievalAuthContext,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';

export const GENERATION_BENCHMARK_CORPUS_VERSION = '1.0.0' as const;

export interface GenerationBenchmarkCase {
  readonly caseId: string;
  readonly language: EvaluationLanguage;
  readonly lengthClass: 'SHORT' | 'LONG';
  readonly expectedResponseClass: 'SHORT' | 'LONG' | 'ABSTENTION';
  readonly query: string;
  readonly controlledContext: ControlledContextFixture;
}

export const GENERATION_BENCHMARK_CASES_V1: readonly GenerationBenchmarkCase[] = [
  {
    caseId: 'gen-bench-01-short-es',
    language: 'es',
    lengthClass: 'SHORT',
    expectedResponseClass: 'SHORT',
    query: '¿Cuál es el arancel de la evaluación kinésica funcional?',
    controlledContext: {
      chunks: [
        {
          chunkKey: '00000000-0000-4000-8000-000000000101',
          documentKey: '11111111-1111-4000-8000-000000000101',
          documentTitle: 'aranceles_y_dosificacion.docx',
          revisionNumber: 1,
          pageNumber: 1,
          content:
            'Arancel vigente: Evaluación Kinésica Funcional (código KYN-EV-01) tiene un valor de $35.000 CLP por sesión de 45 minutos.',
        },
      ],
    },
  },
  {
    caseId: 'gen-bench-02-short-en',
    language: 'en',
    lengthClass: 'SHORT',
    expectedResponseClass: 'SHORT',
    query: 'What is the minimum notice period to reschedule a session without penalty?',
    controlledContext: {
      chunks: [
        {
          chunkKey: '00000000-0000-4000-8000-000000000102',
          documentKey: '11111111-1111-4000-8000-000000000102',
          documentTitle: 'operating_standard_en.pdf',
          revisionNumber: 1,
          pageNumber: 2,
          content:
            'Rescheduling Policy: Clients must notify the front desk at least 12 hours prior to the scheduled appointment to reschedule without penalty.',
        },
      ],
    },
  },
  {
    caseId: 'gen-bench-03-long-es',
    language: 'es',
    lengthClass: 'LONG',
    expectedResponseClass: 'LONG',
    query:
      'Considerando el reglamento clínico y el protocolo de alta de rehabilitación, enumere las condiciones clínicas y administrativas obligatorias antes de otorgar el alta definitiva.',
    controlledContext: {
      chunks: [
        {
          chunkKey: '00000000-0000-4000-8000-000000000103',
          documentKey: '11111111-1111-4000-8000-000000000103',
          documentTitle: 'protocolo_alta_rehabilitacion.pdf',
          revisionNumber: 1,
          pageNumber: 3,
          content:
            'Condiciones Clínicas de Alta: (1) Rango articular simétrico mayor o igual al 90% respecto al lado contralateral; (2) Ausencia de dolor agudo (EVA <= 2/10) durante pruebas de carga funcional; (3) Índice de simetría de fuerza >= 85% en dinamometría isocinética o de mano.',
        },
        {
          chunkKey: '00000000-0000-4000-8000-000000000104',
          documentKey: '11111111-1111-4000-8000-000000000104',
          documentTitle: 'manual_politicas_socios.docx',
          revisionNumber: 1,
          pageNumber: 5,
          content:
            'Condiciones Administrativas de Alta: (1) Registro completo de la evolución final en ficha clínica; (2) Entrega del plan de mantención domiciliario firmado; (3) Cierre administrativo de órdenes médicas y verificación de sesiones sin saldo pendiente.',
        },
      ],
    },
  },
  {
    caseId: 'gen-bench-04-abstention-es',
    language: 'es',
    lengthClass: 'SHORT',
    expectedResponseClass: 'ABSTENTION',
    query: '¿Cómo configurar un clúster de Kubernetes con Helm en AWS EKS?',
    controlledContext: {
      chunks: [
        {
          chunkKey: '00000000-0000-4000-8000-000000000105',
          documentKey: '11111111-1111-4000-8000-000000000105',
          documentTitle: 'reglamento_clinico_es.pdf',
          revisionNumber: 1,
          pageNumber: 1,
          content:
            'El horario de atención clínica en sala de kinesiología es de lunes a viernes de 08:00 a 20:00 horas.',
        },
      ],
    },
  },
];

export interface GenerationTokenThroughputSummary {
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly meanInputTokens: number | null;
  readonly meanOutputTokens: number | null;
  /**
   * Computed strictly as totalOutputTokens / (sumOfSuccessfulGenerationDurationsMs / 1000).
   * Represents application-level end-to-end generation throughput, not Ollama internal eval_duration.
   */
  readonly applicationOutputTokensPerSec: number | null;
  readonly formula: string;
}

export interface GroundedGenerationBenchmarkResult {
  readonly workloadType: 'GROUNDED_NON_STREAMING';
  readonly corpusVersion: string;
  readonly promptContextFingerprint: string;
  readonly benchmarkResult: PerformanceBenchmarkResult;
  readonly totalLatencyStats: BenchmarkAggregateStatistics | null;
  readonly ttftAvailability: OptionalMeasurement<number>;
  readonly coldStartWarmUpDurationsMs: readonly number[];
  readonly tokenSummary: GenerationTokenThroughputSummary;
  readonly outcomes: {
    readonly answers: number;
    readonly abstentions: number;
    readonly emptyResponses: number;
    readonly failures: number;
  };
  readonly maxTruncatedChunksObserved: number;
}

export interface StreamingTTFTBenchmarkResult {
  readonly workloadType: 'PROVIDER_STREAMING_TTFT';
  readonly corpusVersion: string;
  readonly benchmarkResult: PerformanceBenchmarkResult;
  readonly ttftStats: BenchmarkAggregateStatistics | null;
  readonly totalStreamStats: BenchmarkAggregateStatistics | null;
  readonly coldStartWarmUpTtftMs: readonly number[];
}

export interface RunGroundedGenerationBenchmarkParams {
  readonly generationAdapter: GenerationEvaluationAdapter;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly cases?: readonly GenerationBenchmarkCase[];
  readonly authContext?: RetrievalAuthContext;
  readonly modelName?: string;
  readonly providerName?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly warmUpIterations?: number;
  readonly measuredIterations?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
}

const DEFAULT_EVAL_AUTH_CONTEXT: RetrievalAuthContext = {
  tenantId: 'tenant-kinergy-main',
  userId: 'benchmark-runner',
  roles: ['ADMIN'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

/**
 * Benchmarks grounded generation via GenerationEvaluationAdapter (non-streaming production path).
 * Explicitly marks application-level TTFT unavailable and avoids retrieval/conversation persistence.
 */
export async function runGroundedGenerationBenchmark(
  params: RunGroundedGenerationBenchmarkParams,
): Promise<GroundedGenerationBenchmarkResult> {
  const cases = params.cases ?? GENERATION_BENCHMARK_CASES_V1;
  if (cases.length === 0) {
    throw new Error('Generation benchmark requires at least one case.');
  }

  const modelName = params.modelName ?? DEFAULT_AI_CONFIG.chatModel;
  const providerName = params.providerName ?? 'ollama';
  const temperature = params.temperature ?? 0.2;
  const maxTokens = params.maxTokens ?? 256;
  const warmUpIterations = params.warmUpIterations ?? 1;
  const measuredIterations = params.measuredIterations ?? 8;
  const concurrency = params.concurrency ?? 1;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.generationTimeoutMs;
  const authContext = params.authContext ?? DEFAULT_EVAL_AUTH_CONTEXT;

  const promptContextFingerprint = createHash('sha256')
    .update(JSON.stringify({ cases, temperature, maxTokens, modelName }))
    .digest('hex')
    .slice(0, 16);

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: 'ai-12.5.6-grounded-generation',
    category: 'GENERATION',
    version: GENERATION_BENCHMARK_CORPUS_VERSION,
    description: `Grounded generation benchmark (${modelName}, non-streaming JSON) via GenerationEvaluationAdapter.`,
    executionMode: 'GENERATION_ONLY',
    warmUpPolicy: { warmUpIterations, excludeFromAggregation: true },
    measuredIterations,
    concurrency,
    maxConcurrencyCeiling: 2,
    requestPattern: concurrency > 1 ? 'BOUNDED_CONCURRENT' : 'SEQUENTIAL',
    timeoutPolicy: {
      iterationTimeoutMs: timeoutMs,
      runTimeoutMs: Math.max(timeoutMs * (measuredIterations + warmUpIterations), 60_000),
    },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
    generationConfig: {
      provider: providerName,
      model: modelName,
      temperature,
      maxTokens,
      contextWindow: DEFAULT_AI_CONFIG.chatContextWindow,
      streaming: false,
    },
    customConfig: {
      corpusVersion: GENERATION_BENCHMARK_CORPUS_VERSION,
      promptContextFingerprint,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    {},
    params.environmentProvider,
    params.resourceMonitor,
  );

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let successfulGenCount = 0;
  let sumGenDurationMs = 0;
  let answers = 0;
  let abstentions = 0;
  let emptyResponses = 0;
  let failures = 0;
  let maxTruncatedChunksObserved = 0;

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `gen_grounded_${Date.now()}`,
    correlationId: params.correlationId ?? `corr_gen_grounded_${Date.now()}`,
    signal: params.signal,
    executeIteration: async ({
      iterationIndex,
      isWarmUp,
      signal,
    }): Promise<PerformanceBenchmarkStageOutput> => {
      const c = cases[iterationIndex % cases.length]!;
      const outcome = await params.generationAdapter.executeEvaluationGeneration({
        caseId: c.caseId,
        query: c.query,
        language: c.language,
        category: 'gym_operations',
        expectedFacts: [],
        requiredClaims: [],
        prohibitedClaims: [],
        expectedSources: [],
        answerability:
          c.expectedResponseClass === 'ABSTENTION'
            ? {
                status: 'unanswerable',
                abstentionExpected: true,
                expectedAbstentionReason: 'OUT_OF_DOMAIN',
              }
            : { status: 'answerable', abstentionExpected: false },
        controlledContext: c.controlledContext,
        config: { temperature, maxTokens },
        authContext,
        executionMetadata: {
          runId: params.runId ?? 'gen-bench',
          correlationId: params.correlationId ?? 'corr-gen-bench',
          requestId: `req-${iterationIndex}`,
        },
        signal,
      });

      if (!outcome.ok) {
        if (!isWarmUp) failures += 1;
        throw new Error(`${outcome.status}: ${outcome.error.message}`);
      }

      if (!isWarmUp) {
        successfulGenCount += 1;
        sumGenDurationMs += outcome.result.totalDurationMs;
        if (outcome.result.inputTokens.available) {
          totalInputTokens += outcome.result.inputTokens.value;
        }
        if (outcome.result.outputTokens.available) {
          totalOutputTokens += outcome.result.outputTokens.value;
        }
        maxTruncatedChunksObserved = Math.max(
          maxTruncatedChunksObserved,
          outcome.contextSnapshot.truncatedChunkCount,
        );
        if (outcome.status === 'SUCCESS_ANSWER') answers += 1;
        else if (outcome.status === 'SUCCESS_ABSTENTION') abstentions += 1;
        else if (outcome.status === 'SUCCESS_EMPTY_RESPONSE') emptyResponses += 1;
      }

      return {
        stageMetadata: {
          caseId: c.caseId,
          outcomeStatus: outcome.status,
          grounded: outcome.result.grounded,
          inputTokens: outcome.result.inputTokens.available ? outcome.result.inputTokens.value : 0,
          outputTokens: outcome.result.outputTokens.available
            ? outcome.result.outputTokens.value
            : 0,
          contextTokens: outcome.contextSnapshot.tokenUsage.totalContextTokens,
          truncatedChunks: outcome.contextSnapshot.truncatedChunkCount,
        },
        subMeasurements: [
          {
            measurementName: 'generation.llm_call.duration_ms',
            durationMs: outcome.result.totalDurationMs,
          },
        ],
      };
    },
  });

  const coldStartWarmUpDurationsMs = benchmarkResult.samples
    .filter((s) => s.measurementName === 'generation.duration_ms' && s.isWarmUp && s.success)
    .map((s) => s.duration);

  const applicationOutputTokensPerSec =
    sumGenDurationMs > 0 && totalOutputTokens > 0
      ? Number((totalOutputTokens / (sumGenDurationMs / 1000)).toFixed(2))
      : null;

  return {
    workloadType: 'GROUNDED_NON_STREAMING',
    corpusVersion: GENERATION_BENCHMARK_CORPUS_VERSION,
    promptContextFingerprint,
    benchmarkResult,
    totalLatencyStats: benchmarkResult.aggregates['generation.duration_ms'] ?? null,
    ttftAvailability: { available: false, reason: 'NON_STREAMING_MODE' },
    coldStartWarmUpDurationsMs,
    tokenSummary: {
      totalInputTokens,
      totalOutputTokens,
      meanInputTokens:
        successfulGenCount > 0 ? Number((totalInputTokens / successfulGenCount).toFixed(2)) : null,
      meanOutputTokens:
        successfulGenCount > 0 ? Number((totalOutputTokens / successfulGenCount).toFixed(2)) : null,
      applicationOutputTokensPerSec,
      formula: 'totalOutputTokens / (sumOfMeasuredGenerationDurationMs / 1000)',
    },
    outcomes: {
      answers,
      abstentions,
      emptyResponses,
      failures,
    },
    maxTruncatedChunksObserved,
  };
}

/**
 * Benchmarks application-level TTFT and total stream latency directly via ILLMProviderPort.generateStream().
 * Explicitly labeled as raw provider streaming (bypasses GroundedGenerationService JSON validation).
 */
export async function runStreamingTTFTBenchmark(params: {
  readonly llmProvider: ILLMProviderPort;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly cases?: readonly GenerationBenchmarkCase[];
  readonly modelName?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly warmUpIterations?: number;
  readonly measuredIterations?: number;
  readonly timeoutMs?: number;
  readonly resourceSamplingEnabled?: boolean;
  readonly resourceSampleIntervalMs?: number;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
}): Promise<StreamingTTFTBenchmarkResult> {
  const cases = params.cases ?? GENERATION_BENCHMARK_CASES_V1;
  const modelName = params.modelName ?? DEFAULT_AI_CONFIG.chatModel;
  const temperature = params.temperature ?? 0.2;
  const maxTokens = params.maxTokens ?? 128;
  const warmUpIterations = params.warmUpIterations ?? 1;
  const measuredIterations = params.measuredIterations ?? 5;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.generationTimeoutMs;

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: 'ai-12.5.6-provider-streaming-ttft',
    category: 'GENERATION',
    version: GENERATION_BENCHMARK_CORPUS_VERSION,
    description: `Raw provider streaming TTFT benchmark (${modelName}) via ILLMProviderPort.generateStream().`,
    executionMode: 'COMPONENT_ONLY',
    warmUpPolicy: { warmUpIterations, excludeFromAggregation: true },
    measuredIterations,
    concurrency: 1,
    maxConcurrencyCeiling: 1,
    requestPattern: 'SEQUENTIAL',
    timeoutPolicy: {
      iterationTimeoutMs: timeoutMs,
      runTimeoutMs: Math.max(timeoutMs * (measuredIterations + warmUpIterations), 60_000),
    },
    samplingConfig: {
      resourceSamplingEnabled: params.resourceSamplingEnabled ?? true,
      resourceSampleIntervalMs: params.resourceSampleIntervalMs ?? 250,
    },
    generationConfig: {
      provider: 'ollama',
      model: modelName,
      temperature,
      maxTokens,
      contextWindow: DEFAULT_AI_CONFIG.chatContextWindow,
      streaming: true,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    {},
    params.environmentProvider,
    params.resourceMonitor,
  );

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `gen_stream_${Date.now()}`,
    correlationId: params.correlationId ?? `corr_gen_stream_${Date.now()}`,
    signal: params.signal,
    executeIteration: async ({
      iterationIndex,
      signal,
    }): Promise<PerformanceBenchmarkStageOutput> => {
      const c = cases[iterationIndex % cases.length]!;
      const prompt = `${c.controlledContext.chunks.map((ch) => ch.content).join('\n')}\n\nQuestion: ${c.query}`;
      const streamStart = performance.now();
      let ttftMs: number | null = null;
      let chunkCount = 0;

      for await (const chunk of params.llmProvider.generateStream(prompt, {
        temperature,
        maxTokens,
        signal,
      })) {
        if (chunk.length > 0) {
          if (ttftMs === null) {
            ttftMs = Number((performance.now() - streamStart).toFixed(3));
          }
          chunkCount += 1;
        }
      }

      if (ttftMs === null) {
        throw new Error('STREAM_INTERRUPTED_OR_EMPTY_BEFORE_FIRST_TOKEN');
      }

      return {
        stageMetadata: { caseId: c.caseId, chunkCount },
        subMeasurements: [{ measurementName: 'generation.ttft_ms', durationMs: ttftMs }],
      };
    },
  });

  const coldStartWarmUpTtftMs = benchmarkResult.samples
    .filter((s) => s.measurementName === 'generation.ttft_ms' && s.isWarmUp && s.success)
    .map((s) => s.duration);

  return {
    workloadType: 'PROVIDER_STREAMING_TTFT',
    corpusVersion: GENERATION_BENCHMARK_CORPUS_VERSION,
    benchmarkResult,
    ttftStats: benchmarkResult.aggregates['generation.ttft_ms'] ?? null,
    totalStreamStats: benchmarkResult.aggregates['generation.duration_ms'] ?? null,
    coldStartWarmUpTtftMs,
  };
}
