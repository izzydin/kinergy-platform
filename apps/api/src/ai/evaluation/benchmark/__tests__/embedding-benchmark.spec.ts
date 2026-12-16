import {
  BenchmarkReproducibilityMetadata,
  IBenchmarkEnvironmentProvider,
  IEmbeddingProviderPort,
  IQueryEmbeddingUseCase,
  IResourceMonitorPort,
  ProviderTimeoutException,
  ResourceSample,
  VectorValues,
} from '@kinergy-platform/core';
import {
  EMBEDDING_BENCHMARK_CORPUS_V1,
  EMBEDDING_BENCHMARK_INPUT_SET_VERSION,
  runBatchEmbeddingBenchmark,
  runSingleQueryEmbeddingBenchmark,
} from '../embedding-benchmark';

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
    gpuModel: 'NVIDIA GeForce RTX 3060 Ti',
    gpuTotalMemoryBytes: 8_589_934_592,
    gpuDriverVersion: '616.92',
    ollamaVersion: '0.40.16',
    postgresVersion: null,
    embeddingConfig: definition.embeddingConfig,
    benchmarkVersion: definition.version,
    warmUpIterations: definition.warmUpPolicy.warmUpIterations,
    measuredIterations: definition.measuredIterations,
  }),
};

const mockResourceMonitor: IResourceMonitorPort = {
  sampleResources: async (): Promise<ResourceSample> => ({
    timestampIso: '2026-12-16T12:00:00.000Z',
    processRssBytes: { available: true, value: 180_000_000 },
    systemMemoryTotalBytes: { available: true, value: 16_000_000_000 },
    systemMemoryUsedBytes: { available: true, value: 9_000_000_000 },
    systemMemoryAvailableBytes: { available: true, value: 7_000_000_000 },
    systemMemoryUtilizationPercent: { available: true, value: 56.25 },
    gpuModel: { available: true, value: 'NVIDIA GeForce RTX 3060 Ti' },
    gpuMemoryUsedBytes: { available: true, value: 2_200_000_000 },
    gpuMemoryFreeBytes: { available: true, value: 6_389_934_592 },
    gpuMemoryTotalBytes: { available: true, value: 8_589_934_592 },
    gpuUtilizationPercent: { available: true, value: 30 },
    processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY' },
    attributionScope: 'MIXED',
  }),
  getLimitations: () => ['Device-wide GPU telemetry only'],
};

const unitVector = VectorValues.create(
  Array.from({ length: 1024 }, (_, idx) => (idx === 0 ? 1 : 0)),
);

describe('AI-12.5.4: Embedding Performance Benchmarks', () => {
  it('executes single-query embedding benchmark with warm-up exclusion and metadata', async () => {
    const queryEmbeddingUseCase: IQueryEmbeddingUseCase = {
      generateQueryEmbedding: async (cmd) => ({
        vector: unitVector,
        dimensions: 1024,
        modelIdentifier: 'bge-m3:latest',
        durationMs: 12,
        normalizedQuery: cmd.query.trim(),
      }),
    };

    const res = await runSingleQueryEmbeddingBenchmark({
      queryEmbeddingUseCase,
      environmentProvider: mockEnvProvider,
      resourceMonitor: mockResourceMonitor,
      inputs: EMBEDDING_BENCHMARK_CORPUS_V1,
      warmUpIterations: 2,
      measuredIterations: 20,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 100,
    });

    expect(res.workloadType).toBe('SINGLE_QUERY');
    expect(res.inputSetVersion).toBe(EMBEDDING_BENCHMARK_INPUT_SET_VERSION);
    expect(res.batchSize).toBe(1);
    expect(res.coldStartWarmUpDurationsMs).toHaveLength(2);
    expect(res.steadyStateStats?.count).toBe(20);
    expect(res.steadyStateStats?.reliability.p95Reliable).toBe(true);
    expect(res.steadyStateStats?.reliability.p99Reliable).toBe(false);
    expect(res.benchmarkResult.execution.status).toBe('COMPLETED');
    expect(res.benchmarkResult.resourceMonitoring.available).toBe(true);
    expect(res.benchmarkResult.reproducibility.embeddingConfig?.model).toBe('bge-m3:latest');
  });

  it('executes batch embedding benchmark and distinguishes batch latency from per-item latency', async () => {
    const embeddingProvider: IEmbeddingProviderPort = {
      generateEmbedding: async () => [...unitVector.values],
      generateBatchEmbeddings: async (texts) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return texts.map(() => [...unitVector.values]);
      },
      getDimensions: () => 1024,
      getModelIdentifier: () => 'bge-m3:latest',
    };

    const res = await runBatchEmbeddingBenchmark({
      embeddingProvider,
      environmentProvider: mockEnvProvider,
      resourceMonitor: mockResourceMonitor,
      batchSize: 8,
      warmUpIterations: 1,
      measuredIterations: 4,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 100,
    });

    expect(res.workloadType).toBe('BATCH_EMBEDDING');
    expect(res.batchSize).toBe(8);
    expect(res.steadyStateStats?.count).toBe(4);
    expect(res.effectivePerItemLatencyMs).not.toBeNull();
    expect(res.effectivePerItemLatencyMs!).toBeLessThan(res.steadyStateStats!.mean!);
    expect(res.itemsPerSecond).toBeGreaterThan(res.benchmarkResult.throughput.requestsPerSecond);
  });

  it('does not silently discard failed or timed-out iterations', async () => {
    let idx = 0;
    const queryEmbeddingUseCase: IQueryEmbeddingUseCase = {
      generateQueryEmbedding: async (cmd) => {
        idx += 1;
        if (idx === 3) {
          throw new ProviderTimeoutException('ollama');
        }
        return {
          vector: unitVector,
          dimensions: 1024,
          modelIdentifier: 'bge-m3:latest',
          durationMs: 5,
          normalizedQuery: cmd.query,
        };
      },
    };

    const res = await runSingleQueryEmbeddingBenchmark({
      queryEmbeddingUseCase,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 1,
      measuredIterations: 4,
      resourceSamplingEnabled: false,
    });

    expect(res.benchmarkResult.execution.status).toBe('PARTIAL_COMPLETED');
    expect(res.benchmarkResult.execution.completedIterations).toBe(3);
    expect(res.benchmarkResult.execution.failedIterations).toBe(1);
    expect(res.benchmarkResult.execution.timedOutIterations).toBe(1);
    expect(res.steadyStateStats?.failureRate).toBe(0.25);
  });
});
