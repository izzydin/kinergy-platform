import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
import { AI_METRIC_NAMES, AiMetricName } from '../observability/ai-metrics.types';
import { AiMetricSnapshot } from '../observability/ai-metrics-registry';

export interface WindowMetricEvaluation {
  readonly status: 'OK' | 'INSUFFICIENT_DATA' | 'UNAVAILABLE';
  readonly value: number | null;
  readonly sampleCount: number;
}

interface CapturedMetricPoint {
  readonly capturedAtMs: number;
  readonly requestTotal: number;
  readonly requestFailed: number;
  readonly generationTotal: number;
  readonly generationFailed: number;
  readonly ingestionTerminalFailed: number;
  readonly histograms: ReadonlyMap<
    AiMetricName,
    {
      readonly count: number;
      readonly buckets: ReadonlyArray<{ readonly le: number; readonly cumulativeCount: number }>;
    }
  >;
}

const MAX_CAPTURED_SAMPLES = 60;

@Injectable()
export class AiMetricWindowSamplerService {
  private readonly samples: CapturedMetricPoint[] = [];

  constructor(
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public captureSample(nowMs = Date.now()): void {
    if (!this.metricsService || !this.metricsService.isEnabled()) {
      return;
    }

    const reqTotalSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    const reqFailedSnap = this.metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL,
    );
    const genDurSnap = this.metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.GENERATION_DURATION_MS,
    );
    const genFailSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_FAILURES);
    const ingFailSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES);

    const requestTotal = this.sumScalar(
      reqTotalSnap,
      (labels) => labels.status !== 'STARTED' && labels.status !== 'CANCELLED',
    );
    const requestFailed = Math.max(
      this.sumScalar(
        reqTotalSnap,
        (labels) => labels.status === 'FAILED' || labels.status === 'TIMEOUT',
      ),
      this.sumScalar(reqFailedSnap, (labels) => labels.error_category !== 'CLIENT_CANCELLED'),
    );
    const generationTotal = this.aggregateHistogram(genDurSnap).count;
    const generationFailed = this.sumScalar(
      genFailSnap,
      (labels) => labels.error_category !== 'CLIENT_CANCELLED',
    );
    const ingestionTerminalFailed = this.sumScalar(
      ingFailSnap,
      (labels) => labels.is_terminal === 'true',
    );

    const histograms = new Map<
      AiMetricName,
      {
        readonly count: number;
        readonly buckets: ReadonlyArray<{ readonly le: number; readonly cumulativeCount: number }>;
      }
    >();

    for (const metricName of [
      AI_METRIC_NAMES.REQUEST_DURATION_MS,
      AI_METRIC_NAMES.GENERATION_DURATION_MS,
      AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS,
    ] as const) {
      const snap = this.metricsService.getMetricSnapshot(metricName);
      histograms.set(metricName, this.aggregateHistogram(snap));
    }

    this.samples.push({
      capturedAtMs: nowMs,
      requestTotal,
      requestFailed,
      generationTotal,
      generationFailed,
      ingestionTerminalFailed,
      histograms,
    });

    if (this.samples.length > MAX_CAPTURED_SAMPLES) {
      this.samples.shift();
    }
  }

  public evaluateWindowMetric(
    metricName: AiMetricName,
    windowMs: number,
    minObservations: number,
    nowMs = Date.now(),
  ): WindowMetricEvaluation {
    if (!this.metricsService || !this.metricsService.isEnabled()) {
      return { status: 'UNAVAILABLE', value: null, sampleCount: 0 };
    }

    if (this.samples.length === 0) {
      this.captureSample(nowMs);
    }

    const latest = this.samples[this.samples.length - 1];
    if (!latest) {
      return { status: 'UNAVAILABLE', value: null, sampleCount: 0 };
    }

    const cutoffMs = nowMs - windowMs;
    // Use the latest sample at or before cutoffMs; if the process is younger than windowMs, baseline is 0.
    let baseline: CapturedMetricPoint | undefined;
    for (let i = this.samples.length - 2; i >= 0; i -= 1) {
      const candidate = this.samples[i];
      if (candidate && candidate.capturedAtMs <= cutoffMs) {
        baseline = candidate;
        break;
      }
    }

    if (metricName === AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL) {
      const totalDelta = this.safeDelta(latest.requestTotal, baseline?.requestTotal ?? 0);
      const failedDelta = this.safeDelta(latest.requestFailed, baseline?.requestFailed ?? 0);
      if (totalDelta < minObservations) {
        return { status: 'INSUFFICIENT_DATA', value: null, sampleCount: totalDelta };
      }
      const ratePct = Number(((failedDelta / totalDelta) * 100).toFixed(2));
      return { status: 'OK', value: ratePct, sampleCount: totalDelta };
    }

    if (metricName === AI_METRIC_NAMES.GENERATION_FAILURES) {
      const totalDelta = this.safeDelta(latest.generationTotal, baseline?.generationTotal ?? 0);
      const failedDelta = this.safeDelta(latest.generationFailed, baseline?.generationFailed ?? 0);
      if (totalDelta < minObservations) {
        return { status: 'INSUFFICIENT_DATA', value: null, sampleCount: totalDelta };
      }
      const ratePct = Number(((failedDelta / totalDelta) * 100).toFixed(2));
      return { status: 'OK', value: ratePct, sampleCount: totalDelta };
    }

    if (metricName === AI_METRIC_NAMES.INGESTION_FAILURES) {
      const failedDelta = this.safeDelta(
        latest.ingestionTerminalFailed,
        baseline?.ingestionTerminalFailed ?? 0,
      );
      return { status: 'OK', value: failedDelta, sampleCount: failedDelta };
    }

    const latestHist = latest.histograms.get(metricName);
    if (!latestHist) {
      return { status: 'UNAVAILABLE', value: null, sampleCount: 0 };
    }
    const baseHist = baseline?.histograms.get(metricName);
    const countDelta = this.safeDelta(latestHist.count, baseHist?.count ?? 0);
    if (countDelta < minObservations) {
      return { status: 'INSUFFICIENT_DATA', value: null, sampleCount: countDelta };
    }

    const p95 = this.estimatePercentileFromBuckets(latestHist.buckets, baseHist?.buckets, 0.95);
    return { status: 'OK', value: p95, sampleCount: countDelta };
  }

  private safeDelta(latest: number, earlier: number): number {
    // Guard against in-memory counter reset across process restarts
    if (latest < earlier) {
      return latest;
    }
    return latest - earlier;
  }

  private sumScalar(
    snap: AiMetricSnapshot | undefined,
    predicate: (labels: Readonly<Record<string, string>>) => boolean,
  ): number {
    if (!snap) return 0;
    let total = 0;
    for (const s of snap.scalarSeries) {
      if (predicate(s.labels)) {
        total += s.value;
      }
    }
    return total;
  }

  private aggregateHistogram(snap: AiMetricSnapshot | undefined): {
    readonly count: number;
    readonly buckets: ReadonlyArray<{ readonly le: number; readonly cumulativeCount: number }>;
  } {
    if (!snap || snap.histogramSeries.length === 0) {
      return { count: 0, buckets: [] };
    }

    let totalCount = 0;
    const bucketSums = new Map<number, number>();
    for (const series of snap.histogramSeries) {
      totalCount += series.count;
      for (const [leStr, cumulativeCount] of Object.entries(series.buckets)) {
        const le = leStr === '+Inf' ? Number.POSITIVE_INFINITY : Number(leStr);
        if (!Number.isNaN(le)) {
          bucketSums.set(le, (bucketSums.get(le) ?? 0) + cumulativeCount);
        }
      }
    }

    const buckets = Array.from(bucketSums.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([le, cumulativeCount]) => ({ le, cumulativeCount }));

    return { count: totalCount, buckets };
  }

  private estimatePercentileFromBuckets(
    latestBuckets: ReadonlyArray<{ readonly le: number; readonly cumulativeCount: number }>,
    baseBuckets:
      ReadonlyArray<{ readonly le: number; readonly cumulativeCount: number }> | undefined,
    quantile: number,
  ): number | null {
    if (latestBuckets.length === 0) return null;
    const baseMap = new Map<number, number>();
    for (const b of baseBuckets ?? []) {
      baseMap.set(b.le, b.cumulativeCount);
    }

    const deltas = latestBuckets.map((b) => ({
      le: b.le,
      cumulativeCount: this.safeDelta(b.cumulativeCount, baseMap.get(b.le) ?? 0),
    }));
    const total = deltas[deltas.length - 1]?.cumulativeCount ?? 0;
    if (total <= 0) return null;

    const targetRank = Math.ceil(total * quantile);
    for (const bucket of deltas) {
      if (bucket.cumulativeCount >= targetRank) {
        return Number.isFinite(bucket.le) ? bucket.le : (deltas[deltas.length - 2]?.le ?? 0);
      }
    }
    return null;
  }
}
