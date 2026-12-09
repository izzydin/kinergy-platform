export const INFERENCE_HEALTH_TRACKER = Symbol('InferenceHealthTracker');

export type InferenceRole = 'LLM' | 'EMBEDDING';

export type InferenceExecutionStatus = 'UNKNOWN' | 'SUCCESS' | 'FAILURE' | 'TIMEOUT';

export type InferenceErrorCategory =
  | 'PROVIDER_UNAVAILABLE'
  | 'CONNECTION_FAILURE'
  | 'PROVIDER_REQUEST_TIMEOUT'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_LOAD_FAILURE'
  | 'INFERENCE_TIMEOUT'
  | 'INFERENCE_EXECUTION_FAILURE'
  | 'INVALID_PROVIDER_RESPONSE'
  | 'RESOURCE_EXHAUSTION'
  | 'CANCELLED'
  | 'UNKNOWN_PROVIDER_ERROR';

export interface InferenceExecutionRecord {
  readonly provider: string;
  readonly model: string;
  readonly role: InferenceRole;
  readonly operation: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly loadDurationMs?: number | null;
  readonly outcome: 'SUCCESS' | 'FAILURE' | 'TIMEOUT' | 'CANCELLED';
  readonly errorCategory?: InferenceErrorCategory | null;
  readonly retryCount?: number;
}

export interface InferenceHealthSnapshot {
  readonly role: InferenceRole;
  readonly provider: string;
  readonly model: string;
  readonly status: InferenceExecutionStatus;
  readonly lastErrorCategory: InferenceErrorCategory | null;
  readonly lastDurationMs: number | null;
  readonly lastLoadDurationMs: number | null;
  readonly lastOutcomeAt: string | null;
  readonly consecutiveFailures: number;
  readonly totalExecutions: number;
  readonly totalFailures: number;
}
