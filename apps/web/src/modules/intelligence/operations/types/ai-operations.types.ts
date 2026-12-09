export type TelemetryDataAvailability =
  'AVAILABLE' | 'NO_OBSERVATIONS' | 'UNSUPPORTED' | 'UNAVAILABLE' | 'STALE' | 'PARTIAL';

export type MonitoringWindowOption = '15m' | '1h' | '24h' | '7d';

export interface AiOperationsTimeRange {
  readonly startAt: string;
  readonly endAt: string;
  readonly window: MonitoringWindowOption | 'custom';
  readonly intervalMinutes: number;
  readonly timezone: 'UTC';
}

export interface AiOperationsRequestSummary {
  readonly availability: TelemetryDataAvailability;
  readonly scope: 'CURRENT_PROCESS';
  readonly totalRequests: number | null;
  readonly successfulRequests: number | null;
  readonly failedRequests: number | null;
  readonly failureRatePercent: number | null;
  readonly averageDurationMs: number | null;
  readonly durationBuckets: readonly { readonly le: string; readonly count: number }[];
  readonly volumeOverTimeSupported: false;
}

export interface AiOperationsRagPerformance {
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
    readonly stageBreakdown?: Readonly<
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

export interface AiOperationsIngestionSummary {
  readonly availability: TelemetryDataAvailability;
  readonly window: MonitoringWindowOption;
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

export interface AiOperationsIncidentItem {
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

export interface AiOperationsHealthSummary {
  readonly enabled: boolean;
  readonly overallStatus: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'DISABLED' | 'UNKNOWN';
  readonly capabilities: {
    readonly generation: string;
    readonly embedding: string;
  };
  readonly provider: {
    readonly providerId: string;
    readonly providerType: 'ollama' | 'mock';
    readonly connectivity: string;
    readonly version: string | null;
    readonly lastSuccessfulCheckAt?: string | null;
    readonly lastFailureCategory?: string | null;
  };
  readonly inference?: {
    readonly llm: {
      readonly status: string;
      readonly consecutiveFailures: number;
      readonly totalFailures: number;
      readonly lastErrorCategory: string | null;
    };
    readonly embedding: {
      readonly status: string;
      readonly consecutiveFailures: number;
      readonly totalFailures: number;
      readonly lastErrorCategory: string | null;
    };
  };
  readonly models: {
    readonly llm: {
      readonly configuredIdentifier: string;
      readonly availability: string;
      readonly loadedState: string;
    };
    readonly embedding: {
      readonly configuredIdentifier: string;
      readonly availability: string;
      readonly loadedState: string;
    };
  };
  readonly freshness: {
    readonly isStale: boolean;
    readonly ageMs: number | null;
    readonly staleAfterMs: number;
  };
  readonly infrastructure?: {
    readonly overallStatus: string;
    readonly aiRuntime: {
      readonly ollamaProcessStatus: string;
      readonly ollamaProcessRestarted?: boolean;
      readonly apiStatus: string;
    };
    readonly compute: {
      readonly gpuStatus: string;
      readonly gpuReason?: string | null;
      readonly gpus?: readonly {
        readonly deviceName: string;
        readonly utilizationPercent: number | null;
        readonly memoryUsedBytes: number | null;
        readonly memoryTotalBytes: number | null;
        readonly memoryUtilizationPercent: number | null;
        readonly scope?: 'DEVICE_WIDE';
      }[];
      readonly cpuStatus: string;
      readonly cpuUtilizationPercent: number | null;
      readonly cpuCoreCount?: number | null;
      readonly systemMemoryStatus: string;
      readonly systemMemoryUtilizationPercent: number | null;
    };
    readonly storage: {
      readonly status: string;
      readonly volumes?: readonly {
        readonly mountScope: string;
        readonly status: string;
        readonly capacityBytes: number | null;
        readonly usedBytes: number | null;
        readonly availableBytes: number | null;
        readonly utilizationPercent: number | null;
      }[];
    };
    readonly containers: {
      readonly status: string;
      readonly reason: string | null;
      readonly services?: readonly {
        readonly service: string;
        readonly runningState: string;
        readonly healthState: string;
        readonly restartCount: number | null;
        readonly cpuPercent: number | null;
        readonly memoryUsedBytes: number | null;
      }[];
    };
    readonly database: {
      readonly postgresStatus: string;
      readonly reachable: boolean | null;
      readonly latencyMs?: number | null;
      readonly activeConnections?: number | null;
      readonly idleConnections?: number | null;
      readonly maxConnections?: number | null;
      readonly configuredPoolLimit?: number | null;
      readonly pgvectorStatus: string;
      readonly extensionInstalled?: boolean | null;
      readonly extensionVersion?: string | null;
      readonly schemaCompatible?: boolean | null;
      readonly vectorQueryLatencyMs?: number | null;
      readonly poolExhausted: boolean;
      readonly failureCategory?: string | null;
    };
    readonly pressure: {
      readonly overallPressure: string;
      readonly bottlenecks: readonly {
        readonly category: string;
        readonly confidence: string;
        readonly summary: string;
      }[];
    } | null;
  };
  readonly resources?: {
    readonly system?: {
      readonly scope: 'HOST' | 'CONTAINER';
      readonly hostMemoryUsedBytes: number | null;
      readonly hostMemoryTotalBytes: number | null;
      readonly containerMemoryUsedBytes: number | null;
      readonly containerMemoryLimitBytes: number | null;
    } | null;
  };
}

export interface AiOperationsOverview {
  readonly timeRange: AiOperationsTimeRange;
  readonly overallAvailability: TelemetryDataAvailability;
  readonly partialFailures: readonly string[];
  readonly aiRequests: AiOperationsRequestSummary;
  readonly ragPerformance: AiOperationsRagPerformance;
  readonly ingestion: AiOperationsIngestionSummary;
  readonly health: AiOperationsHealthSummary | null;
  readonly recentErrors: {
    readonly availability: TelemetryDataAvailability;
    readonly totalReturned: number;
    readonly limit: number;
    readonly items: readonly AiOperationsIncidentItem[];
  };
  readonly generatedAt: string;
}
