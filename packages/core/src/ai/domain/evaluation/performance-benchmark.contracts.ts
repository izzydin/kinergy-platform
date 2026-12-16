import {
  EvalRetrievalStrategy,
  EvaluationExecutionMode,
  OptionalMeasurement,
} from './evaluation-contracts';

// ============================================================================
// 1. Benchmark Definition Contracts
// ============================================================================

export type PerformanceBenchmarkCategory =
  | 'COMPONENT_EMBEDDING'
  | 'COMPONENT_RETRIEVAL'
  | 'COMPONENT_CONTEXT_BUILD'
  | 'GENERATION'
  | 'END_TO_END'
  | 'RESOURCE'
  | 'CONTROLLED_LOAD';

export type BenchmarkExecutionMode = EvaluationExecutionMode | 'COMPONENT_ONLY';

export type BenchmarkRequestPattern =
  'SEQUENTIAL' | 'BOUNDED_CONCURRENT' | 'COLD_START' | 'WARM_STEADY_STATE';

export type BenchmarkRunStatus =
  'PENDING' | 'RUNNING' | 'COMPLETED' | 'PARTIAL_COMPLETED' | 'FAILED' | 'CANCELLED';

export type BenchmarkFailureCategory =
  | 'BENCHMARK_CONFIGURATION_FAILURE'
  | 'ENVIRONMENT_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'PROVIDER_FAILURE'
  | 'TIMEOUT'
  | 'REQUEST_FAILURE'
  | 'RESOURCE_MONITORING_FAILURE'
  | 'CANCELLED';

export type MeasurementUnit = 'ms' | 'bytes' | 'percent' | 'tokens' | 'requests/s';

export interface BenchmarkWarmUpPolicy {
  readonly warmUpIterations: number;
  readonly excludeFromAggregation: boolean;
}

export interface BenchmarkTimeoutPolicy {
  readonly iterationTimeoutMs: number;
  readonly runTimeoutMs: number;
}

export interface BenchmarkSamplingConfig {
  readonly resourceSamplingEnabled: boolean;
  readonly resourceSampleIntervalMs: number;
}

export interface BenchmarkRetrievalConfigSnapshot {
  readonly searchMode: 'SEMANTIC' | 'KEYWORD' | 'HYBRID';
  readonly strategy: EvalRetrievalStrategy;
  readonly topK: number;
  readonly minSimilarity: number;
  readonly rerankerEnabled: boolean;
  readonly rerankerProvider?: string;
}

export interface BenchmarkEmbeddingConfigSnapshot {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  readonly batchSize: number;
}

export interface BenchmarkGenerationConfigSnapshot {
  readonly provider: string;
  readonly model: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly contextWindow: number;
  readonly streaming: boolean;
}

export interface PerformanceBenchmarkDefinition {
  readonly benchmarkId: string;
  readonly category: PerformanceBenchmarkCategory;
  readonly version: string;
  readonly description: string;
  readonly executionMode: BenchmarkExecutionMode;
  readonly warmUpPolicy: BenchmarkWarmUpPolicy;
  readonly measuredIterations: number;
  readonly concurrency: number;
  readonly maxConcurrencyCeiling: number;
  readonly requestPattern: BenchmarkRequestPattern;
  readonly timeoutPolicy: BenchmarkTimeoutPolicy;
  readonly samplingConfig: BenchmarkSamplingConfig;
  readonly embeddingConfig?: BenchmarkEmbeddingConfigSnapshot;
  readonly retrievalConfig?: BenchmarkRetrievalConfigSnapshot;
  readonly generationConfig?: BenchmarkGenerationConfigSnapshot;
  readonly datasetId?: string;
  readonly datasetVersion?: string;
  readonly customConfig?: Readonly<Record<string, string | number | boolean>>;
}

// ============================================================================
// 2. Reproducibility & Execution Contracts
// ============================================================================

export interface BenchmarkReproducibilityMetadata {
  readonly gitCommitSha: string | null;
  readonly nodeVersion: string;
  readonly packageVersion: string | null;
  readonly osPlatform: string;
  readonly osRelease: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly totalSystemMemoryBytes: number;
  readonly gpuModel: string | null;
  readonly gpuTotalMemoryBytes: number | null;
  readonly gpuDriverVersion: string | null;
  readonly ollamaVersion: string | null;
  readonly postgresVersion: string | null;
  readonly embeddingConfig?: BenchmarkEmbeddingConfigSnapshot;
  readonly retrievalConfig?: BenchmarkRetrievalConfigSnapshot;
  readonly generationConfig?: BenchmarkGenerationConfigSnapshot;
  readonly datasetVersion?: string;
  readonly datasetContentHash?: string;
  readonly benchmarkVersion: string;
  readonly warmUpIterations: number;
  readonly measuredIterations: number;
}

export interface BenchmarkCorrelationContext {
  readonly runId: string;
  readonly correlationId: string;
  readonly traceId?: string;
}

export interface PerformanceBenchmarkExecution {
  readonly runId: string;
  readonly benchmarkId: string;
  readonly startedAtIso: string;
  readonly finishedAtIso: string;
  readonly status: BenchmarkRunStatus;
  readonly requestedIterations: number;
  readonly completedIterations: number;
  readonly failedIterations: number;
  readonly timedOutIterations: number;
  readonly cancelledIterations: number;
  readonly environmentFingerprint: string;
  readonly modelFingerprint: string;
  readonly datasetFingerprint?: string;
  readonly retrievalConfig?: BenchmarkRetrievalConfigSnapshot;
  readonly correlation: BenchmarkCorrelationContext;
}

// ============================================================================
// 3. Measurement Sample & Aggregation Contracts
// ============================================================================

export interface BenchmarkMeasurementSample {
  readonly measurementName: string;
  readonly duration: number;
  readonly unit: MeasurementUnit;
  readonly iterationId: string;
  readonly iterationIndex: number;
  readonly isWarmUp: boolean;
  readonly timestampIso: string;
  readonly executionContext: {
    readonly runId: string;
    readonly correlationId: string;
    readonly benchmarkId: string;
    readonly stage: string;
  };
  readonly configSnapshot: Readonly<Record<string, string | number | boolean>>;
  readonly success: boolean;
  readonly failureCategory?: BenchmarkFailureCategory;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly stageMetadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface PercentileReliabilityStatus {
  readonly p50Reliable: boolean;
  readonly p95Reliable: boolean;
  readonly p99Reliable: boolean;
  readonly minSampleSizeForP95: number;
  readonly minSampleSizeForP99: number;
  readonly reliabilityNote: string | null;
}

export interface BenchmarkAggregateStatistics {
  readonly measurementName: string;
  readonly unit: MeasurementUnit;
  readonly count: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly failureRate: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly mean: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly stdDev: number | null;
  readonly reliability: PercentileReliabilityStatus;
}

export interface BenchmarkThroughputMetrics {
  readonly completedRequests: number;
  readonly attemptedRequests: number;
  readonly failedRequests: number;
  readonly requestsPerSecond: number;
  readonly unit: 'requests/s';
  readonly measurementWindowMs: number;
  readonly concurrency: number;
  readonly basis: 'COMPLETED_REQUESTS' | 'ATTEMPTED_REQUESTS';
}

// ============================================================================
// 4. Resource Measurement Interfaces
// ============================================================================

export type ResourceAttributionScope = 'SYSTEM_WIDE' | 'PROCESS_ONLY' | 'MIXED';

export interface ResourceSample {
  readonly timestampIso: string;
  readonly processRssBytes: OptionalMeasurement<number>;
  readonly systemMemoryTotalBytes?: OptionalMeasurement<number>;
  readonly systemMemoryUsedBytes: OptionalMeasurement<number>;
  readonly systemMemoryAvailableBytes: OptionalMeasurement<number>;
  readonly systemMemoryUtilizationPercent?: OptionalMeasurement<number>;
  readonly gpuModel?: OptionalMeasurement<string>;
  readonly gpuMemoryUsedBytes: OptionalMeasurement<number>;
  readonly gpuMemoryFreeBytes?: OptionalMeasurement<number>;
  readonly gpuMemoryTotalBytes: OptionalMeasurement<number>;
  readonly gpuUtilizationPercent: OptionalMeasurement<number>;
  readonly processGpuMemoryBytes: OptionalMeasurement<number>;
  readonly attributionScope?: ResourceAttributionScope;
}

export interface ResourcePeakSummary {
  readonly peakProcessRssBytes: OptionalMeasurement<number>;
  readonly peakSystemMemoryUsedBytes: OptionalMeasurement<number>;
  readonly minSystemMemoryAvailableBytes: OptionalMeasurement<number>;
  readonly peakSystemMemoryUtilizationPercent?: OptionalMeasurement<number>;
  readonly peakGpuMemoryUsedBytes: OptionalMeasurement<number>;
  readonly minGpuMemoryFreeBytes?: OptionalMeasurement<number>;
  readonly peakGpuUtilizationPercent: OptionalMeasurement<number>;
  readonly gpuMemoryTotalBytes: OptionalMeasurement<number>;
}

export interface ResourceDeltaSummary {
  readonly processRssDeltaBytes: OptionalMeasurement<number>;
  readonly systemMemoryUsedDeltaBytes: OptionalMeasurement<number>;
  readonly gpuMemoryUsedDeltaBytes: OptionalMeasurement<number>;
}

export interface ResourceMonitoringReport {
  readonly enabled?: boolean;
  readonly available: boolean;
  readonly samplingIntervalMs?: number;
  readonly monitoringSource?: string;
  readonly attributionScope?: ResourceAttributionScope;
  readonly sampleCount: number;
  readonly failedSampleCount: number;
  readonly initialSample?: ResourceSample | null;
  readonly finalSample?: ResourceSample | null;
  readonly samples: readonly ResourceSample[];
  readonly peaks: ResourcePeakSummary;
  readonly deltas?: ResourceDeltaSummary;
  readonly limitations: readonly string[];
  readonly errorMessage?: string;
}

/**
 * Port for sampling host, process, and GPU resource utilization during benchmarks.
 */
export interface IResourceMonitorPort {
  sampleResources(signal?: AbortSignal): Promise<ResourceSample>;
  getLimitations(): readonly string[];
}

/**
 * Port for capturing reproducibility metadata without coupling core to Node/OS APIs.
 */
export interface IBenchmarkEnvironmentProvider {
  captureReproducibilityMetadata(
    definition: PerformanceBenchmarkDefinition,
  ): Promise<BenchmarkReproducibilityMetadata>;
}

// ============================================================================
// 5. Complete Benchmark Run Result & Validation
// ============================================================================

export interface BenchmarkFailureRecord {
  readonly category: BenchmarkFailureCategory;
  readonly code: string;
  readonly message: string;
  readonly iterationIndex?: number;
  readonly occurredAtIso: string;
}

export interface PerformanceBenchmarkResult {
  readonly execution: PerformanceBenchmarkExecution;
  readonly definition: PerformanceBenchmarkDefinition;
  readonly reproducibility: BenchmarkReproducibilityMetadata;
  readonly samples: readonly BenchmarkMeasurementSample[];
  readonly aggregates: Readonly<Record<string, BenchmarkAggregateStatistics>>;
  readonly throughput: BenchmarkThroughputMetrics;
  readonly resourceMonitoring: ResourceMonitoringReport;
  readonly failures: readonly BenchmarkFailureRecord[];
  readonly limitations: readonly string[];
}

export class BenchmarkConfigurationError extends Error {
  public readonly category: BenchmarkFailureCategory = 'BENCHMARK_CONFIGURATION_FAILURE';
  public readonly code = 'INVALID_BENCHMARK_CONFIGURATION';

  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkConfigurationError';
  }
}

/**
 * Validates a PerformanceBenchmarkDefinition before execution.
 * Throws BenchmarkConfigurationError on invalid parameters.
 */
export function validateBenchmarkDefinition(definition: PerformanceBenchmarkDefinition): void {
  if (!definition.benchmarkId || definition.benchmarkId.trim().length === 0) {
    throw new BenchmarkConfigurationError('benchmarkId must be a non-empty string.');
  }
  if (!definition.version || definition.version.trim().length === 0) {
    throw new BenchmarkConfigurationError('version must be a non-empty string.');
  }
  if (
    !Number.isInteger(definition.warmUpPolicy.warmUpIterations) ||
    definition.warmUpPolicy.warmUpIterations < 0
  ) {
    throw new BenchmarkConfigurationError('warmUpIterations must be an integer >= 0.');
  }
  if (!Number.isInteger(definition.measuredIterations) || definition.measuredIterations < 1) {
    throw new BenchmarkConfigurationError('measuredIterations must be an integer >= 1.');
  }
  if (!Number.isInteger(definition.concurrency) || definition.concurrency < 1) {
    throw new BenchmarkConfigurationError('concurrency must be an integer >= 1.');
  }
  if (!Number.isInteger(definition.maxConcurrencyCeiling) || definition.maxConcurrencyCeiling < 1) {
    throw new BenchmarkConfigurationError('maxConcurrencyCeiling must be an integer >= 1.');
  }
  if (definition.concurrency > definition.maxConcurrencyCeiling) {
    throw new BenchmarkConfigurationError(
      `concurrency (${definition.concurrency}) exceeds maxConcurrencyCeiling (${definition.maxConcurrencyCeiling}).`,
    );
  }
  if (
    !Number.isFinite(definition.timeoutPolicy.iterationTimeoutMs) ||
    definition.timeoutPolicy.iterationTimeoutMs <= 0
  ) {
    throw new BenchmarkConfigurationError('iterationTimeoutMs must be a positive number.');
  }
  if (
    !Number.isFinite(definition.timeoutPolicy.runTimeoutMs) ||
    definition.timeoutPolicy.runTimeoutMs < definition.timeoutPolicy.iterationTimeoutMs
  ) {
    throw new BenchmarkConfigurationError('runTimeoutMs must be >= iterationTimeoutMs.');
  }
  if (
    definition.samplingConfig.resourceSamplingEnabled &&
    (!Number.isFinite(definition.samplingConfig.resourceSampleIntervalMs) ||
      definition.samplingConfig.resourceSampleIntervalMs < 50)
  ) {
    throw new BenchmarkConfigurationError(
      'resourceSampleIntervalMs must be >= 50ms when resource sampling is enabled.',
    );
  }
}
