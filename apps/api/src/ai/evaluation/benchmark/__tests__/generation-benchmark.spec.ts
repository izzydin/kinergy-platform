import {
  BenchmarkReproducibilityMetadata,
  GenerationEvaluationAdapter,
  IBenchmarkEnvironmentProvider,
  IGroundedGenerationPort,
  ILLMProviderPort,
  IRAGContextBuilderPort,
  IResourceMonitorPort,
  ProviderTimeoutException,
  RAGConstructedContext,
  ResourceSample,
  StructuredGenerationResult,
} from '@kinergy-platform/core';
import {
  GENERATION_BENCHMARK_CASES_V1,
  runGroundedGenerationBenchmark,
  runStreamingTTFTBenchmark,
} from '../generation-benchmark';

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
    generationConfig: definition.generationConfig,
    benchmarkVersion: definition.version,
    warmUpIterations: definition.warmUpPolicy.warmUpIterations,
    measuredIterations: definition.measuredIterations,
  }),
};

const mockResourceMonitor: IResourceMonitorPort = {
  sampleResources: async (): Promise<ResourceSample> => ({
    timestampIso: '2026-12-16T12:00:00.000Z',
    processRssBytes: { available: true, value: 220_000_000 },
    systemMemoryTotalBytes: { available: true, value: 16_000_000_000 },
    systemMemoryUsedBytes: { available: true, value: 10_000_000_000 },
    systemMemoryAvailableBytes: { available: true, value: 6_000_000_000 },
    systemMemoryUtilizationPercent: { available: true, value: 62.5 },
    gpuModel: { available: true, value: 'NVIDIA GeForce RTX 3060 Ti' },
    gpuMemoryUsedBytes: { available: true, value: 4_500_000_000 },
    gpuMemoryFreeBytes: { available: true, value: 4_089_934_592 },
    gpuMemoryTotalBytes: { available: true, value: 8_589_934_592 },
    gpuUtilizationPercent: { available: true, value: 75 },
    processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY' },
    attributionScope: 'MIXED',
  }),
  getLimitations: () => ['Device-wide GPU telemetry only'],
};

const mockContextBuilder: IRAGContextBuilderPort = {
  buildContext: async () =>
    RAGConstructedContext.create({
      formattedContext: '<retrieved_evidence>mock</retrieved_evidence>',
      includedChunks: [],
      excludedChunks: [],
      totalContextTokens: 120,
      evidenceTokens: 80,
      historyTokens: 0,
      systemPromptTokens: 40,
      budgetRemaining: 3400,
      omittedChunkCount: 0,
    }),
};

describe('AI-12.5.6: Generation Performance Benchmarks', () => {
  it('measures non-streaming grounded generation, marks TTFT unavailable, and captures tokens/resources', async () => {
    let callIdx = 0;
    const groundedGen: IGroundedGenerationPort = {
      generateGroundedAnswer: async () => {
        callIdx += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        const isAbstention = callIdx % 4 === 0;
        return StructuredGenerationResult.create({
          answer: isAbstention
            ? 'No dispongo de información suficiente.'
            : 'El arancel es $35.000 CLP.',
          rawText: '{}',
          confidence: 'high',
          grounded: !isAbstention,
          citedChunkIds: [],
          unverifiedChunkIds: [],
          abstentionReason: isAbstention ? 'OUT_OF_DOMAIN' : undefined,
          promptTokens: 150,
          completionTokens: 25,
          modelIdentifier: 'qwen3:4b',
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        });
      },
    };

    const genAdapter = new GenerationEvaluationAdapter(
      mockContextBuilder,
      groundedGen,
      undefined,
      'ollama',
      {
        tenantId: 'tenant-kinergy-main',
        userId: 'bench',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [],
      },
    );

    const res = await runGroundedGenerationBenchmark({
      generationAdapter: genAdapter,
      environmentProvider: mockEnvProvider,
      resourceMonitor: mockResourceMonitor,
      cases: GENERATION_BENCHMARK_CASES_V1,
      warmUpIterations: 1,
      measuredIterations: 4,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 100,
    });

    expect(res.workloadType).toBe('GROUNDED_NON_STREAMING');
    expect(res.ttftAvailability).toEqual({ available: false, reason: 'NON_STREAMING_MODE' });
    expect(res.promptContextFingerprint).toHaveLength(16);
    expect(res.coldStartWarmUpDurationsMs).toHaveLength(1);
    expect(res.totalLatencyStats?.count).toBe(4);
    expect(res.tokenSummary.totalInputTokens).toBe(600);
    expect(res.tokenSummary.totalOutputTokens).toBe(100);
    expect(res.tokenSummary.applicationOutputTokensPerSec).toBeGreaterThan(0);
    expect(res.outcomes.answers + res.outcomes.abstentions).toBe(4);
    expect(res.benchmarkResult.resourceMonitoring.available).toBe(true);
    expect(res.benchmarkResult.execution.modelFingerprint).toHaveLength(19);
  });

  it('measures application-level TTFT when streaming is used via generateStream()', async () => {
    const llmProvider: ILLMProviderPort = {
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: async () => ({ isHealthy: true, model: 'qwen3:4b', latencyMs: 1 }),
      generateText: async () => {
        throw new Error('Unused in streaming benchmark');
      },
      async *generateStream() {
        await new Promise((resolve) => setTimeout(resolve, 15));
        yield 'Hola ';
        await new Promise((resolve) => setTimeout(resolve, 10));
        yield 'mundo.';
      },
    };

    const res = await runStreamingTTFTBenchmark({
      llmProvider,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 1,
      measuredIterations: 3,
      resourceSamplingEnabled: false,
    });

    expect(res.workloadType).toBe('PROVIDER_STREAMING_TTFT');
    expect(res.coldStartWarmUpTtftMs).toHaveLength(1);
    expect(res.ttftStats?.count).toBe(3);
    expect(res.ttftStats?.min).toBeGreaterThanOrEqual(10);
    expect(res.totalStreamStats?.min).toBeGreaterThanOrEqual(res.ttftStats!.min!);
  });

  it('preserves failure and timeout metadata without silently dropping failed iterations', async () => {
    let idx = 0;
    const failingGen: IGroundedGenerationPort = {
      generateGroundedAnswer: async () => {
        idx += 1;
        if (idx === 2) {
          throw new ProviderTimeoutException('ollama');
        }
        return StructuredGenerationResult.create({
          answer: 'Ok.',
          rawText: '{}',
          confidence: 'high',
          grounded: true,
          citedChunkIds: [],
          unverifiedChunkIds: [],
          promptTokens: 100,
          completionTokens: 10,
          modelIdentifier: 'qwen3:4b',
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        });
      },
    };

    const genAdapter = new GenerationEvaluationAdapter(mockContextBuilder, failingGen);

    const res = await runGroundedGenerationBenchmark({
      generationAdapter: genAdapter,
      environmentProvider: mockEnvProvider,
      warmUpIterations: 0,
      measuredIterations: 3,
      resourceSamplingEnabled: false,
    });

    expect(res.benchmarkResult.execution.status).toBe('PARTIAL_COMPLETED');
    expect(res.benchmarkResult.execution.completedIterations).toBe(2);
    expect(res.benchmarkResult.execution.failedIterations).toBe(1);
    expect(res.outcomes.failures).toBe(1);
  });
});
