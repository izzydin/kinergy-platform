import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { IIngestionJobRepositoryPort, IngestionBacklogSummary } from '@kinergy-platform/core';
import { INGESTION_JOB_REPOSITORY } from '../ai.tokens';
import { HistogramSeriesSnapshot } from '../observability/ai-metrics-registry';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../observability/ai-metrics.types';
import {
  DurationDistributionSummary,
  IngestionOperationalReport,
  IngestionReportingWindow,
  StageDurationSummary,
  TelemetryAvailabilityStatus,
} from '../observability/ingestion-operational-report.types';

export const INGESTION_OPERATIONAL_REPORT_SERVICE = Symbol('INGESTION_OPERATIONAL_REPORT_SERVICE');

const WINDOW_MINUTES_MAP: Record<IngestionReportingWindow, number> = {
  '1h': 60,
  '24h': 1440,
  '7d': 10080,
};

const DEFAULT_STALE_AFTER_MS = 60_000;

@Injectable()
export class IngestionOperationalReportService {
  private readonly logger = new Logger(IngestionOperationalReportService.name);
  private readonly metricsService: AiMetricsService;

  constructor(
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly jobRepo: IIngestionJobRepositoryPort,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
  ) {
    this.metricsService = metricsService ?? new AiMetricsService();
  }

  public async getOperationalReport(params: {
    tenantId: string;
    window?: IngestionReportingWindow;
    lastMetricsRefreshAt?: Date | null;
    staleAfterMs?: number;
  }): Promise<IngestionOperationalReport> {
    const window: IngestionReportingWindow =
      params.window && params.window in WINDOW_MINUTES_MAP ? params.window : '1h';
    const windowMinutes = WINDOW_MINUTES_MAP[window];
    const staleAfterMs = params.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    const now = new Date();

    let backlogSummary: IngestionBacklogSummary | null = null;
    let persistenceStateAvailable = false;

    if (typeof this.jobRepo.getBacklogSummary === 'function') {
      try {
        backlogSummary = await this.jobRepo.getBacklogSummary(windowMinutes, params.tenantId);
        persistenceStateAvailable = true;
      } catch (err: unknown) {
        this.logger.warn(
          `Unable to query authoritative ingestion backlog summary: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const metricsEnabled = this.metricsService.isEnabled();
    const stateAvailability: TelemetryAvailabilityStatus = persistenceStateAvailable
      ? 'AVAILABLE'
      : 'UNAVAILABLE';

    const lastRefresh =
      params.lastMetricsRefreshAt !== undefined
        ? params.lastMetricsRefreshAt
        : (backlogSummary?.measuredAt ?? null);
    const isStale =
      !persistenceStateAvailable ||
      !metricsEnabled ||
      (lastRefresh !== null && now.getTime() - lastRefresh.getTime() > staleAfterMs);

    const overallAvailability: TelemetryAvailabilityStatus =
      !persistenceStateAvailable && !metricsEnabled
        ? 'UNAVAILABLE'
        : persistenceStateAvailable && metricsEnabled
          ? isStale
            ? 'DEGRADED'
            : 'AVAILABLE'
          : 'DEGRADED';

    const queueWaitSummary = metricsEnabled
      ? this.summarizeHistogram(
          this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_WAIT_DURATION_MS)
            ?.histogramSeries,
        )
      : null;

    const totalDurationSummary = metricsEnabled
      ? this.summarizeHistogram(
          this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_DURATION_MS)
            ?.histogramSeries,
        )
      : null;

    const stageDurations = metricsEnabled ? this.summarizeStageDurations() : [];

    const failedVolume = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.INGESTION_FAILURES, { is_terminal: 'true' })
      : null;
    const transientFailures = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.INGESTION_FAILURES, { is_terminal: 'false' })
      : null;
    const retryAttempts = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL)
      : null;
    const exhaustedJobs = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.INGESTION_FAILURES, {
          is_terminal: 'true',
          error_code: 'MAX_ATTEMPTS_EXCEEDED',
        })
      : null;

    const indexedDocuments = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL, { outcome: 'READY' })
      : null;
    const persistedChunks = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL)
      : null;
    const embeddingFailures = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.EMBEDDING_FAILURES)
      : null;
    const vectorPersistenceFailures = metricsEnabled
      ? this.sumCounter(AI_METRIC_NAMES.INGESTION_STAGE_FAILURES_TOTAL, {
          stage: 'VECTOR_PERSISTENCE',
        })
      : null;

    return {
      window,
      windowMinutes,
      generatedAt: now.toISOString(),
      scope: 'TENANT',
      jobState: {
        availability: stateAvailability,
        pending: backlogSummary ? backlogSummary.pendingUploaded : null,
        retryPending: backlogSummary ? backlogSummary.retryPending : null,
        running: backlogSummary ? backlogSummary.running : null,
        completed: backlogSummary ? backlogSummary.completed : null,
        failed: backlogSummary ? backlogSummary.terminalFailed : null,
        cancelled: backlogSummary ? backlogSummary.cancelled : null,
      },
      backlog: {
        availability: stateAvailability,
        pendingCount: backlogSummary
          ? backlogSummary.pendingUploaded + backlogSummary.retryPending
          : null,
        oldestPendingAgeMs: backlogSummary ? backlogSummary.oldestPendingAgeMs : null,
        queueWaitDuration: queueWaitSummary,
      },
      processing: {
        source: metricsEnabled ? 'PROCESS_LOCAL_METRICS' : 'UNAVAILABLE',
        historicalAggregationSupported: false,
        completedInWindow: backlogSummary ? backlogSummary.completedInWindow : null,
        totalDuration: totalDurationSummary,
        stageDurations,
        failedVolume,
      },
      retries: {
        source: metricsEnabled ? 'PROCESS_LOCAL_METRICS' : 'UNAVAILABLE',
        retryAttempts,
        exhaustedJobs,
        transientFailures,
      },
      indexing: {
        source: metricsEnabled ? 'PROCESS_LOCAL_METRICS' : 'UNAVAILABLE',
        indexedDocuments,
        persistedChunks,
        embeddingFailures,
        vectorPersistenceFailures,
      },
      health: {
        telemetryAvailability: overallAvailability,
        persistenceStateAvailable,
        processLocalMetricsAvailable: metricsEnabled,
        lastSuccessfulProcessingAt: backlogSummary?.lastCompletedAt
          ? backlogSummary.lastCompletedAt.toISOString()
          : null,
        lastMetricsRefreshAt: lastRefresh ? lastRefresh.toISOString() : null,
        isStale,
        staleAfterMs,
      },
    };
  }

  private sumCounter(
    metricName: (typeof AI_METRIC_NAMES)[keyof typeof AI_METRIC_NAMES],
    filterLabels?: Record<string, string>,
  ): number {
    const snap = this.metricsService.getMetricSnapshot(metricName);
    if (!snap) return 0;

    return snap.scalarSeries.reduce((total, point) => {
      if (filterLabels) {
        for (const [k, v] of Object.entries(filterLabels)) {
          if (point.labels[k] !== v) return total;
        }
      }
      return total + point.value;
    }, 0);
  }

  private summarizeHistogram(
    series: readonly HistogramSeriesSnapshot[] | undefined,
  ): DurationDistributionSummary | null {
    if (!series || series.length === 0) {
      return { sampleCount: 0, totalMs: 0, avgMs: null };
    }

    let sampleCount = 0;
    let sum = 0;

    for (const point of series) {
      sampleCount += point.count;
      sum += point.sum;
    }

    return {
      sampleCount,
      totalMs: Math.round(sum * 100) / 100,
      avgMs: sampleCount > 0 ? Math.round((sum / sampleCount) * 100) / 100 : null,
    };
  }

  private summarizeStageDurations(): StageDurationSummary[] {
    const snap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    if (!snap || snap.histogramSeries.length === 0) return [];

    const byStage = new Map<string, { count: number; sum: number }>();
    for (const point of snap.histogramSeries) {
      const stage = point.labels.stage ?? 'UNKNOWN';
      const prev = byStage.get(stage) ?? { count: 0, sum: 0 };
      byStage.set(stage, {
        count: prev.count + point.count,
        sum: prev.sum + point.sum,
      });
    }

    return Array.from(byStage.entries()).map(([stage, stats]) => ({
      stage,
      sampleCount: stats.count,
      totalMs: Math.round(stats.sum * 100) / 100,
      avgMs: stats.count > 0 ? Math.round((stats.sum / stats.count) * 100) / 100 : null,
    }));
  }
}
