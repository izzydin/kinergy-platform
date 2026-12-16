import {
  aggregateMeasurementSamples,
  aggregateResourceSamples,
  computeLinearPercentile,
  computeThroughputMetrics,
} from '../evaluation/performance-benchmark-aggregator';
import {
  BenchmarkConfigurationError,
  BenchmarkMeasurementSample,
  PerformanceBenchmarkDefinition,
  ResourceSample,
  validateBenchmarkDefinition,
} from '../evaluation/performance-benchmark.contracts';

function makeValidDefinition(
  overrides?: Partial<PerformanceBenchmarkDefinition>,
): PerformanceBenchmarkDefinition {
  return {
    benchmarkId: 'bench-retrieval-semantic-v1',
    category: 'COMPONENT_RETRIEVAL',
    version: '1.0.0',
    description: 'Deterministic unit test benchmark definition',
    executionMode: 'RETRIEVAL_ONLY',
    warmUpPolicy: { warmUpIterations: 2, excludeFromAggregation: true },
    measuredIterations: 10,
    concurrency: 2,
    maxConcurrencyCeiling: 4,
    requestPattern: 'BOUNDED_CONCURRENT',
    timeoutPolicy: { iterationTimeoutMs: 5000, runTimeoutMs: 30000 },
    samplingConfig: { resourceSamplingEnabled: true, resourceSampleIntervalMs: 250 },
    ...overrides,
  };
}

function makeSample(params: {
  index: number;
  duration: number;
  success?: boolean;
  isWarmUp?: boolean;
  name?: string;
}): BenchmarkMeasurementSample {
  return {
    measurementName: params.name ?? 'component_retrieval.duration_ms',
    duration: params.duration,
    unit: 'ms',
    iterationId: `run_1_${params.index}`,
    iterationIndex: params.index,
    isWarmUp: params.isWarmUp ?? false,
    timestampIso: '2026-12-16T12:00:00.000Z',
    executionContext: {
      runId: 'run-1',
      correlationId: 'corr-1',
      benchmarkId: 'bench-1',
      stage: 'COMPONENT_RETRIEVAL',
    },
    configSnapshot: { concurrency: 2 },
    success: params.success ?? true,
  };
}

describe('AI-12.5.2: Performance Benchmark Contracts & Aggregation', () => {
  describe('1. Definition Validation', () => {
    it('accepts a valid benchmark definition', () => {
      expect(() => validateBenchmarkDefinition(makeValidDefinition())).not.toThrow();
    });

    it('rejects invalid benchmark configurations with BenchmarkConfigurationError', () => {
      expect(() =>
        validateBenchmarkDefinition(makeValidDefinition({ benchmarkId: '   ' })),
      ).toThrow(BenchmarkConfigurationError);

      expect(() =>
        validateBenchmarkDefinition(
          makeValidDefinition({ concurrency: 8, maxConcurrencyCeiling: 4 }),
        ),
      ).toThrow(BenchmarkConfigurationError);

      expect(() =>
        validateBenchmarkDefinition(makeValidDefinition({ measuredIterations: 0 })),
      ).toThrow(BenchmarkConfigurationError);

      expect(() =>
        validateBenchmarkDefinition(
          makeValidDefinition({
            timeoutPolicy: { iterationTimeoutMs: 10000, runTimeoutMs: 5000 },
          }),
        ),
      ).toThrow(BenchmarkConfigurationError);

      expect(() =>
        validateBenchmarkDefinition(
          makeValidDefinition({
            samplingConfig: { resourceSamplingEnabled: true, resourceSampleIntervalMs: 10 },
          }),
        ),
      ).toThrow(BenchmarkConfigurationError);
    });
  });

  describe('2. Empty Measurements & Percentile Reliability', () => {
    it('handles empty measurement arrays without fabricating stats', () => {
      const stats = aggregateMeasurementSamples({
        measurementName: 'component_retrieval.duration_ms',
        unit: 'ms',
        samples: [],
      });

      expect(stats.count).toBe(0);
      expect(stats.successCount).toBe(0);
      expect(stats.min).toBeNull();
      expect(stats.max).toBeNull();
      expect(stats.mean).toBeNull();
      expect(stats.p50).toBeNull();
      expect(stats.p95).toBeNull();
      expect(stats.p99).toBeNull();
      expect(stats.stdDev).toBeNull();
      expect(stats.reliability.p50Reliable).toBe(false);
      expect(stats.reliability.p95Reliable).toBe(false);
      expect(stats.reliability.p99Reliable).toBe(false);
    });

    it('marks p95 and p99 unavailable when sample size is insufficient', () => {
      const samples = [
        makeSample({ index: 0, duration: 999, isWarmUp: true }),
        ...Array.from({ length: 10 }, (_, idx) =>
          makeSample({ index: idx, duration: (idx + 1) * 10 }),
        ),
      ];

      const stats = aggregateMeasurementSamples({
        measurementName: 'component_retrieval.duration_ms',
        unit: 'ms',
        samples,
      });

      expect(stats.count).toBe(10);
      expect(stats.min).toBe(10);
      expect(stats.max).toBe(100);
      expect(stats.mean).toBe(55);
      expect(stats.p50).toBe(55);
      expect(stats.p95).toBeNull();
      expect(stats.p99).toBeNull();
      expect(stats.reliability.p50Reliable).toBe(true);
      expect(stats.reliability.p95Reliable).toBe(false);
      expect(stats.reliability.p99Reliable).toBe(false);
      expect(stats.reliability.reliabilityNote).toContain('p95 unavailable');
      expect(stats.reliability.reliabilityNote).toContain('p99 unavailable');
    });

    it('computes p95 and p99 accurately when N >= 100', () => {
      const samples = Array.from({ length: 100 }, (_, idx) =>
        makeSample({ index: idx, duration: idx + 1 }),
      );
      const stats = aggregateMeasurementSamples({
        measurementName: 'component_retrieval.duration_ms',
        unit: 'ms',
        samples,
      });

      expect(stats.count).toBe(100);
      expect(stats.p50).toBe(50.5);
      expect(stats.p95).toBe(95.05);
      expect(stats.p99).toBe(99.01);
      expect(stats.reliability.p95Reliable).toBe(true);
      expect(stats.reliability.p99Reliable).toBe(true);
      expect(stats.reliability.reliabilityNote).toBeNull();
      expect(computeLinearPercentile([], 50)).toBeNull();
    });
  });

  describe('3. Throughput & Resource Aggregation', () => {
    it('computes throughput in requests/s with explicit basis', () => {
      const tp = computeThroughputMetrics({
        completedRequests: 20,
        failedRequests: 5,
        measurementWindowMs: 2000,
        concurrency: 2,
      });
      expect(tp.unit).toBe('requests/s');
      expect(tp.attemptedRequests).toBe(25);
      expect(tp.requestsPerSecond).toBe(10);
      expect(tp.basis).toBe('COMPLETED_REQUESTS');
    });

    it('preserves unavailable resource measurements instead of coercing to zero', () => {
      const samples: ResourceSample[] = [
        {
          timestampIso: '2026-12-16T12:00:00.000Z',
          processRssBytes: { available: true, value: 150_000_000 },
          systemMemoryUsedBytes: { available: true, value: 8_000_000_000 },
          systemMemoryAvailableBytes: { available: true, value: 4_000_000_000 },
          gpuMemoryUsedBytes: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          gpuMemoryTotalBytes: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          gpuUtilizationPercent: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_ONLY' },
        },
        {
          timestampIso: '2026-12-16T12:00:01.000Z',
          processRssBytes: { available: true, value: 210_000_000 },
          systemMemoryUsedBytes: { available: true, value: 8_500_000_000 },
          systemMemoryAvailableBytes: { available: true, value: 3_500_000_000 },
          gpuMemoryUsedBytes: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          gpuMemoryTotalBytes: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          gpuUtilizationPercent: { available: false, reason: 'NVIDIA_SMI_UNAVAILABLE' },
          processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_ONLY' },
        },
      ];

      const peaks = aggregateResourceSamples(samples);
      expect(peaks.peakProcessRssBytes).toEqual({ available: true, value: 210_000_000 });
      expect(peaks.minSystemMemoryAvailableBytes).toEqual({
        available: true,
        value: 3_500_000_000,
      });
      expect(peaks.peakGpuMemoryUsedBytes).toEqual({
        available: false,
        reason: 'MEASUREMENT_UNAVAILABLE',
      });
      expect(peaks.peakGpuUtilizationPercent.available).toBe(false);
    });
  });
});
