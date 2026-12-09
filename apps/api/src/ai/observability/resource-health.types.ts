export const MODEL_LIFECYCLE_PORT = Symbol('ModelLifecyclePort');
export const RESOURCE_TELEMETRY_PORT = Symbol('ResourceTelemetryPort');
export const GPU_TELEMETRY_PORT = Symbol('GpuTelemetryPort');
export const OLLAMA_PROCESS_PORT = Symbol('OllamaProcessPort');
export const DOCKER_HEALTH_PORT = Symbol('DockerHealthPort');
export const DATABASE_INFRASTRUCTURE_HEALTH_PORT = Symbol('DatabaseInfrastructureHealthPort');

export type ModelLifecycleState = 'INSTALLED' | 'LOADED' | 'NOT_LOADED' | 'UNKNOWN' | 'UNSUPPORTED';

export interface ModelLifecycleSnapshot {
  readonly role: 'LLM' | 'EMBEDDING';
  readonly configuredIdentifier: string;
  readonly runtimeIdentifier: string | null;
  readonly digest: string | null;
  readonly state: ModelLifecycleState;
  readonly sizeBytes: number | null;
  readonly vramBytes: number | null;
  readonly expiresAt: string | null;
  readonly observedAt: string;
}

export interface RuntimeLoadedModelEntry {
  readonly name: string;
  readonly model: string;
  readonly digest: string | null;
  readonly sizeBytes: number | null;
  readonly vramBytes: number | null;
  readonly placement?: 'GPU' | 'CPU' | 'HYBRID' | 'UNKNOWN';
  readonly expiresAt: string | null;
}

export type OllamaProcessStatus = 'RUNNING' | 'STOPPED' | 'UNKNOWN' | 'UNSUPPORTED';

export interface OllamaProcessSnapshot {
  readonly status: OllamaProcessStatus;
  readonly reason: string | null;
  readonly processCount: number | null;
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
  readonly restarted: boolean;
  readonly collectedAt: string;
}

export interface IOllamaProcessPort {
  inspectOllamaProcess(signal?: AbortSignal): Promise<OllamaProcessSnapshot>;
}

export interface ModelLifecycleInventory {
  readonly status: 'SUCCESS' | 'UNAVAILABLE' | 'DISABLED' | 'UNSUPPORTED';
  readonly loadedModels: readonly RuntimeLoadedModelEntry[];
  readonly observedAt: string;
}

export type GpuTelemetryStatus = 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN' | 'UNSUPPORTED';

export interface GpuDeviceSnapshot {
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly driverVersion?: string | null;
  readonly utilizationPercent: number | null;
  readonly memoryUsedBytes: number | null;
  readonly memoryFreeBytes?: number | null;
  readonly memoryTotalBytes: number | null;
  readonly memoryUtilizationPercent: number | null;
  readonly temperatureCelsius?: number | null;
  readonly powerWatts?: number | null;
  readonly scope?: 'DEVICE_WIDE';
  readonly source?: 'nvidia-smi' | 'none';
  readonly collectedAt?: string;
}

export interface GpuTelemetryResult {
  readonly gpuStatus: GpuTelemetryStatus;
  readonly gpuReason: string | null;
  readonly deviceCount: number;
  readonly gpus: readonly GpuDeviceSnapshot[];
  readonly collectedAt: string;
}

export interface IGpuTelemetryPort {
  collectGpuTelemetry(signal?: AbortSignal): Promise<GpuTelemetryResult>;
}

export type SystemResourceScope = 'HOST' | 'CONTAINER';
export type DiskMountScope = 'STORAGE_ROOT' | 'APP_ROOT';
export type TelemetryCapabilityStatus = 'AVAILABLE' | 'UNAVAILABLE' | 'UNSUPPORTED' | 'UNKNOWN';

export interface CpuTelemetrySnapshot {
  readonly scope: SystemResourceScope;
  readonly status: TelemetryCapabilityStatus;
  readonly reason: string | null;
  readonly utilizationPercent: number | null;
  readonly processCpuPercent: number | null;
  readonly coreCount: number | null;
  readonly loadAverage1m: number | null;
  readonly containerCpuLimitCores: number | null;
  readonly collectedAt: string;
}

export interface DiskTelemetrySnapshot {
  readonly mountScope: DiskMountScope;
  readonly status: TelemetryCapabilityStatus;
  readonly reason: string | null;
  readonly capacityBytes: number | null;
  readonly usedBytes: number | null;
  readonly availableBytes: number | null;
  readonly utilizationPercent: number | null;
  readonly writable: boolean | null;
  readonly collectedAt: string;
}

export interface SystemResourceSnapshot {
  readonly scope: SystemResourceScope;
  readonly hostMemoryTotalBytes: number | null;
  readonly hostMemoryAvailableBytes: number | null;
  readonly hostMemoryUsedBytes: number | null;
  readonly hostMemoryUtilizationPercent?: number | null;
  readonly containerMemoryUsedBytes: number | null;
  readonly containerMemoryLimitBytes: number | null;
  readonly containerMemoryUtilizationPercent?: number | null;
  readonly processRssBytes: number;
  readonly cpuLoadAverage1m: number | null;
  readonly collectedAt: string;
}

export interface ResourceHealthSnapshot {
  readonly status: 'AVAILABLE' | 'UNAVAILABLE' | 'DEGRADED' | 'UNKNOWN';
  readonly gpuStatus: GpuTelemetryStatus;
  readonly gpuReason: string | null;
  readonly gpus: readonly GpuDeviceSnapshot[];
  readonly ollamaVramUsedBytes: number | null;
  readonly system: SystemResourceSnapshot | null;
  readonly cpu?: CpuTelemetrySnapshot | null;
  readonly disks?: readonly DiskTelemetrySnapshot[];
  readonly collectedAt: string;
  readonly cached: boolean;
}

export interface IModelLifecyclePort {
  inspectLoadedModels(signal?: AbortSignal): Promise<ModelLifecycleInventory>;
}

export interface IResourceTelemetryPort {
  collectResources(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
    readonly ollamaVramUsedBytes?: number | null;
  }): Promise<ResourceHealthSnapshot>;
}

export type DockerServiceRole = 'api' | 'ollama' | 'postgres' | 'worker';
export type DockerContainerRunningState =
  'RUNNING' | 'STOPPED' | 'PAUSED' | 'RESTARTING' | 'UNKNOWN';
export type DockerContainerHealthState = 'HEALTHY' | 'UNHEALTHY' | 'STARTING' | 'NONE' | 'UNKNOWN';

export interface DockerServiceSnapshot {
  readonly service: DockerServiceRole;
  readonly runningState: DockerContainerRunningState;
  readonly healthState: DockerContainerHealthState;
  readonly restartCount: number | null;
  readonly cpuPercent: number | null;
  readonly memoryUsedBytes: number | null;
  readonly memoryLimitBytes: number | null;
  readonly lastObservedStatus: string | null;
}

export interface DockerInfrastructureSnapshot {
  readonly status: TelemetryCapabilityStatus;
  readonly daemonAvailable: boolean | null;
  readonly runtime: 'DOCKER' | 'HOST' | 'UNKNOWN';
  readonly selfContainerScoped: boolean;
  readonly reason: string | null;
  readonly services: readonly DockerServiceSnapshot[];
  readonly collectedAt: string;
  readonly cached: boolean;
}

export interface IDockerHealthPort {
  inspectDockerServices(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<DockerInfrastructureSnapshot>;
}

export type DatabaseFailureCategory =
  | 'CONNECTION_REFUSED'
  | 'CONNECTION_TIMEOUT'
  | 'AUTHENTICATION_FAILURE'
  | 'POOL_EXHAUSTION'
  | 'QUERY_TIMEOUT'
  | 'DATABASE_UNAVAILABLE'
  | 'VECTOR_EXTENSION_MISSING'
  | 'VECTOR_SCHEMA_MISMATCH'
  | 'VECTOR_OPERATION_FAILURE'
  | 'PERMISSION_DENIED';

export interface PostgresHealthSnapshot {
  readonly status: TelemetryCapabilityStatus;
  readonly reachable: boolean;
  readonly latencyMs: number | null;
  readonly connectionAcquisitionDurationMs: number | null;
  readonly activeConnections: number | null;
  readonly idleConnections: number | null;
  readonly maxConnections: number | null;
  readonly configuredPoolLimit: number | null;
  readonly poolExhausted: boolean;
  readonly databaseSizeBytes: number | null;
  readonly failureCategory: DatabaseFailureCategory | null;
  readonly reason: string | null;
}

export interface PgvectorHealthSnapshot {
  readonly status: TelemetryCapabilityStatus;
  readonly extensionInstalled: boolean | null;
  readonly extensionVersion: string | null;
  readonly schemaCompatible: boolean | null;
  readonly expectedDimensions: number;
  readonly vectorQueryHealthy: boolean | null;
  readonly vectorQueryLatencyMs: number | null;
  readonly failureCategory: DatabaseFailureCategory | null;
  readonly reason: string | null;
}

export interface DatabaseInfrastructureSnapshot {
  readonly postgres: PostgresHealthSnapshot;
  readonly pgvector: PgvectorHealthSnapshot;
  readonly collectedAt: string;
  readonly cached: boolean;
}

export interface IDatabaseInfrastructureHealthPort {
  checkDatabaseInfrastructure(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<DatabaseInfrastructureSnapshot>;
}
