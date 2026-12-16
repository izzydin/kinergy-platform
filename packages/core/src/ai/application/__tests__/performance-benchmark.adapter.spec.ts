import {
  ModelNotFoundException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import {
  BenchmarkReproducibilityMetadata,
  IBenchmarkEnvironmentProvider,
  IResourceMonitorPort,
  PerformanceBenchmarkDefinition,
  ResourceSample,
} from '../../domain/evaluation/performance-benchmark.contracts';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import { IGenerateGroundedAnswerUseCase } from '../../ports/inbound/generate-grounded-answer.use-case';
import { PerformanceBenchmarkAdapter } from '../evaluation/performance-benchmark.adapter';

function makeReproducibility(): BenchmarkReproducibilityMetadata {
  return {
    gitCommitSha: 'abc1234',
    nodeVersion: 'v24.12.0',
    packageVersion: '1.0.0',
    osPlatform: 'win32/x64',
    osRelease: '10.0.22631',
    cpuModel: '12th Gen Intel(R) Core(TM) i5-12400F',
    cpuCores: 12,
    totalSystemMemoryBytes: 17_027_891_200,
    gpuModel: 'NVIDIA GeForce RTX 3060 Ti',
    gpuTotalMemoryBytes: 8_589_934_592,
    gpuDriverVersion: '616.92',
    ollamaVersion: '0.40.16',
    postgresVersion: '16.4',
    embeddingConfig: {
      provider: 'ollama',
      model: 'bge-m3:latest',
      dimensions: 1024,
      batchSize: 16,
    },
    generationConfig: {
      provider: 'ollama',
      model: 'qwen3:4b',
      temperature: 0.2,
      maxTokens: 512,
      contextWindow: 4096,
      streaming: false,
    },
    datasetVersion: '1.0.0',
    datasetContentHash: '7e6a47bbbe8da48d',
    benchmarkVersion: '1.0.0',
    warmUpIterations: 1,
    measuredIterations: 4,
  };
}

function makeDefinition(
  overrides?: Partial<PerformanceBenchmarkDefinition>,
): PerformanceBenchmarkDefinition {
  return {
    benchmarkId: 'bench-e2e-rag-v1',
    category: 'END_TO_END',
    version: '1.0.0',
    description: 'Controlled deterministic adapter test',
    executionMode: 'END_TO_END',
    warmUpPolicy: { warmUpIterations: 1, excludeFromAggregation: true },
    measuredIterations: 4,
    concurrency: 2,
    maxConcurrencyCeiling: 4,
    requestPattern: 'BOUNDED_CONCURRENT',
    timeoutPolicy: { iterationTimeoutMs: 500, runTimeoutMs: 5000 },
    samplingConfig: { resourceSamplingEnabled: true, resourceSampleIntervalMs: 100 },
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    ...overrides,
  };
}

describe('AI-12.5.2: PerformanceBenchmarkAdapter', () => {
  const envProvider: IBenchmarkEnvironmentProvider = {
    captureReproducibilityMetadata: async () => makeReproducibility(),
  };

  it('captures reproducibility metadata, runs warm-up + measured phases, and computes aggregates', async () => {
    const resourceMonitor: IResourceMonitorPort = {
      sampleResources: async (): Promise<ResourceSample> => ({
        timestampIso: '2026-12-16T12:00:00.000Z',
        processRssBytes: { available: true, value: 120_000_000 },
        systemMemoryUsedBytes: { available: true, value: 6_000_000_000 },
        systemMemoryAvailableBytes: { available: true, value: 10_000_000_000 },
        gpuMemoryUsedBytes: { available: true, value: 2_000_000_000 },
        gpuMemoryTotalBytes: { available: true, value: 8_589_934_592 },
        gpuUtilizationPercent: { available: true, value: 35 },
        processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_ONLY' },
      }),
      getLimitations: () => ['Device-wide GPU attribution only'],
    };

    const adapter = new PerformanceBenchmarkAdapter({}, envProvider, resourceMonitor);

    const result = await adapter.executeBenchmark({
      definition: makeDefinition(),
      runId: 'run-unit-1',
      correlationId: 'corr-unit-1',
      executeIteration: async () => ({
        stageMetadata: { retrievedChunks: 5 },
      }),
    });

    expect(result.execution.status).toBe('COMPLETED');
    expect(result.execution.completedIterations).toBe(4);
    expect(result.execution.failedIterations).toBe(0);
    expect(result.reproducibility.gitCommitSha).toBe('abc1234');
    expect(result.reproducibility.gpuModel).toBe('NVIDIA GeForce RTX 3060 Ti');
    expect(result.aggregates['end_to_end.duration_ms']?.count).toBe(4);
    expect(result.aggregates['end_to_end.duration_ms']?.unit).toBe('ms');
    expect(result.resourceMonitoring.available).toBe(true);
    expect(result.resourceMonitoring.peaks.peakGpuMemoryUsedBytes).toEqual({
      available: true,
      value: 2_000_000_000,
    });
  });

  it('preserves partial results and classifies failures and timeouts accurately', async () => {
    const adapter = new PerformanceBenchmarkAdapter({}, envProvider);
    let callCount = 0;

    const result = await adapter.executeBenchmark({
      definition: makeDefinition({
        warmUpPolicy: { warmUpIterations: 0, excludeFromAggregation: true },
        concurrency: 1,
        measuredIterations: 4,
      }),
      runId: 'run-partial-1',
      correlationId: 'corr-partial-1',
      executeIteration: async ({ iterationIndex }) => {
        callCount += 1;
        if (iterationIndex === 1) {
          throw new ModelNotFoundException('qwen3:4b');
        }
        if (iterationIndex === 2) {
          throw new ProviderTimeoutException('ollama');
        }
        return { stageMetadata: { callCount } };
      },
    });

    expect(result.execution.status).toBe('PARTIAL_COMPLETED');
    expect(result.execution.completedIterations).toBe(2);
    expect(result.execution.failedIterations).toBe(2);
    expect(result.execution.timedOutIterations).toBe(1);
    expect(result.failures.map((f) => f.category)).toEqual(['MODEL_UNAVAILABLE', 'TIMEOUT']);
    expect(result.aggregates['end_to_end.duration_ms']?.successCount).toBe(2);
    expect(result.aggregates['end_to_end.duration_ms']?.failureRate).toBe(0.5);
  });

  it('isolates resource-monitoring failures without corrupting latency samples or zeroing resources', async () => {
    const failingMonitor: IResourceMonitorPort = {
      sampleResources: async () => {
        throw new Error('nvidia-smi failed');
      },
      getLimitations: () => ['nvidia-smi failed'],
    };

    const adapter = new PerformanceBenchmarkAdapter({}, envProvider, failingMonitor);

    const result = await adapter.executeBenchmark({
      definition: makeDefinition({
        warmUpPolicy: { warmUpIterations: 0, excludeFromAggregation: true },
        measuredIterations: 2,
      }),
      runId: 'run-res-fail-1',
      correlationId: 'corr-res-fail-1',
      executeIteration: async () => undefined,
    });

    expect(result.execution.status).toBe('COMPLETED');
    expect(result.execution.completedIterations).toBe(2);
    expect(result.resourceMonitoring.available).toBe(false);
    expect(result.resourceMonitoring.failedSampleCount).toBeGreaterThan(0);
    expect(result.resourceMonitoring.peaks.peakGpuMemoryUsedBytes.available).toBe(false);
    expect(result.failures.some((f) => f.category === 'RESOURCE_MONITORING_FAILURE')).toBe(true);
  });

  it('enforces isolation from conversation persistence when invoking end-to-end RAG port', async () => {
    const executeSpy = jest.fn().mockResolvedValue({
      answer: 'Respuesta de prueba.',
      grounded: true,
      sources: [],
      metadata: {
        model: 'qwen3:4b',
        retrievalCount: 2,
        latencyMs: 42,
        finishReason: 'stop',
      },
    });

    const mockUseCase: IGenerateGroundedAnswerUseCase = {
      execute: executeSpy,
    };

    const adapter = new PerformanceBenchmarkAdapter(
      { generateGroundedAnswer: mockUseCase },
      envProvider,
    );

    await adapter.runEndToEndIteration({
      query: '¿Cuál es el protocolo?',
      authContext: {
        tenantId: 'tenant-kinergy-main',
        userId: 'eval-runner',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      },
      conversationId: 'should-be-stripped-by-benchmark-adapter',
    });

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy.mock.calls[0]?.[0]?.conversationId).toBeUndefined();
  });
});
