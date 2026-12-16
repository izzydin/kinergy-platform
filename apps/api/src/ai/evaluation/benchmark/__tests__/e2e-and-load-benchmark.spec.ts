import {
  BenchmarkReproducibilityMetadata,
  GenerateGroundedAnswerCommand,
  IBenchmarkEnvironmentProvider,
  IGenerateGroundedAnswerUseCase,
  IResourceMonitorPort,
  LLMProviderUnavailableException,
  RAGAnswer,
  ResourceSample,
} from '@kinergy-platform/core';
import { runControlledLoadBenchmark, runEndToEndRagBenchmark } from '../e2e-and-load-benchmark';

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
    postgresVersion: '16.4',
    benchmarkVersion: definition.version,
    warmUpIterations: definition.warmUpPolicy.warmUpIterations,
    measuredIterations: definition.measuredIterations,
  }),
};

const mockResourceMonitor: IResourceMonitorPort = {
  sampleResources: async (): Promise<ResourceSample> => ({
    timestampIso: '2026-12-16T12:00:00.000Z',
    processRssBytes: { available: true, value: 250_000_000 },
    systemMemoryTotalBytes: { available: true, value: 16_000_000_000 },
    systemMemoryUsedBytes: { available: true, value: 11_000_000_000 },
    systemMemoryAvailableBytes: { available: true, value: 5_000_000_000 },
    systemMemoryUtilizationPercent: { available: true, value: 68.75 },
    gpuModel: { available: true, value: 'NVIDIA GeForce RTX 3060 Ti' },
    gpuMemoryUsedBytes: { available: true, value: 5_000_000_000 },
    gpuMemoryFreeBytes: { available: true, value: 3_589_934_592 },
    gpuMemoryTotalBytes: { available: true, value: 8_589_934_592 },
    gpuUtilizationPercent: { available: true, value: 85 },
    processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY' },
    attributionScope: 'MIXED',
  }),
  getLimitations: () => ['Device-wide GPU telemetry only'],
};

describe('AI-12.5.7: End-to-End & Controlled Load Benchmarks', () => {
  it('executes sequential E2E RAG benchmark, propagates correlationId, and isolates persistence', async () => {
    const executeSpy = jest.fn(async (_cmd: GenerateGroundedAnswerCommand) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return RAGAnswer.create({
        answer: 'Respuesta verificada.',
        grounded: true,
        sources: [],
        metadata: {
          model: 'qwen3:4b',
          retrievalCount: 3,
          latencyMs: 10,
          finishReason: 'stop',
        },
      });
    });

    const res = await runEndToEndRagBenchmark({
      generateGroundedAnswerUseCase: { execute: executeSpy },
      environmentProvider: mockEnvProvider,
      resourceMonitor: mockResourceMonitor,
      warmUpIterations: 1,
      measuredIterations: 3,
      correlationId: 'corr-e2e-test-1',
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 100,
    });

    expect(res.workloadType).toBe('END_TO_END_RAG');
    expect(res.benchmarkResult.execution.status).toBe('COMPLETED');
    expect(res.coldStartWarmUpDurationsMs).toHaveLength(1);
    expect(res.endToEndLatencyStats?.count).toBe(3);
    expect(res.stageAvailability.persistence).toEqual({
      available: false,
      reason: 'EXCLUDED_BY_BENCHMARK_ISOLATION',
    });
    expect(res.outcomes.groundedAnswers).toBe(3);
    expect(executeSpy).toHaveBeenCalledTimes(4);
    expect(executeSpy.mock.calls[0]?.[0]?.correlationId).toBe('corr-e2e-test-1');
    expect(executeSpy.mock.calls[0]?.[0]?.conversationId).toBeUndefined();
  });

  it('executes bounded-concurrency load test and captures queueing, throughput, and saturation', async () => {
    let active = 0;
    const useCase: IGenerateGroundedAnswerUseCase = {
      execute: async () => {
        active += 1;
        try {
          if (active > 1) {
            // Simulate OllamaLLMAdapter chatMaxConcurrent=1 rejection
            throw new LLMProviderUnavailableException('AI generation capacity saturated.');
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
          return RAGAnswer.create({
            answer: 'Ok',
            grounded: true,
            sources: [],
            metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 25, finishReason: 'stop' },
          });
        } finally {
          active -= 1;
        }
      },
    };

    const res = await runControlledLoadBenchmark({
      pattern: 'LOW_CONCURRENCY',
      generateGroundedAnswerUseCase: useCase,
      environmentProvider: mockEnvProvider,
      resourceMonitor: mockResourceMonitor,
      concurrency: 2,
      maxRequests: 6,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 100,
    });

    expect(res.loadModel).toBe('CLOSED_LOOP');
    expect(res.runStatus).toBe('PARTIAL_COMPLETED');
    expect(res.counters.requestsSubmitted).toBe(6);
    expect(res.counters.peakActiveRequests).toBe(2);
    expect(res.counters.requestsCompleted).toBeGreaterThan(0);
    expect(res.counters.requestsRejected).toBeGreaterThan(0);
    expect(res.saturationIndicators.length).toBeGreaterThan(0);
    expect(res.queueWaitStats?.count).toBe(6);
    expect(res.throughput.attemptedRequestsPerSec).toBeGreaterThan(
      res.throughput.completedRequestsPerSec,
    );
    expect(res.resourceMonitoring.available).toBe(true);
  });

  it('handles iteration timeout and external AbortSignal cancellation cleanly', async () => {
    const slowUseCase: IGenerateGroundedAnswerUseCase = {
      execute: async (cmd) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(
              RAGAnswer.create({
                answer: 'Late',
                grounded: true,
                sources: [],
                metadata: {
                  model: 'qwen3:4b',
                  retrievalCount: 0,
                  latencyMs: 500,
                  finishReason: 'stop',
                },
              }),
            );
          }, 500);
          cmd.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          });
        }),
    };

    const timeoutRes = await runControlledLoadBenchmark({
      pattern: 'SEQUENTIAL',
      generateGroundedAnswerUseCase: slowUseCase,
      environmentProvider: mockEnvProvider,
      concurrency: 1,
      maxRequests: 2,
      iterationTimeoutMs: 100,
      maxDurationMs: 2000,
      resourceSamplingEnabled: false,
    });

    expect(timeoutRes.runStatus).toBe('FAILED');
    expect(timeoutRes.counters.requestsTimedOut).toBe(2);

    const controller = new AbortController();
    controller.abort();
    const cancelRes = await runControlledLoadBenchmark({
      pattern: 'SEQUENTIAL',
      generateGroundedAnswerUseCase: slowUseCase,
      environmentProvider: mockEnvProvider,
      concurrency: 1,
      maxRequests: 2,
      signal: controller.signal,
      resourceSamplingEnabled: false,
    });
    expect(cancelRes.runStatus).toBe('CANCELLED');
  });
});
