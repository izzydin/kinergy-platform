import {
  BenchmarkReproducibilityMetadata,
  ChunkId,
  IBenchmarkEnvironmentProvider,
  ISemanticSearchUseCase,
  RetrievalAuthContext,
  RetrievalCriteria,
  RetrievalProvenance,
  RetrievalQuery,
  RetrievalResult,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  RETRIEVAL_BENCHMARK_QUERY_SET_VERSION,
  RetrievalBenchmarkStrategy,
  runRetrievalStrategyBenchmark,
} from '../retrieval-benchmark';

const mockEnvProvider: IBenchmarkEnvironmentProvider = {
  captureReproducibilityMetadata: async (
    definition,
  ): Promise<BenchmarkReproducibilityMetadata> => ({
    gitCommitSha: 'test-sha',
    nodeVersion: 'v24.12.0',
    packageVersion: '1.0.0',
    osPlatform: 'win32/x64',
    osRelease: '10.0',
    cpuModel: 'Test CPU',
    cpuCores: 12,
    totalSystemMemoryBytes: 16_000_000_000,
    gpuModel: null,
    gpuTotalMemoryBytes: null,
    gpuDriverVersion: null,
    ollamaVersion: null,
    postgresVersion: '16.4',
    retrievalConfig: definition.retrievalConfig,
    datasetVersion: definition.datasetVersion,
    benchmarkVersion: definition.version,
    warmUpIterations: definition.warmUpPolicy.warmUpIterations,
    measuredIterations: definition.measuredIterations,
  }),
};

const authContext: RetrievalAuthContext = {
  tenantId: 'tenant-kinergy-main',
  userId: 'eval-runner',
  roles: ['ADMIN'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

const criteria = RetrievalCriteria.create({
  tenantId: 'tenant-kinergy-main',
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
});

function makeChunk(idx: number): RetrievedChunk {
  return RetrievedChunk.create({
    id: `vec-${idx}`,
    chunkId: ChunkId.create(`00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`),
    documentId: '11111111-1111-4000-8000-000000000001',
    documentVersionId: '22222222-2222-4000-8000-000000000001',
    indexGenerationId: '33333333-3333-4000-8000-000000000001',
    content: `Chunk ${idx} content`,
    tokenCount: 10,
    similarity: SimilarityScore.create(0.85),
    distance: 0.15,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Test Doc',
      documentVersionNumber: 1,
      originalFileName: 'test.md',
      mimeType: 'text/markdown',
      chunkSequence: idx,
      language: 'es',
    }),
  });
}

describe('AI-12.5.5: Retrieval Performance Benchmarks', () => {
  it('benchmarks SEMANTIC retrieval with embedding and semanticSearch sub-timings and result counts', async () => {
    const useCase: ISemanticSearchUseCase = {
      execute: async (cmd) =>
        RetrievalResult.create({
          query: RetrievalQuery.create({ query: cmd.query, criteria }),
          chunks: [makeChunk(0), makeChunk(1)],
          totalMatches: 2,
          activeGenerationId: 'gen-1',
          executionDurationMs: 25,
          embeddingDurationMs: 18,
          searchDurationMs: 6,
        }),
    };

    const res = await runRetrievalStrategyBenchmark({
      strategy: 'SEMANTIC',
      semanticSearchUseCase: useCase,
      authContext,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 1,
      measuredIterations: 5,
      resourceSamplingEnabled: false,
    });

    expect(res.executable).toBe(true);
    expect(res.querySetVersion).toBe(RETRIEVAL_BENCHMARK_QUERY_SET_VERSION);
    expect(res.configFingerprint).toHaveLength(16);
    expect(res.stageBreakdown?.embedding.available).toBe(true);
    expect(res.stageBreakdown?.semanticSearch.available).toBe(true);
    expect(res.stageBreakdown?.lexicalSearch.available).toBe(false);
    expect(res.resultCountDistribution).toEqual({
      sampleCount: 5,
      min: 2,
      max: 2,
      mean: 2,
      p50: 2,
    });
  });

  it('keeps unseparated HYBRID stage timings explicitly unavailable instead of subtracting', async () => {
    const useCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        expect(cmd.searchMode).toBe(RetrievalSearchMode.HYBRID);
        return RetrievalResult.create({
          query: RetrievalQuery.create({ query: cmd.query, criteria }),
          chunks: [makeChunk(0)],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 30,
          embeddingDurationMs: 15,
          searchDurationMs: 18, // parallel sum in SecureSemanticSearchService
        });
      },
    };

    const res = await runRetrievalStrategyBenchmark({
      strategy: 'HYBRID',
      semanticSearchUseCase: useCase,
      authContext,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 0,
      measuredIterations: 4,
      resourceSamplingEnabled: false,
    });

    expect(res.executable).toBe(true);
    expect(res.stageBreakdown?.embedding.available).toBe(true);
    expect(res.stageBreakdown?.semanticSearch).toEqual({
      available: false,
      reason: 'NOT_SEPARATED_ON_RETRIEVAL_RESULT',
    });
    expect(res.stageBreakdown?.lexicalSearch).toEqual({
      available: false,
      reason: 'NOT_SEPARATED_ON_RETRIEVAL_RESULT',
    });
    expect(res.stageBreakdown?.fusion).toEqual({
      available: false,
      reason: 'NOT_EXPOSED_BY_RETRIEVAL_RESULT',
    });
  });

  it('benchmarks isolated RRF_FUSION without database or embedding dependencies', async () => {
    const res = await runRetrievalStrategyBenchmark({
      strategy: 'RRF_FUSION',
      environmentProvider: mockEnvProvider,
      warmUpIterations: 2,
      measuredIterations: 20,
      topK: 5,
      resourceSamplingEnabled: false,
    });

    expect(res.executable).toBe(true);
    expect(res.stageBreakdown?.fusion.available).toBe(true);
    expect(res.stageBreakdown?.fusion.available && res.stageBreakdown.fusion.value.count).toBe(20);
    expect(res.resultCountDistribution?.min).toBe(5);
  });

  it('marks HYBRID_RERANKED non-executable when reranker is disabled or mock', async () => {
    const res = await runRetrievalStrategyBenchmark({
      strategy: 'HYBRID_RERANKED',
      environmentProvider: mockEnvProvider,
      rerankerEnabled: false,
      rerankerProvider: 'mock',
    });

    expect(res.executable).toBe(false);
    expect(res.unavailabilityReason).toContain('retrievalRerankerEnabled=true');
    expect(res.benchmarkResult).toBeNull();
  });

  it('preserves failed retrieval iterations and rejects unsupported strategies', async () => {
    let count = 0;
    const failingUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        count += 1;
        if (count === 2) {
          throw new Error('DB pool exhausted');
        }
        return RetrievalResult.create({
          query: RetrievalQuery.create({ query: cmd.query, criteria }),
          chunks: [],
          totalMatches: 0,
          activeGenerationId: 'gen-1',
          executionDurationMs: 5,
        });
      },
    };

    const res = await runRetrievalStrategyBenchmark({
      strategy: 'KEYWORD',
      semanticSearchUseCase: failingUseCase,
      authContext,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 0,
      measuredIterations: 3,
      resourceSamplingEnabled: false,
    });

    expect(res.benchmarkResult?.execution.status).toBe('PARTIAL_COMPLETED');
    expect(res.benchmarkResult?.execution.failedIterations).toBe(1);

    await expect(
      runRetrievalStrategyBenchmark({
        strategy: 'UNKNOWN_STRATEGY' as RetrievalBenchmarkStrategy,
        environmentProvider: mockEnvProvider,
      }),
    ).rejects.toThrow('Unsupported retrieval benchmark strategy');
  });
});
