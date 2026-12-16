import { OptionalMeasurement } from './evaluation-contracts';
import {
  BenchmarkAggregateStatistics,
  BenchmarkMeasurementSample,
  BenchmarkThroughputMetrics,
  MeasurementUnit,
  ResourceDeltaSummary,
  ResourcePeakSummary,
  ResourceSample,
} from './performance-benchmark.contracts';

export const MIN_SAMPLE_SIZE_P95 = 20;
export const MIN_SAMPLE_SIZE_P99 = 100;

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

/**
 * Computes linear-interpolated percentile over a pre-sorted ascending numeric array.
 * Returns null if the array is empty.
 */
export function computeLinearPercentile(
  sortedAsc: readonly number[],
  percentile: number,
): number | null {
  if (sortedAsc.length === 0) {
    return null;
  }
  if (sortedAsc.length === 1) {
    return round2(sortedAsc[0]!);
  }
  const index = (percentile / 100) * (sortedAsc.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  const lowerVal = sortedAsc[lower]!;
  const upperVal = sortedAsc[upper]!;
  return round2(lowerVal * (1 - weight) + upperVal * weight);
}

/**
 * Aggregates measurement samples for a specific measurementName.
 * Excludes warm-up samples by default and explicitly marks insufficient sample sizes
 * rather than silently reporting unreliable tail percentiles.
 */
export function aggregateMeasurementSamples(params: {
  readonly measurementName: string;
  readonly unit: MeasurementUnit;
  readonly samples: readonly BenchmarkMeasurementSample[];
  readonly excludeWarmUp?: boolean;
}): BenchmarkAggregateStatistics {
  const excludeWarmUp = params.excludeWarmUp ?? true;
  const scoped = params.samples.filter(
    (s) => s.measurementName === params.measurementName && (!excludeWarmUp || !s.isWarmUp),
  );

  const count = scoped.length;
  const successfulValues = scoped
    .filter((s) => s.success && Number.isFinite(s.duration))
    .map((s) => s.duration)
    .sort((a, b) => a - b);

  const successCount = successfulValues.length;
  const failureCount = count - successCount;
  const failureRate = count > 0 ? round4(failureCount / count) : 0;

  if (successCount === 0) {
    return {
      measurementName: params.measurementName,
      unit: params.unit,
      count,
      successCount: 0,
      failureCount,
      failureRate,
      min: null,
      max: null,
      mean: null,
      p50: null,
      p95: null,
      p99: null,
      stdDev: null,
      reliability: {
        p50Reliable: false,
        p95Reliable: false,
        p99Reliable: false,
        minSampleSizeForP95: MIN_SAMPLE_SIZE_P95,
        minSampleSizeForP99: MIN_SAMPLE_SIZE_P99,
        reliabilityNote:
          count === 0
            ? 'No measured samples collected.'
            : 'All measured samples failed; no latency distribution available.',
      },
    };
  }

  const min = round2(successfulValues[0]!);
  const max = round2(successfulValues[successCount - 1]!);
  const mean = round2(successfulValues.reduce((acc, v) => acc + v, 0) / successCount);

  const p50Reliable = successCount >= 1;
  const p95Reliable = successCount >= MIN_SAMPLE_SIZE_P95;
  const p99Reliable = successCount >= MIN_SAMPLE_SIZE_P99;

  const p50 = computeLinearPercentile(successfulValues, 50);
  const p95 = p95Reliable ? computeLinearPercentile(successfulValues, 95) : null;
  const p99 = p99Reliable ? computeLinearPercentile(successfulValues, 99) : null;

  let stdDev: number | null = null;
  if (successCount >= 2) {
    const variance =
      successfulValues.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / successCount;
    stdDev = round2(Math.sqrt(variance));
  }

  const notes: string[] = [];
  if (!p95Reliable) {
    notes.push(`p95 unavailable: sample size ${successCount} < ${MIN_SAMPLE_SIZE_P95}`);
  }
  if (!p99Reliable) {
    notes.push(`p99 unavailable: sample size ${successCount} < ${MIN_SAMPLE_SIZE_P99}`);
  }

  return {
    measurementName: params.measurementName,
    unit: params.unit,
    count,
    successCount,
    failureCount,
    failureRate,
    min,
    max,
    mean,
    p50,
    p95,
    p99,
    stdDev,
    reliability: {
      p50Reliable,
      p95Reliable,
      p99Reliable,
      minSampleSizeForP95: MIN_SAMPLE_SIZE_P95,
      minSampleSizeForP99: MIN_SAMPLE_SIZE_P99,
      reliabilityNote: notes.length > 0 ? notes.join('; ') : null,
    },
  };
}

/**
 * Computes throughput strictly over the measured wall-clock window.
 */
export function computeThroughputMetrics(params: {
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly measurementWindowMs: number;
  readonly concurrency: number;
  readonly basis?: 'COMPLETED_REQUESTS' | 'ATTEMPTED_REQUESTS';
}): BenchmarkThroughputMetrics {
  const basis = params.basis ?? 'COMPLETED_REQUESTS';
  const attemptedRequests = params.completedRequests + params.failedRequests;
  const numerator = basis === 'ATTEMPTED_REQUESTS' ? attemptedRequests : params.completedRequests;
  const safeWindowMs = params.measurementWindowMs > 0 ? params.measurementWindowMs : 0;
  const requestsPerSecond = safeWindowMs > 0 ? round4((numerator / safeWindowMs) * 1000) : 0;

  return {
    completedRequests: params.completedRequests,
    attemptedRequests,
    failedRequests: params.failedRequests,
    requestsPerSecond,
    unit: 'requests/s',
    measurementWindowMs: round2(safeWindowMs),
    concurrency: params.concurrency,
    basis,
  };
}

function aggregateOptionalPeak(
  measurements: readonly OptionalMeasurement<number>[],
  mode: 'max' | 'min',
  unavailableReason: string,
): OptionalMeasurement<number> {
  const availableValues = measurements
    .filter((m): m is { readonly available: true; readonly value: number } => m.available)
    .map((m) => m.value)
    .filter((v) => Number.isFinite(v));

  if (availableValues.length === 0) {
    return { available: false, reason: unavailableReason };
  }

  const value = mode === 'max' ? Math.max(...availableValues) : Math.min(...availableValues);
  return { available: true, value };
}

/**
 * Aggregates timestamped resource samples into peak values without turning
 * unavailable measurements into zero.
 */
export function aggregateResourceSamples(samples: readonly ResourceSample[]): ResourcePeakSummary {
  const reason = samples.length === 0 ? 'NO_RESOURCE_SAMPLES' : 'MEASUREMENT_UNAVAILABLE';
  return {
    peakProcessRssBytes: aggregateOptionalPeak(
      samples.map((s) => s.processRssBytes),
      'max',
      reason,
    ),
    peakSystemMemoryUsedBytes: aggregateOptionalPeak(
      samples.map((s) => s.systemMemoryUsedBytes),
      'max',
      reason,
    ),
    minSystemMemoryAvailableBytes: aggregateOptionalPeak(
      samples.map((s) => s.systemMemoryAvailableBytes),
      'min',
      reason,
    ),
    peakSystemMemoryUtilizationPercent: aggregateOptionalPeak(
      samples.map(
        (s) =>
          s.systemMemoryUtilizationPercent ?? {
            available: false,
            reason: 'MEASUREMENT_UNAVAILABLE',
          },
      ),
      'max',
      reason,
    ),
    peakGpuMemoryUsedBytes: aggregateOptionalPeak(
      samples.map((s) => s.gpuMemoryUsedBytes),
      'max',
      reason,
    ),
    minGpuMemoryFreeBytes: aggregateOptionalPeak(
      samples.map(
        (s) =>
          s.gpuMemoryFreeBytes ?? {
            available: false,
            reason: 'MEASUREMENT_UNAVAILABLE',
          },
      ),
      'min',
      reason,
    ),
    peakGpuUtilizationPercent: aggregateOptionalPeak(
      samples.map((s) => s.gpuUtilizationPercent),
      'max',
      reason,
    ),
    gpuMemoryTotalBytes: aggregateOptionalPeak(
      samples.map((s) => s.gpuMemoryTotalBytes),
      'max',
      reason,
    ),
  };
}

function computeOptionalDelta(
  initialVal: OptionalMeasurement<number> | undefined,
  finalVal: OptionalMeasurement<number> | undefined,
): OptionalMeasurement<number> {
  if (!initialVal || !finalVal) {
    return { available: false, reason: 'INITIAL_OR_FINAL_SAMPLE_MISSING' };
  }
  if (!initialVal.available) {
    return initialVal;
  }
  if (!finalVal.available) {
    return finalVal;
  }
  return { available: true, value: finalVal.value - initialVal.value };
}

/**
 * Computes resource deltas (final - initial) without fabricating deltas when either
 * endpoint sample is unavailable.
 */
export function computeResourceDeltas(
  initialSample: ResourceSample | null | undefined,
  finalSample: ResourceSample | null | undefined,
): ResourceDeltaSummary {
  if (!initialSample || !finalSample) {
    const missing: OptionalMeasurement<number> = {
      available: false,
      reason: 'INITIAL_OR_FINAL_SAMPLE_MISSING',
    };
    return {
      processRssDeltaBytes: missing,
      systemMemoryUsedDeltaBytes: missing,
      gpuMemoryUsedDeltaBytes: missing,
    };
  }
  return {
    processRssDeltaBytes: computeOptionalDelta(
      initialSample.processRssBytes,
      finalSample.processRssBytes,
    ),
    systemMemoryUsedDeltaBytes: computeOptionalDelta(
      initialSample.systemMemoryUsedBytes,
      finalSample.systemMemoryUsedBytes,
    ),
    gpuMemoryUsedDeltaBytes: computeOptionalDelta(
      initialSample.gpuMemoryUsedBytes,
      finalSample.gpuMemoryUsedBytes,
    ),
  };
}
