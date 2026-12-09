import { InferenceHealthSnapshot } from './inference-health.types';
import { ProviderConnectivityStatus } from './provider-health.types';
import {
  DatabaseInfrastructureSnapshot,
  DockerInfrastructureSnapshot,
  ModelLifecycleSnapshot,
  OllamaProcessSnapshot,
  ResourceHealthSnapshot,
} from './resource-health.types';

export type PressureLevel = 'NORMAL' | 'ELEVATED' | 'CRITICAL' | 'UNKNOWN';

export type PressureDimensionName =
  | 'gpuMemory'
  | 'gpuUtilization'
  | 'systemMemory'
  | 'containerMemory'
  | 'cpu'
  | 'disk'
  | 'databasePool';

export type BottleneckConfidence = 'OBSERVED' | 'SUSPECTED' | 'CONFIRMED';

export type BottleneckScope = 'INFERENCE' | 'INGESTION' | 'DATABASE' | 'INFRASTRUCTURE';

export type BottleneckCategory =
  | 'PROVIDER_CONNECTIVITY'
  | 'MODEL_LOADING'
  | 'GPU_MEMORY_PRESSURE'
  | 'GPU_MEMORY_EXHAUSTION'
  | 'CPU_BOUND_INFERENCE'
  | 'SYSTEM_MEMORY_PRESSURE'
  | 'DISK_CAPACITY_PRESSURE'
  | 'RESOURCE_CONTENTION'
  | 'DATABASE_UNAVAILABLE'
  | 'DATABASE_POOL_SATURATION'
  | 'VECTOR_LATENCY'
  | 'INGESTION_QUEUE_BACKLOG'
  | 'INGESTION_EMBEDDING_BOTTLENECK'
  | 'INGESTION_PERSISTENCE_BOTTLENECK'
  | 'UNEXPLAINED_SLOW_INFERENCE';

export interface ThresholdPair {
  readonly elevatedPercent: number;
  readonly criticalPercent: number;
}

export interface ResourcePressureThresholds {
  readonly gpuMemory: ThresholdPair;
  readonly gpuUtilization: ThresholdPair;
  readonly systemMemory: ThresholdPair;
  readonly containerMemory: ThresholdPair;
  readonly cpu: ThresholdPair;
  readonly disk: ThresholdPair;
  readonly databasePool: ThresholdPair;
  readonly hysteresisPercent: number;
  readonly minGpuFreeBytesCritical: number;
  readonly slowInferenceMs: number;
  readonly slowTtftMs: number;
  readonly slowEmbeddingMs: number;
  readonly slowDatabasePingMs: number;
  readonly slowVectorQueryMs: number;
  readonly slowIngestionQueueWaitMs: number;
  readonly slowIngestionStageMs: number;
}

export interface DimensionPressureState {
  readonly dimension: PressureDimensionName;
  readonly level: PressureLevel;
  readonly utilizationPercent: number | null;
  readonly reason: string | null;
}

export interface BottleneckFinding {
  readonly category: BottleneckCategory;
  readonly confidence: BottleneckConfidence;
  readonly scope: BottleneckScope;
  readonly summary: string;
  readonly evidence: readonly string[];
}

export interface IngestionTelemetryInput {
  readonly queueWaitMs?: number | null;
  readonly parsingMs?: number | null;
  readonly chunkingMs?: number | null;
  readonly embeddingMs?: number | null;
  readonly vectorPersistenceMs?: number | null;
  readonly totalProcessingMs?: number | null;
}

export interface ResourcePressureInput {
  readonly resourceHealth?: ResourceHealthSnapshot | null;
  readonly dockerHealth?: DockerInfrastructureSnapshot | null;
  readonly databaseHealth?: DatabaseInfrastructureSnapshot | null;
  readonly ollamaProcess?: OllamaProcessSnapshot | null;
  readonly providerConnectivity?: ProviderConnectivityStatus;
  readonly inference?: {
    readonly llm?: InferenceHealthSnapshot;
    readonly embedding?: InferenceHealthSnapshot;
    readonly lastTtftMs?: number | null;
  };
  readonly lifecycle?: {
    readonly llm?: ModelLifecycleSnapshot;
    readonly embedding?: ModelLifecycleSnapshot;
  };
  readonly ingestion?: IngestionTelemetryInput;
}

export interface ResourcePressureAssessment {
  readonly overallPressure: PressureLevel;
  readonly dimensions: Readonly<Record<PressureDimensionName, DimensionPressureState>>;
  readonly bottlenecks: readonly BottleneckFinding[];
  readonly assessedAt: string;
}
