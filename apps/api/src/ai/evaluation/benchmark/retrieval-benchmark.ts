import { createHash } from 'crypto';
import {
  BenchmarkAggregateStatistics,
  ChunkId,
  IBenchmarkEnvironmentProvider,
  IResourceMonitorPort,
  ISemanticSearchUseCase,
  OptionalMeasurement,
  PerformanceBenchmarkAdapter,
  PerformanceBenchmarkDefinition,
  PerformanceBenchmarkResult,
  PerformanceBenchmarkStageOutput,
  ReciprocalRankFusion,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  computeLinearPercentile,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { SYNTHETIC_BENCHMARK_QUERIES, SyntheticBenchmarkQuery } from './benchmark-scenarios';

export const RETRIEVAL_BENCHMARK_QUERY_SET_VERSION = '1.0.0' as const;

export const RETRIEVAL_BENCHMARK_QUERIES_V1: readonly SyntheticBenchmarkQuery[] =
  SYNTHETIC_BENCHMARK_QUERIES;

export type RetrievalBenchmarkStrategy =
  'SEMANTIC' | 'KEYWORD' | 'HYBRID' | 'RRF_FUSION' | 'HYBRID_RERANKED';

export interface RetrievalResultCountDistribution {
  readonly sampleCount: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly mean: number | null;
  readonly p50: number | null;
}

export interface RetrievalBenchmarkStageBreakdown {
  readonly embedding: OptionalMeasurement<BenchmarkAggregateStatistics>;
  readonly semanticSearch: OptionalMeasurement<BenchmarkAggregateStatistics>;
  readonly lexicalSearch: OptionalMeasurement<BenchmarkAggregateStatistics>;
  readonly fusion: OptionalMeasurement<BenchmarkAggregateStatistics>;
  readonly reranking: OptionalMeasurement<BenchmarkAggregateStatistics>;
  readonly total: OptionalMeasurement<BenchmarkAggregateStatistics>;
}

export interface RetrievalBenchmarkRunResult {
  readonly executable: boolean;
  readonly unavailabilityReason?: string;
  readonly strategy: RetrievalBenchmarkStrategy;
  readonly querySetVersion: string;
  readonly configFingerprint: string;
  readonly benchmarkResult: PerformanceBenchmarkResult | null;
  readonly stageBreakdown: RetrievalBenchmarkStageBreakdown | null;
  readonly resultCountDistribution: RetrievalResultCountDistribution | null;
}

export interface RunRetrievalStrategyBenchmarkParams {
  readonly strategy: RetrievalBenchmarkStrategy;
  readonly semanticSearchUseCase?: ISemanticSearchUseCase;
  readonly authContext?: RetrievalAuthContext;
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly resourceMonitor?: IResourceMonitorPort;
  readonly queries?: readonly SyntheticBenchmarkQuery[];
  readonly topK?: number;
  readonly minSimilarity?: number;
  readonly rrfConstant?: number;
  readonly semanticCandidateLimit?: number;
  readonly lexicalCandidateLimit?: number;
  readonly rerankerEnabled?: boolean;
  readonly rerankerProvider?: string;
  readonly rerankerModel?: string;
  readonly datasetVersion?: string;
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

function buildSyntheticFusionCandidates(prefix: string, count: number): RetrievedChunk[] {
  const out: RetrievedChunk[] = [];
  for (let i = 0; i < count; i++) {
    const score = Math.max(0.3, Number((0.95 - i * 0.025).toFixed(3)));
    const sharedIdx = i % 2 === 0 ? i : count + i;
    out.push(
      RetrievedChunk.create({
        id: `${prefix}-vec-${sharedIdx}`,
        chunkId: ChunkId.create(
          `00000000-0000-4000-8000-${String(sharedIdx + 1).padStart(12, '0')}`,
        ),
        documentId: '11111111-1111-4000-8000-000000000001',
        documentVersionId: '22222222-2222-4000-8000-000000000001',
        indexGenerationId: '33333333-3333-4000-8000-000000000001',
        content: `Candidate chunk ${sharedIdx} for isolated RRF fusion benchmark.`,
        tokenCount: 16,
        similarity: SimilarityScore.create(score),
        distance: Number((1 - score).toFixed(3)),
        provenance: RetrievalProvenance.create({
          documentTitle: 'RRF Benchmark Synthetic Doc',
          documentVersionNumber: 1,
          originalFileName: 'rrf_synth.md',
          mimeType: 'text/markdown',
          chunkSequence: sharedIdx,
          language: 'es',
        }),
      }),
    );
  }
  return out;
}

function computeResultCountDistribution(
  counts: readonly number[],
): RetrievalResultCountDistribution {
  if (counts.length === 0) {
    return { sampleCount: 0, min: null, max: null, mean: null, p50: null };
  }
  const sorted = [...counts].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    sampleCount: sorted.length,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    mean: Number((sum / sorted.length).toFixed(2)),
    p50: computeLinearPercentile(sorted, 50),
  };
}

function computeConfigFingerprint(params: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16);
}

function unavailableStage(reason: string): OptionalMeasurement<BenchmarkAggregateStatistics> {
  return { available: false, reason };
}

/**
 * Executes an independent retrieval performance benchmark for a single strategy:
 * - SEMANTIC, KEYWORD, HYBRID via ISemanticSearchUseCase
 * - RRF_FUSION via isolated ReciprocalRankFusion.fuse()
 * - HYBRID_RERANKED only when a non-mock reranker is enabled
 */
export async function runRetrievalStrategyBenchmark(
  params: RunRetrievalStrategyBenchmarkParams,
): Promise<RetrievalBenchmarkRunResult> {
  const supportedStrategies: readonly RetrievalBenchmarkStrategy[] = [
    'SEMANTIC',
    'KEYWORD',
    'HYBRID',
    'RRF_FUSION',
    'HYBRID_RERANKED',
  ];
  if (!supportedStrategies.includes(params.strategy)) {
    throw new Error(`Unsupported retrieval benchmark strategy: '${String(params.strategy)}'.`);
  }

  const queries = params.queries ?? RETRIEVAL_BENCHMARK_QUERIES_V1;
  if (queries.length === 0) {
    throw new Error('Retrieval benchmark requires at least one query.');
  }

  const topK = params.topK ?? DEFAULT_AI_CONFIG.retrievalDefaultTopK;
  const minSimilarity = params.minSimilarity ?? DEFAULT_AI_CONFIG.retrievalSimilarityThreshold;
  const rrfConstant = params.rrfConstant ?? DEFAULT_AI_CONFIG.retrievalRrfConstant;
  const semanticCandidateLimit =
    params.semanticCandidateLimit ?? DEFAULT_AI_CONFIG.retrievalSemanticCandidateLimit;
  const lexicalCandidateLimit =
    params.lexicalCandidateLimit ?? DEFAULT_AI_CONFIG.retrievalKeywordCandidateLimit;
  const rerankerEnabled = params.rerankerEnabled ?? DEFAULT_AI_CONFIG.retrievalRerankerEnabled;
  const rerankerProvider = params.rerankerProvider ?? DEFAULT_AI_CONFIG.retrievalRerankerProvider;
  const rerankerModel = params.rerankerModel ?? DEFAULT_AI_CONFIG.retrievalRerankerModel;
  const datasetVersion = params.datasetVersion ?? '1.0.0';

  const configFingerprint = computeConfigFingerprint({
    strategy: params.strategy,
    topK,
    minSimilarity,
    rrfConstant,
    semanticCandidateLimit,
    lexicalCandidateLimit,
    rerankerEnabled,
    rerankerProvider,
    rerankerModel,
    embeddingModel: DEFAULT_AI_CONFIG.embeddingModel,
    datasetVersion,
    querySetVersion: RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
  });

  if (params.strategy === 'HYBRID_RERANKED') {
    if (!rerankerEnabled || rerankerProvider === 'mock') {
      return {
        executable: false,
        unavailabilityReason:
          'HYBRID_RERANKED requires retrievalRerankerEnabled=true with a live non-mock reranker provider (tei/http).',
        strategy: params.strategy,
        querySetVersion: RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
        configFingerprint,
        benchmarkResult: null,
        stageBreakdown: null,
        resultCountDistribution: null,
      };
    }
  }

  if (params.strategy !== 'RRF_FUSION') {
    if (!params.semanticSearchUseCase) {
      throw new Error(`Strategy '${params.strategy}' requires ISemanticSearchUseCase.`);
    }
    if (
      !params.authContext?.tenantId?.trim() ||
      params.authContext.allowedVisibilityScopes.length === 0
    ) {
      throw new Error(
        `Strategy '${params.strategy}' requires valid server-resolved RetrievalAuthContext.`,
      );
    }
  }

  const warmUpIterations = params.warmUpIterations ?? 2;
  const measuredIterations = params.measuredIterations ?? 20;
  const concurrency = params.concurrency ?? 1;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_CONFIG.retrievalTimeoutMs;

  const searchModeForContract: 'SEMANTIC' | 'KEYWORD' | 'HYBRID' =
    params.strategy === 'SEMANTIC'
      ? 'SEMANTIC'
      : params.strategy === 'KEYWORD'
        ? 'KEYWORD'
        : 'HYBRID';

  const definition: PerformanceBenchmarkDefinition = {
    benchmarkId: `ai-12.5.5-retrieval-${params.strategy.toLowerCase()}`,
    category: 'COMPONENT_RETRIEVAL',
    version: RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
    description: `Retrieval performance benchmark for strategy ${params.strategy}.`,
    executionMode: params.strategy === 'RRF_FUSION' ? 'COMPONENT_ONLY' : 'RETRIEVAL_ONLY',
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
    embeddingConfig:
      params.strategy === 'KEYWORD' || params.strategy === 'RRF_FUSION'
        ? undefined
        : {
            provider: 'ollama',
            model: DEFAULT_AI_CONFIG.embeddingModel,
            dimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
            batchSize: 1,
          },
    retrievalConfig: {
      searchMode: searchModeForContract,
      strategy:
        params.strategy === 'RRF_FUSION'
          ? 'HYBRID'
          : (params.strategy as 'SEMANTIC' | 'KEYWORD' | 'HYBRID' | 'HYBRID_RERANKED'),
      topK,
      minSimilarity,
      rerankerEnabled: params.strategy === 'HYBRID_RERANKED',
      rerankerProvider: params.strategy === 'HYBRID_RERANKED' ? rerankerProvider : undefined,
    },
    datasetVersion,
    customConfig: {
      querySetVersion: RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
      configFingerprint,
      rrfConstant,
      semanticCandidateLimit,
      lexicalCandidateLimit,
    },
  };

  const adapter = new PerformanceBenchmarkAdapter(
    { semanticSearch: params.semanticSearchUseCase },
    params.environmentProvider,
    params.resourceMonitor,
  );

  const semCandidates =
    params.strategy === 'RRF_FUSION'
      ? buildSyntheticFusionCandidates('sem', semanticCandidateLimit)
      : [];
  const lexCandidates =
    params.strategy === 'RRF_FUSION'
      ? buildSyntheticFusionCandidates('lex', lexicalCandidateLimit)
      : [];

  const measuredResultCounts: number[] = [];

  const benchmarkResult = await adapter.executeBenchmark({
    definition,
    runId: params.runId ?? `ret_${params.strategy.toLowerCase()}_${Date.now()}`,
    correlationId:
      params.correlationId ?? `corr_ret_${params.strategy.toLowerCase()}_${Date.now()}`,
    signal: params.signal,
    executeIteration: async ({
      iterationIndex,
      isWarmUp,
      signal,
    }): Promise<PerformanceBenchmarkStageOutput> => {
      if (params.strategy === 'RRF_FUSION') {
        const fused = ReciprocalRankFusion.fuse(semCandidates, lexCandidates, {
          rrfConstant,
          topK,
        });
        if (!isWarmUp) {
          measuredResultCounts.push(fused.length);
        }
        return {
          stageMetadata: {
            strategy: 'RRF_FUSION',
            resultCount: fused.length,
            semanticCandidates: semCandidates.length,
            lexicalCandidates: lexCandidates.length,
          },
        };
      }

      const queryItem = queries[iterationIndex % queries.length]!;
      const modeEnum =
        params.strategy === 'SEMANTIC'
          ? RetrievalSearchMode.SEMANTIC
          : params.strategy === 'KEYWORD'
            ? RetrievalSearchMode.KEYWORD
            : RetrievalSearchMode.HYBRID;

      const res = await adapter.runRetrievalIteration({
        query: queryItem.queryText,
        authContext: params.authContext!,
        topK,
        minSimilarity,
        searchMode: modeEnum,
        signal,
        requestId: `bench-${params.strategy.toLowerCase()}-${iterationIndex}`,
        correlationId: params.correlationId ?? 'bench-retrieval',
      });

      if (!isWarmUp) {
        measuredResultCounts.push(res.chunks.length);
      }

      const subMeasurements: Array<{
        measurementName: string;
        durationMs: number;
      }> = [];

      if (
        (params.strategy === 'SEMANTIC' || params.strategy === 'HYBRID') &&
        typeof res.embeddingDurationMs === 'number'
      ) {
        subMeasurements.push({
          measurementName: 'retrieval.embedding.duration_ms',
          durationMs: res.embeddingDurationMs,
        });
      }
      if (params.strategy === 'SEMANTIC' && typeof res.searchDurationMs === 'number') {
        subMeasurements.push({
          measurementName: 'retrieval.semantic_search.duration_ms',
          durationMs: res.searchDurationMs,
        });
      }
      if (params.strategy === 'KEYWORD' && typeof res.searchDurationMs === 'number') {
        subMeasurements.push({
          measurementName: 'retrieval.lexical_search.duration_ms',
          durationMs: res.searchDurationMs,
        });
      }

      return {
        stageMetadata: {
          queryId: queryItem.id,
          strategy: params.strategy,
          resultCount: res.chunks.length,
          totalMatches: res.totalMatches,
          activeGenerationId: res.activeGenerationId,
        },
        subMeasurements,
      };
    },
  });

  const totalAgg = benchmarkResult.aggregates['component_retrieval.duration_ms'];
  const embAgg = benchmarkResult.aggregates['retrieval.embedding.duration_ms'];
  const semAgg = benchmarkResult.aggregates['retrieval.semantic_search.duration_ms'];
  const lexAgg = benchmarkResult.aggregates['retrieval.lexical_search.duration_ms'];

  const stageBreakdown: RetrievalBenchmarkStageBreakdown =
    params.strategy === 'RRF_FUSION'
      ? {
          embedding: unavailableStage('NOT_APPLICABLE_IN_RRF_FUSION'),
          semanticSearch: unavailableStage('NOT_APPLICABLE_IN_RRF_FUSION'),
          lexicalSearch: unavailableStage('NOT_APPLICABLE_IN_RRF_FUSION'),
          fusion: totalAgg ? { available: true, value: totalAgg } : unavailableStage('NO_SAMPLES'),
          reranking: unavailableStage('NOT_APPLICABLE_IN_RRF_FUSION'),
          total: totalAgg ? { available: true, value: totalAgg } : unavailableStage('NO_SAMPLES'),
        }
      : {
          embedding:
            params.strategy === 'KEYWORD'
              ? unavailableStage('NOT_APPLICABLE_IN_KEYWORD_MODE')
              : embAgg
                ? { available: true, value: embAgg }
                : unavailableStage('NOT_EXPOSED_BY_RETRIEVAL_RESULT'),
          semanticSearch:
            params.strategy === 'SEMANTIC' && semAgg
              ? { available: true, value: semAgg }
              : unavailableStage(
                  params.strategy === 'KEYWORD'
                    ? 'NOT_APPLICABLE_IN_KEYWORD_MODE'
                    : 'NOT_SEPARATED_ON_RETRIEVAL_RESULT',
                ),
          lexicalSearch:
            params.strategy === 'KEYWORD' && lexAgg
              ? { available: true, value: lexAgg }
              : unavailableStage(
                  params.strategy === 'SEMANTIC'
                    ? 'NOT_APPLICABLE_IN_SEMANTIC_MODE'
                    : 'NOT_SEPARATED_ON_RETRIEVAL_RESULT',
                ),
          fusion: unavailableStage(
            params.strategy === 'HYBRID' || params.strategy === 'HYBRID_RERANKED'
              ? 'NOT_EXPOSED_BY_RETRIEVAL_RESULT'
              : 'NOT_APPLICABLE',
          ),
          reranking: unavailableStage(
            params.strategy === 'HYBRID_RERANKED'
              ? 'NOT_EXPOSED_BY_RETRIEVAL_RESULT'
              : 'RERANKER_DISABLED',
          ),
          total: totalAgg ? { available: true, value: totalAgg } : unavailableStage('NO_SAMPLES'),
        };

  return {
    executable: true,
    strategy: params.strategy,
    querySetVersion: RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
    configFingerprint,
    benchmarkResult,
    stageBreakdown,
    resultCountDistribution: computeResultCountDistribution(measuredResultCounts),
  };
}
