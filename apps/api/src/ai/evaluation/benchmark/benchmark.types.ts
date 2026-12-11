export const BENCHMARK_SCHEMA_VERSION = '1.0.0' as const;
export const BENCHMARK_MAX_CONCURRENCY_CEILING = 4;
export const BENCHMARK_DEFAULT_MAX_DURATION_MS = 300_000;

export type BenchmarkPipelineStage =
  | 'CHUNKING'
  | 'EMBEDDING'
  | 'RETRIEVAL'
  | 'CONTEXT_CONSTRUCTION'
  | 'GENERATION'
  | 'INGESTION'
  | 'END_TO_END_RAG';

export type BenchmarkExecutionState = 'WARM' | 'COLD';

export interface BenchmarkRetrievalParameters {
  readonly searchMode: 'SEMANTIC' | 'KEYWORD' | 'HYBRID';
  readonly topK: number;
  readonly minSimilarity: number;
  readonly rerankerEnabled: boolean;
  readonly corpusChunkCount?: number;
}

export interface BenchmarkContextParameters {
  readonly maxTotalContextTokens: number;
  readonly reservedCompletionTokens: number;
  readonly maxHistoryTurns: number;
  readonly maxHistoryTokens: number;
  readonly candidateChunkCount: number;
}

export interface BenchmarkGenerationParameters {
  readonly temperature: number;
  readonly maxTokens: number;
  readonly contextWindow: number;
  readonly streaming: boolean;
  readonly executionState: BenchmarkExecutionState;
}

export interface BenchmarkResourceConstraints {
  readonly maxConcurrency: number;
  readonly minFreeVramMb?: number;
  readonly maxContainerMemoryPercent?: number;
}

export interface BenchmarkModelReference {
  readonly llmProvider: 'mock' | 'ollama';
  readonly llmModel: string;
  readonly embeddingProvider: 'mock' | 'ollama';
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
}

export interface BenchmarkScenarioDefinition {
  readonly scenarioId: string;
  readonly description: string;
  readonly stage: BenchmarkPipelineStage;
  readonly inputFixtureRef: string;
  readonly datasetVersion: string;
  readonly modelConfig: BenchmarkModelReference;
  readonly retrievalParams?: BenchmarkRetrievalParameters;
  readonly contextParams?: BenchmarkContextParameters;
  readonly generationParams?: BenchmarkGenerationParameters;
  readonly concurrency: number;
  readonly warmUpCount: number;
  readonly measuredCount: number;
  readonly timeoutMs: number;
  readonly resourceConstraints: BenchmarkResourceConstraints;
  readonly methodologyVersion: string;
}

export type BenchmarkSampleStatus = 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'TIMEOUT';

export interface BenchmarkStageDurationsMs {
  readonly queryEmbeddingMs?: number;
  readonly retrievalMs?: number;
  readonly semanticRetrievalMs?: number;
  readonly lexicalRetrievalMs?: number;
  readonly fusionMs?: number;
  readonly rerankingMs?: number;
  readonly contextConstructionMs?: number;
  readonly generationMs?: number;
  readonly timeToFirstTokenMs?: number;
  readonly completionMs?: number;
  readonly dbQueryMs?: number;
}

export interface BenchmarkObservation {
  readonly iterationIndex: number;
  readonly isWarmUp: boolean;
  readonly status: BenchmarkSampleStatus;
  readonly startedAtIso: string;
  readonly durationMs: number;
  readonly stageDurationsMs?: BenchmarkStageDurationsMs;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly retrievedChunkCount?: number;
  readonly includedChunkCount?: number;
  readonly grounded?: boolean;
  readonly errorCategory?: string;
  readonly errorCode?: string;
  readonly sanitizedError?: string;
}

export interface BenchmarkResourceSnapshot {
  readonly capturedAtIso: string;
  readonly cpuUtilizationPercent: number | null;
  readonly systemMemoryUsedBytes: number | null;
  readonly systemMemoryAvailableBytes: number | null;
  readonly gpuUtilizationPercent: number | null;
  readonly gpuMemoryUsedBytes: number | null;
  readonly gpuMemoryTotalBytes: number | null;
}

export interface BenchmarkEnvironmentMetadata {
  readonly runId: string;
  readonly timestampIso: string;
  readonly gitCommitSha: string | null;
  readonly environment: string;
  readonly hostnameHash: string;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly totalSystemMemoryBytes: number;
  readonly availableSystemMemoryBytes: number;
  readonly gpuModel: string | null;
  readonly gpuDriverVersion: string | null;
  readonly gpuTotalMemoryBytes: number | null;
  readonly gpuFreeMemoryBytes: number | null;
  readonly containerMemoryLimitBytes: number | null;
  readonly containerCpuLimitCores: number | null;
  readonly ollamaVersion: string | null;
  readonly postgresVersion: string | null;
  readonly embeddingModel: string;
  readonly llmModel: string;
  readonly modelConfig: BenchmarkModelReference;
  readonly datasetVersion: string;
  readonly aiSettings: Readonly<Record<string, string | number | boolean>>;
}

export interface BenchmarkStatisticalSummary {
  readonly warmUpCount: number;
  readonly sampleCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly cancelledCount: number;
  readonly failureRate: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly meanMs: number | null;
  readonly medianMs: number | null;
  readonly p90Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly p99Note: string | null;
  readonly stdDevMs: number | null;
  readonly elapsedWallMs: number;
  readonly throughputPerSec: number;
  readonly throughputUnit: string;
}

export interface BenchmarkFailureDetail {
  readonly iterationIndex: number;
  readonly isWarmUp: boolean;
  readonly status: Exclude<BenchmarkSampleStatus, 'SUCCESS'>;
  readonly errorCategory: string;
  readonly errorCode: string;
  readonly sanitizedMessage: string;
}

export interface BenchmarkScenarioResult {
  readonly scenario: BenchmarkScenarioDefinition;
  readonly scenarioFingerprint: string;
  readonly summary: BenchmarkStatisticalSummary;
  readonly observations: readonly BenchmarkObservation[];
  readonly failures: readonly BenchmarkFailureDetail[];
  readonly resourceSnapshots: readonly BenchmarkResourceSnapshot[];
  readonly measurementLimitations: readonly string[];
  readonly cleanupCompleted: boolean;
}

export interface BenchmarkRunArtifact {
  readonly schemaVersion: typeof BENCHMARK_SCHEMA_VERSION;
  readonly environment: BenchmarkEnvironmentMetadata;
  readonly results: readonly BenchmarkScenarioResult[];
}

export interface BenchmarkExecutionOptions {
  readonly scenarioIds?: readonly string[];
  readonly maxDurationMs?: number;
  readonly concurrencyOverride?: number;
  readonly warmUpOverride?: number;
  readonly measuredOverride?: number;
  readonly signal?: AbortSignal;
  readonly includeRawObservations?: boolean;
}

export interface BenchmarkDimensionMismatch {
  readonly dimension:
    | 'MODEL_VERSION'
    | 'HARDWARE'
    | 'DATASET_SIZE'
    | 'GENERATION_PARAMS'
    | 'RETRIEVAL_SETTINGS'
    | 'METHODOLOGY';
  readonly baselineValue: string;
  readonly candidateValue: string;
  readonly blocking: boolean;
}

export interface BenchmarkScenarioComparison {
  readonly scenarioId: string;
  readonly comparable: boolean;
  readonly mismatches: readonly BenchmarkDimensionMismatch[];
  readonly baselineSummary?: BenchmarkStatisticalSummary;
  readonly candidateSummary?: BenchmarkStatisticalSummary;
  readonly deltaMedianMs?: number | null;
  readonly deltaMedianPercent?: number | null;
  readonly deltaP95Ms?: number | null;
  readonly deltaThroughputPerSec?: number | null;
  readonly deltaFailureRate?: number;
}

export interface BenchmarkComparisonResult {
  readonly baselineRunId: string;
  readonly candidateRunId: string;
  readonly comparedAtIso: string;
  readonly overallComparable: boolean;
  readonly scenarioComparisons: readonly BenchmarkScenarioComparison[];
  readonly unmatchedBaselineScenarios: readonly string[];
  readonly unmatchedCandidateScenarios: readonly string[];
}
