export type IngestionReportingWindow = '1h' | '24h' | '7d';

export type TelemetryAvailabilityStatus = 'AVAILABLE' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';

export interface DurationDistributionSummary {
  readonly sampleCount: number;
  readonly totalMs: number;
  readonly avgMs: number | null;
}

export interface StageDurationSummary {
  readonly stage: string;
  readonly sampleCount: number;
  readonly totalMs: number;
  readonly avgMs: number | null;
}

export interface IngestionOperationalReport {
  readonly window: IngestionReportingWindow;
  readonly windowMinutes: number;
  readonly generatedAt: string;
  readonly scope: 'TENANT';
  readonly jobState: {
    readonly availability: TelemetryAvailabilityStatus;
    readonly pending: number | null;
    readonly retryPending: number | null;
    readonly running: number | null;
    readonly completed: number | null;
    readonly failed: number | null;
    readonly cancelled: number | null;
  };
  readonly backlog: {
    readonly availability: TelemetryAvailabilityStatus;
    readonly pendingCount: number | null;
    readonly oldestPendingAgeMs: number | null;
    readonly queueWaitDuration: DurationDistributionSummary | null;
  };
  readonly processing: {
    readonly source: 'PROCESS_LOCAL_METRICS' | 'UNAVAILABLE';
    readonly historicalAggregationSupported: false;
    readonly completedInWindow: number | null;
    readonly totalDuration: DurationDistributionSummary | null;
    readonly stageDurations: readonly StageDurationSummary[];
    readonly failedVolume: number | null;
  };
  readonly retries: {
    readonly source: 'PROCESS_LOCAL_METRICS' | 'UNAVAILABLE';
    readonly retryAttempts: number | null;
    readonly exhaustedJobs: number | null;
    readonly transientFailures: number | null;
  };
  readonly indexing: {
    readonly source: 'PROCESS_LOCAL_METRICS' | 'UNAVAILABLE';
    readonly indexedDocuments: number | null;
    readonly persistedChunks: number | null;
    readonly embeddingFailures: number | null;
    readonly vectorPersistenceFailures: number | null;
  };
  readonly health: {
    readonly telemetryAvailability: TelemetryAvailabilityStatus;
    readonly persistenceStateAvailable: boolean;
    readonly processLocalMetricsAvailable: boolean;
    readonly lastSuccessfulProcessingAt: string | null;
    readonly lastMetricsRefreshAt: string | null;
    readonly isStale: boolean;
    readonly staleAfterMs: number;
  };
}
