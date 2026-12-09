import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import {
  AI_METRICS_SERVICE,
  AI_METRIC_NAMES,
  AiMetricSnapshot,
  AiMetricsService,
  AiMonitoringDashboardSnapshot,
  AiRequestSummaryGroup,
  HistogramBucketEntry,
  IngestionSummaryGroup,
  MonitoringTimeRangeQuery,
  RagPerformanceGroup,
  RecentOperationalErrorsGroup,
  ResolvedMonitoringTimeRange,
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
  TelemetryDataAvailability,
} from '../observability';
import { AiHealthService } from './ai-health.service';
import {
  INGESTION_OPERATIONAL_REPORT_SERVICE,
  IngestionOperationalReportService,
} from './ingestion-operational-report.service';

const MAX_TIME_RANGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const WINDOW_MS: Record<'15m' | '1h' | '24h' | '7d', number> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};
const DEFAULT_INTERVAL_MINUTES: Record<'15m' | '1h' | '24h' | '7d', number> = {
  '15m': 1,
  '1h': 5,
  '24h': 60,
  '7d': 360,
};

@Injectable()
export class AiMonitoringService {
  constructor(
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
    @Optional()
    private readonly healthService?: AiHealthService,
    @Optional()
    @Inject(INGESTION_OPERATIONAL_REPORT_SERVICE)
    private readonly ingestionReportService?: IngestionOperationalReportService,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    private readonly structuredLogger?: StructuredAiLoggerService,
  ) {}

  public resolveTimeRange(
    query: MonitoringTimeRangeQuery,
    nowMs = Date.now(),
  ): ResolvedMonitoringTimeRange {
    if (
      query.intervalMinutes !== undefined &&
      (!Number.isFinite(query.intervalMinutes) ||
        query.intervalMinutes < 1 ||
        query.intervalMinutes > 1440)
    ) {
      throw new BadRequestException('intervalMinutes must be between 1 and 1440.');
    }

    const windowKey = query.window && query.window in WINDOW_MS ? query.window : '1h';
    if (query.window && !(query.window in WINDOW_MS)) {
      throw new BadRequestException(`Unsupported monitoring window '${query.window}'.`);
    }

    const intervalMinutes = Math.trunc(
      query.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES[windowKey],
    );

    if (query.startAt || query.endAt) {
      if (!query.startAt || !query.endAt) {
        throw new BadRequestException('Both startAt and endAt must be provided together.');
      }
      const startMs = Date.parse(query.startAt);
      const endMs = Date.parse(query.endAt);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        throw new BadRequestException('Invalid ISO-8601 timestamp in startAt or endAt.');
      }
      if (startMs >= endMs) {
        throw new BadRequestException('startAt must be strictly earlier than endAt.');
      }
      if (endMs - startMs > MAX_TIME_RANGE_MS) {
        throw new BadRequestException('Requested time range exceeds maximum of 7 days.');
      }
      if (endMs > nowMs + MAX_FUTURE_SKEW_MS) {
        throw new BadRequestException('endAt cannot be in the future.');
      }
      return {
        startAt: new Date(startMs).toISOString(),
        endAt: new Date(endMs).toISOString(),
        window: query.window ? windowKey : 'custom',
        intervalMinutes,
        timezone: 'UTC',
      };
    }

    const endMs = nowMs;
    const startMs = endMs - WINDOW_MS[windowKey];
    return {
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      window: windowKey,
      intervalMinutes,
      timezone: 'UTC',
    };
  }

  public async getDashboardOverview(params: {
    readonly query: MonitoringTimeRangeQuery;
    readonly tenantId?: string;
    readonly nowMs?: number;
  }): Promise<AiMonitoringDashboardSnapshot> {
    const nowMs = params.nowMs ?? Date.now();
    const timeRange = this.resolveTimeRange(params.query, nowMs);
    const errorLimit = Math.min(Math.max(1, Math.trunc(params.query.errorLimit ?? 20)), 50);
    const ingestionWindow: '1h' | '24h' | '7d' =
      timeRange.window === 'custom' || timeRange.window === '15m'
        ? this.mapDurationToIngestionWindow(
            Date.parse(timeRange.endAt) - Date.parse(timeRange.startAt),
          )
        : timeRange.window;

    const partialFailures: string[] = [];

    const [healthResult, ingestionResult] = await Promise.allSettled([
      this.healthService
        ? this.healthService.getOperationalHealthReport({
            nowMs,
            tenantId: params.tenantId,
          })
        : Promise.resolve(null),
      this.ingestionReportService && params.tenantId
        ? this.ingestionReportService.getOperationalReport({
            tenantId: params.tenantId,
            window: ingestionWindow,
          })
        : Promise.resolve(null),
    ]);

    let health = null;
    if (healthResult.status === 'fulfilled') {
      health = healthResult.value;
    } else {
      partialFailures.push('health');
    }

    const aiRequests = this.buildAiRequestsGroup();
    const ragPerformance = this.buildRagPerformanceGroup();

    let ingestion: IngestionSummaryGroup;
    if (ingestionResult.status === 'rejected') {
      partialFailures.push('ingestion');
      ingestion = {
        availability: 'UNAVAILABLE',
        window: ingestionWindow,
        uploadedDocuments: null,
        pendingJobs: null,
        activeJobs: null,
        indexedDocuments: null,
        failedJobs: null,
        retryAttempts: null,
        throughputPerHour: null,
        stageDurationsMs: {},
      };
    } else if (!ingestionResult.value) {
      ingestion = {
        availability: params.tenantId ? 'UNAVAILABLE' : 'UNSUPPORTED',
        window: ingestionWindow,
        uploadedDocuments: null,
        pendingJobs: null,
        activeJobs: null,
        indexedDocuments: null,
        failedJobs: null,
        retryAttempts: null,
        throughputPerHour: null,
        stageDurationsMs: {},
      };
    } else {
      const ing = ingestionResult.value;
      const stageDurationsMs: Record<string, { count: number; averageMs: number | null }> = {};
      for (const st of ing.processing.stageDurations) {
        stageDurationsMs[st.stage] = {
          count: st.sampleCount,
          averageMs: st.avgMs,
        };
      }
      const completed = ing.processing.completedInWindow;
      const throughputPerHour =
        completed !== null && ing.windowMinutes > 0
          ? Number(((completed / ing.windowMinutes) * 60).toFixed(2))
          : null;

      ingestion = {
        availability:
          ing.health.telemetryAvailability === 'AVAILABLE'
            ? 'AVAILABLE'
            : ing.health.telemetryAvailability === 'DEGRADED'
              ? 'PARTIAL'
              : 'UNAVAILABLE',
        window: ingestionWindow,
        uploadedDocuments: this.sumMetricScalar(
          this.metricsService?.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL),
          (labels) => labels.outcome === 'ACCEPTED',
        ),
        pendingJobs: ing.jobState.pending,
        activeJobs: ing.jobState.running,
        indexedDocuments: ing.indexing.indexedDocuments,
        failedJobs: ing.jobState.failed,
        retryAttempts: ing.retries.retryAttempts,
        throughputPerHour,
        stageDurationsMs,
      };
    }

    const recentErrors = this.buildRecentErrorsGroup(
      errorLimit,
      Date.parse(timeRange.startAt),
      Date.parse(timeRange.endAt),
    );

    if (aiRequests.availability === 'UNAVAILABLE') {
      partialFailures.push('metrics');
    }

    const overallAvailability: TelemetryDataAvailability =
      partialFailures.length > 0 || health?.freshness.isStale
        ? health?.freshness.isStale && partialFailures.length === 0
          ? 'STALE'
          : 'PARTIAL'
        : aiRequests.availability === 'NO_OBSERVATIONS' &&
            ragPerformance.availability === 'NO_OBSERVATIONS'
          ? 'AVAILABLE'
          : 'AVAILABLE';

    return {
      timeRange,
      overallAvailability,
      partialFailures,
      aiRequests,
      ragPerformance,
      ingestion,
      health,
      recentErrors,
      generatedAt: new Date(nowMs).toISOString(),
    };
  }

  private buildAiRequestsGroup(): AiRequestSummaryGroup {
    if (!this.metricsService || !this.metricsService.isEnabled()) {
      return {
        availability: 'UNAVAILABLE',
        scope: 'CURRENT_PROCESS',
        totalRequests: null,
        successfulRequests: null,
        failedRequests: null,
        failureRatePercent: null,
        averageDurationMs: null,
        durationBuckets: [],
        volumeOverTimeSupported: false,
      };
    }

    const totalSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    const failedSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
    const durationSnap = this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUEST_DURATION_MS);

    const isStartStatus = (s?: string) => s === 'STARTED' || s === 'accepted' || s === 'ACCEPTED';
    const terminalRequests =
      this.sumMetricScalar(totalSnap, (labels) => !isStartStatus(labels.status)) ?? 0;
    const startedRequests =
      this.sumMetricScalar(totalSnap, (labels) => isStartStatus(labels.status)) ?? 0;
    const totalRequests = terminalRequests > 0 ? terminalRequests : startedRequests;
    const failedFromTotal = this.sumMetricScalar(
      totalSnap,
      (labels) => labels.status === 'FAILED' || labels.status === 'TIMEOUT',
    );
    const failedExplicit = this.sumMetricScalar(failedSnap);
    const failedRequests = Math.max(failedFromTotal ?? 0, failedExplicit ?? 0);
    const successfulRequests =
      this.sumMetricScalar(totalSnap, (labels) => labels.status === 'SUCCESS') ??
      Math.max(0, totalRequests - failedRequests);

    const { count: durCount, sum: durSum, buckets } = this.aggregateHistogram(durationSnap);

    if (totalRequests === 0 && durCount === 0) {
      return {
        availability: 'NO_OBSERVATIONS',
        scope: 'CURRENT_PROCESS',
        totalRequests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        failureRatePercent: null,
        averageDurationMs: null,
        durationBuckets: buckets,
        volumeOverTimeSupported: false,
      };
    }

    return {
      availability: 'AVAILABLE',
      scope: 'CURRENT_PROCESS',
      totalRequests,
      successfulRequests,
      failedRequests,
      failureRatePercent:
        totalRequests > 0 ? Number(((failedRequests / totalRequests) * 100).toFixed(2)) : null,
      averageDurationMs: durCount > 0 ? Number((durSum / durCount).toFixed(2)) : null,
      durationBuckets: buckets,
      volumeOverTimeSupported: false,
    };
  }

  private buildRagPerformanceGroup(): RagPerformanceGroup {
    if (!this.metricsService || !this.metricsService.isEnabled()) {
      return {
        availability: 'UNAVAILABLE',
        scope: 'CURRENT_PROCESS',
        embedding: { count: null, averageDurationMs: null },
        retrieval: {
          count: null,
          averageDurationMs: null,
          failureCount: null,
          emptyCount: null,
          averageChunks: null,
          stageBreakdown: {},
        },
        generation: {
          count: null,
          averageDurationMs: null,
          failureCount: null,
          ttftCount: null,
          averageTtftMs: null,
          promptTokens: null,
          completionTokens: null,
          streamingOutcomes: {},
        },
      };
    }

    const embedDur = this.aggregateHistogram(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.EMBEDDING_DURATION_MS),
    );
    const retrievalSnap = this.metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.RETRIEVAL_DURATION_MS,
    );
    const retrievalDur = this.aggregateHistogram(retrievalSnap);
    const retrievalStageMap = new Map<string, { count: number; sum: number }>();
    for (const series of retrievalSnap?.histogramSeries ?? []) {
      const stage = series.labels.stage ?? 'total';
      const prev = retrievalStageMap.get(stage) ?? { count: 0, sum: 0 };
      retrievalStageMap.set(stage, {
        count: prev.count + series.count,
        sum: prev.sum + series.sum,
      });
    }
    const stageBreakdown: Record<
      string,
      { readonly count: number; readonly averageDurationMs: number | null }
    > = {};
    for (const [stage, stats] of retrievalStageMap.entries()) {
      stageBreakdown[stage] = {
        count: stats.count,
        averageDurationMs: stats.count > 0 ? Number((stats.sum / stats.count).toFixed(2)) : null,
      };
    }
    const chunksHist = this.aggregateHistogram(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS),
    );
    const retrievalFailures =
      this.sumHistogramCount(
        this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS),
        (labels) => labels.status === 'FAILED' || labels.status === 'ERROR',
      ) ?? 0;
    const emptyRetrievals =
      this.sumHistogramCount(
        this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS),
        (labels) => labels.is_empty === 'true',
      ) ?? 0;

    const genDur = this.aggregateHistogram(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS),
    );
    const ttftDur = this.aggregateHistogram(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS),
    );
    const genFailures =
      this.sumMetricScalar(
        this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_FAILURES),
      ) ?? 0;
    const promptTokens = this.sumMetricScalar(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.PROMPT_TOKENS),
    );
    const completionTokens = this.sumMetricScalar(
      this.metricsService.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS),
    );

    const streamingSnap = this.metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.STREAMING_DURATION_MS,
    );
    const streamingOutcomes: Record<string, number> = {};
    for (const series of streamingSnap?.histogramSeries ?? []) {
      const outcome = series.labels.outcome ?? 'unknown';
      streamingOutcomes[outcome] = (streamingOutcomes[outcome] ?? 0) + series.count;
    }

    const totalObs = embedDur.count + retrievalDur.count + genDur.count + ttftDur.count;
    return {
      availability: totalObs === 0 ? 'NO_OBSERVATIONS' : 'AVAILABLE',
      scope: 'CURRENT_PROCESS',
      embedding: {
        count: embedDur.count,
        averageDurationMs:
          embedDur.count > 0 ? Number((embedDur.sum / embedDur.count).toFixed(2)) : null,
      },
      retrieval: {
        count: retrievalDur.count,
        averageDurationMs:
          retrievalDur.count > 0
            ? Number((retrievalDur.sum / retrievalDur.count).toFixed(2))
            : null,
        failureCount: retrievalFailures,
        emptyCount: emptyRetrievals,
        averageChunks:
          chunksHist.count > 0 ? Number((chunksHist.sum / chunksHist.count).toFixed(2)) : null,
        stageBreakdown,
      },
      generation: {
        count: genDur.count,
        averageDurationMs: genDur.count > 0 ? Number((genDur.sum / genDur.count).toFixed(2)) : null,
        failureCount: genFailures,
        ttftCount: ttftDur.count,
        averageTtftMs: ttftDur.count > 0 ? Number((ttftDur.sum / ttftDur.count).toFixed(2)) : null,
        promptTokens,
        completionTokens,
        streamingOutcomes,
      },
    };
  }

  private buildRecentErrorsGroup(
    limit: number,
    startMs: number,
    endMs: number,
  ): RecentOperationalErrorsGroup {
    if (!this.structuredLogger) {
      return {
        availability: 'UNAVAILABLE',
        totalReturned: 0,
        limit,
        items: [],
      };
    }

    const incidents = this.structuredLogger.getRecentIncidents({
      limit,
      startMs,
      endMs,
    });

    const items = incidents.map((inc) => ({
      timestamp: inc.timestamp,
      category: inc.event,
      component: inc.component,
      stage: inc.stage,
      errorCategory: inc.errorCategory,
      errorCode: inc.errorCode,
      severity: inc.severity,
      outcome: inc.outcome,
      correlationId: inc.correlationId,
    }));

    return {
      availability: items.length === 0 ? 'NO_OBSERVATIONS' : 'AVAILABLE',
      totalReturned: items.length,
      limit,
      items,
    };
  }

  private sumMetricScalar(
    snap: AiMetricSnapshot | undefined,
    predicate?: (labels: Readonly<Record<string, string>>) => boolean,
  ): number | null {
    if (!snap) return null;
    let total = 0;
    let matched = false;
    for (const s of snap.scalarSeries) {
      if (!predicate || predicate(s.labels)) {
        total += s.value;
        matched = true;
      }
    }
    return matched ? total : snap.scalarSeries.length === 0 ? 0 : 0;
  }

  private sumHistogramCount(
    snap: AiMetricSnapshot | undefined,
    predicate?: (labels: Readonly<Record<string, string>>) => boolean,
  ): number | null {
    if (!snap) return null;
    let total = 0;
    for (const h of snap.histogramSeries) {
      if (!predicate || predicate(h.labels)) {
        total += h.count;
      }
    }
    return total;
  }

  private aggregateHistogram(snap: AiMetricSnapshot | undefined): {
    count: number;
    sum: number;
    buckets: HistogramBucketEntry[];
  } {
    if (!snap) {
      return { count: 0, sum: 0, buckets: [] };
    }
    let count = 0;
    let sum = 0;
    const bucketMap = new Map<string, number>();
    for (const h of snap.histogramSeries) {
      count += h.count;
      sum += h.sum;
      for (const [le, bCount] of Object.entries(h.buckets)) {
        bucketMap.set(le, (bucketMap.get(le) ?? 0) + bCount);
      }
    }
    const buckets: HistogramBucketEntry[] = Array.from(bucketMap.entries()).map(([le, c]) => ({
      le,
      count: c,
    }));
    return { count, sum, buckets };
  }

  private mapDurationToIngestionWindow(durationMs: number): '1h' | '24h' | '7d' {
    if (durationMs <= WINDOW_MS['1h']) return '1h';
    if (durationMs <= WINDOW_MS['24h']) return '24h';
    return '7d';
  }
}
