import { BenchmarkObservation, BenchmarkStatisticalSummary } from './benchmark.types';

const MIN_P99_SAMPLE_SIZE = 100;

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

/**
 * Computes linear-interpolated percentile on a pre-sorted ascending numeric array.
 */
export function computePercentile(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) {
    return null;
  }
  if (sortedAsc.length === 1) {
    return round2(sortedAsc[0]!);
  }
  const index = (p / 100) * (sortedAsc.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  const lowerVal = sortedAsc[lower]!;
  const upperVal = sortedAsc[upper]!;
  return round2(lowerVal * (1 - weight) + upperVal * weight);
}

/**
 * Computes statistical summary strictly over measured observations (`isWarmUp === false`).
 * Failures and cancellations are always counted and never silently dropped.
 */
export function computeBenchmarkStatistics(params: {
  readonly observations: readonly BenchmarkObservation[];
  readonly elapsedWallMs: number;
  readonly throughputUnit?: string;
}): BenchmarkStatisticalSummary {
  const warmUpObservations = params.observations.filter((o) => o.isWarmUp);
  const measured = params.observations.filter((o) => !o.isWarmUp);

  const successful = measured.filter((o) => o.status === 'SUCCESS');
  const cancelled = measured.filter((o) => o.status === 'CANCELLED');
  const failed = measured.filter((o) => o.status === 'FAILED' || o.status === 'TIMEOUT');

  const sampleCount = measured.length;
  const successCount = successful.length;
  const cancelledCount = cancelled.length;
  const failureCount = failed.length + cancelledCount;
  const failureRate = sampleCount > 0 ? round4(failureCount / sampleCount) : 0;

  const durations = successful.map((o) => o.durationMs).sort((a, b) => a - b);

  const minMs = durations.length > 0 ? round2(durations[0]!) : null;
  const maxMs = durations.length > 0 ? round2(durations[durations.length - 1]!) : null;

  const meanMs =
    durations.length > 0
      ? round2(durations.reduce((acc, val) => acc + val, 0) / durations.length)
      : null;

  const medianMs = computePercentile(durations, 50);
  const p90Ms = computePercentile(durations, 90);
  const p95Ms = computePercentile(durations, 95);

  const hasEnoughForP99 = durations.length >= MIN_P99_SAMPLE_SIZE;
  const p99Ms = hasEnoughForP99 ? computePercentile(durations, 99) : null;
  const p99Note = hasEnoughForP99
    ? null
    : `N/A (insufficient sample size: ${durations.length} < ${MIN_P99_SAMPLE_SIZE})`;

  let stdDevMs: number | null = null;
  if (durations.length >= 2 && meanMs !== null) {
    const variance =
      durations.reduce((acc, val) => acc + Math.pow(val - meanMs, 2), 0) / durations.length;
    stdDevMs = round2(Math.sqrt(variance));
  }

  const safeElapsedMs = Math.max(1, params.elapsedWallMs);
  const throughputPerSec = round4((successCount / safeElapsedMs) * 1000);

  return {
    warmUpCount: warmUpObservations.length,
    sampleCount,
    successCount,
    failureCount,
    cancelledCount,
    failureRate,
    minMs,
    maxMs,
    meanMs,
    medianMs,
    p90Ms,
    p95Ms,
    p99Ms,
    p99Note,
    stdDevMs,
    elapsedWallMs: round2(params.elapsedWallMs),
    throughputPerSec,
    throughputUnit: params.throughputUnit ?? 'requests/s',
  };
}
