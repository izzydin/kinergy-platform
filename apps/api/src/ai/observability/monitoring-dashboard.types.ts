import { AiOperationalHealthReport } from './operational-health.types';

export type TelemetryDataAvailability =
  'AVAILABLE' | 'NO_OBSERVATIONS' | 'UNSUPPORTED' | 'UNAVAILABLE' | 'STALE' | 'PARTIAL';

export type MonitoringTimeRangeWindow = '15m' | '1h' | '24h' | '7d' | 'custom';

export interface MonitoringTimeRangeQuery {
  readonly window?: '15m' | '1h' | '24h' | '7d';
  readonly startAt?: string;
  readonly endAt?: string;
  readonly intervalMinutes?: number;
  readonly errorLimit?: number;
}

export interface ResolvedMonitoringTimeRange {
  readonly startAt: string;
  readonly endAt: string;
  readonly window: MonitoringTimeRangeWindow;
  readonly intervalMinutes: number;
  readonly timezone: 'UTC';
}

export interface HistogramBucketEntry {
  readonly le: string;
  readonly count: number;
}

export interface AiRequestSummaryGroup {
  readonly availability: TelemetryDataAvailability;
  readonly scope: 'CURRENT_PROCESS';
  readonly totalRequests: number | null;
  readonly successfulRequests: number | null;
  readonly failedRequests: number | null;
  readonly failureRatePercent: number | null;
  readonly averageDurationMs: number | null;
  readonly durationBuckets: readonly HistogramBucketEntry[];
  readonly volumeOverTimeSupported: false;
}

export interface RagPerformanceGroup {
  readonly availability: TelemetryDataAvailability;
  readonly scope: 'CURRENT_PROCESS';
  readonly embedding: {
    readonly count: number | null;
    readonly averageDurationMs: number | null;
  };
  readonly retrieval: {
    readonly count: number | null;
    readonly averageDurationMs: number | null;
    readonly failureCount: number | null;
    readonly emptyCount: number | null;
    readonly averageChunks: number | null;
    readonly stageBreakdown: Readonly<
      Record<string, { readonly count: number; readonly averageDurationMs: number | null }>
    >;
  };
  readonly generation: {
    readonly count: number | null;
    readonly averageDurationMs: number | null;
    readonly failureCount: number | null;
    readonly ttftCount: number | null;
    readonly averageTtftMs: number | null;
    readonly promptTokens: number | null;
    readonly completionTokens: number | null;
    readonly streamingOutcomes: Readonly<Record<string, number>>;
  };
}

export interface IngestionSummaryGroup {
  readonly availability: TelemetryDataAvailability;
  readonly window: '1h' | '24h' | '7d';
  readonly uploadedDocuments: number | null;
  readonly pendingJobs: number | null;
  readonly activeJobs: number | null;
  readonly indexedDocuments: number | null;
  readonly failedJobs: number | null;
  readonly retryAttempts: number | null;
  readonly throughputPerHour: number | null;
  readonly stageDurationsMs: Readonly<
    Record<string, { readonly count: number; readonly averageMs: number | null }>
  >;
}

export interface MonitoringIncidentItem {
  readonly timestamp: string;
  readonly category: string;
  readonly component: string;
  readonly stage: string | null;
  readonly errorCategory: string | null;
  readonly errorCode: string | null;
  readonly severity: 'WARN' | 'ERROR';
  readonly outcome: string | null;
  readonly correlationId: string | null;
}

export interface RecentOperationalErrorsGroup {
  readonly availability: TelemetryDataAvailability;
  readonly totalReturned: number;
  readonly limit: number;
  readonly items: readonly MonitoringIncidentItem[];
}

export interface AiMonitoringDashboardSnapshot {
  readonly timeRange: ResolvedMonitoringTimeRange;
  readonly overallAvailability: TelemetryDataAvailability;
  readonly partialFailures: readonly string[];
  readonly aiRequests: AiRequestSummaryGroup;
  readonly ragPerformance: RagPerformanceGroup;
  readonly ingestion: IngestionSummaryGroup;
  readonly health: AiOperationalHealthReport | null;
  readonly recentErrors: RecentOperationalErrorsGroup;
  readonly generatedAt: string;
}
