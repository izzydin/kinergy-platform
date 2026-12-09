import { InferenceErrorCategory, InferenceExecutionStatus } from './inference-health.types';
import { ModelAvailabilityStatus, ModelLoadedState } from './model-health.types';
import { ProviderConnectivityStatus } from './provider-health.types';
import {
  DatabaseFailureCategory,
  DiskTelemetrySnapshot,
  DockerInfrastructureSnapshot,
  GpuDeviceSnapshot,
  GpuTelemetryStatus,
  OllamaProcessStatus,
  SystemResourceSnapshot,
  TelemetryCapabilityStatus,
} from './resource-health.types';
import { ResourcePressureAssessment } from './resource-pressure.types';

export type OperationalHealthStatus =
  'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'DISABLED' | 'UNKNOWN';

export type AiCapabilityOperationalStatus =
  'AVAILABLE' | 'DEGRADED' | 'UNAVAILABLE' | 'DISABLED' | 'UNKNOWN';

export interface OperationalFreshnessReport {
  readonly lastCheckedAt: string | null;
  readonly lastSuccessfulCheckAt: string | null;
  readonly isStale: boolean;
  readonly staleAfterMs: number;
  readonly ageMs: number | null;
  readonly cached: boolean;
}

export interface OperationalProviderReport {
  readonly providerId: string;
  readonly providerType: 'ollama' | 'mock';
  readonly connectivity: ProviderConnectivityStatus;
  readonly version: string | null;
  readonly lastSuccessfulCheckAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastFailureCategory: string | null;
  readonly checkDurationMs: number;
}

export interface OperationalModelReport {
  readonly configuredIdentifier: string;
  readonly actualProviderIdentifier: string | null;
  readonly versionOrRevision: string | null;
  readonly digest: string | null;
  readonly availability: ModelAvailabilityStatus;
  readonly loadedState: ModelLoadedState;
  readonly lastSuccessfulVerificationAt: string | null;
  readonly lastFailureCategory: string | null;
  readonly verifiedAt: string | null;
}

export interface OperationalInferenceReport {
  readonly status: InferenceExecutionStatus;
  readonly consecutiveFailures: number;
  readonly totalExecutions: number;
  readonly totalFailures: number;
  readonly lastDurationMs: number | null;
  readonly lastOutcomeAt: string | null;
  readonly lastErrorCategory: InferenceErrorCategory | null;
}

export interface OperationalResourcesReport {
  readonly status: 'AVAILABLE' | 'UNAVAILABLE' | 'DEGRADED' | 'UNKNOWN';
  readonly gpuStatus: GpuTelemetryStatus;
  readonly gpuReason: string | null;
  readonly gpus: readonly GpuDeviceSnapshot[];
  readonly ollamaVramUsedBytes: number | null;
  readonly system: SystemResourceSnapshot | null;
  readonly collectedAt: string | null;
  readonly freshness: {
    readonly isStale: boolean;
    readonly staleAfterMs: number;
    readonly ageMs: number | null;
    readonly cached: boolean;
  };
}

export interface SectionFreshnessReport {
  readonly isStale: boolean;
  readonly staleAfterMs: number;
  readonly ageMs: number | null;
  readonly cached: boolean;
}

export interface InfrastructureHealthReport {
  readonly overallStatus: OperationalHealthStatus;
  readonly aiRuntime: {
    readonly ollamaProcessStatus: OllamaProcessStatus | 'UNKNOWN';
    readonly ollamaProcessRestarted: boolean;
    readonly apiStatus: ProviderConnectivityStatus;
    readonly llmModelStatus: ModelAvailabilityStatus;
    readonly embeddingModelStatus: ModelAvailabilityStatus;
    readonly inferenceStatus: InferenceExecutionStatus;
  };
  readonly compute: {
    readonly gpuStatus: GpuTelemetryStatus;
    readonly gpuReason: string | null;
    readonly gpus: readonly GpuDeviceSnapshot[];
    readonly cpuStatus: TelemetryCapabilityStatus;
    readonly cpuUtilizationPercent: number | null;
    readonly cpuCoreCount: number | null;
    readonly systemMemoryStatus: TelemetryCapabilityStatus;
    readonly systemMemoryUtilizationPercent: number | null;
    readonly collectedAt: string | null;
    readonly freshness: SectionFreshnessReport;
  };
  readonly storage: {
    readonly status: TelemetryCapabilityStatus;
    readonly volumes: readonly DiskTelemetrySnapshot[];
    readonly collectedAt: string | null;
    readonly freshness: SectionFreshnessReport;
  };
  readonly containers: {
    readonly status: TelemetryCapabilityStatus;
    readonly daemonAvailable: boolean | null;
    readonly runtime: DockerInfrastructureSnapshot['runtime'];
    readonly selfContainerScoped: boolean;
    readonly reason: string | null;
    readonly services: DockerInfrastructureSnapshot['services'];
    readonly collectedAt: string | null;
    readonly freshness: SectionFreshnessReport;
  };
  readonly database: {
    readonly postgresStatus: TelemetryCapabilityStatus;
    readonly reachable: boolean | null;
    readonly latencyMs: number | null;
    readonly activeConnections: number | null;
    readonly idleConnections: number | null;
    readonly maxConnections: number | null;
    readonly configuredPoolLimit: number | null;
    readonly poolExhausted: boolean;
    readonly databaseSizeBytes: number | null;
    readonly pgvectorStatus: TelemetryCapabilityStatus;
    readonly extensionInstalled: boolean | null;
    readonly extensionVersion: string | null;
    readonly schemaCompatible: boolean | null;
    readonly vectorQueryHealthy: boolean | null;
    readonly vectorQueryLatencyMs: number | null;
    readonly failureCategory: DatabaseFailureCategory | null;
    readonly collectedAt: string | null;
    readonly freshness: SectionFreshnessReport;
  };
  readonly pressure: ResourcePressureAssessment | null;
  readonly ingestion?: {
    readonly telemetryAvailability: string;
    readonly persistenceStateAvailable: boolean;
    readonly pendingJobs: number | null;
    readonly runningJobs: number | null;
    readonly failedJobs: number | null;
    readonly isStale: boolean;
  } | null;
  readonly timestamp: string;
}

export interface AiOperationalHealthReport {
  readonly enabled: boolean;
  readonly overallStatus: OperationalHealthStatus;
  readonly capabilities: {
    readonly generation: AiCapabilityOperationalStatus;
    readonly embedding: AiCapabilityOperationalStatus;
  };
  readonly provider: OperationalProviderReport;
  readonly models: {
    readonly llm: OperationalModelReport;
    readonly embedding: OperationalModelReport;
  };
  readonly inference: {
    readonly llm: OperationalInferenceReport;
    readonly embedding: OperationalInferenceReport;
  };
  readonly resources: OperationalResourcesReport;
  readonly freshness: OperationalFreshnessReport;
  readonly infrastructure?: InfrastructureHealthReport;
  readonly timestamp: string;
}
