export type AiStructuredLogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';

export type AiStructuredLogEventName =
  | 'ai.request.started'
  | 'ai.request.accepted'
  | 'ai.request.completed'
  | 'ai.request.failed'
  | 'ai.request.cancelled'
  | 'ai.upload.accepted'
  | 'ai.upload.rejected'
  | 'ai.ingestion.accepted'
  | 'ai.ingestion.started'
  | 'ai.ingestion.stage_completed'
  | 'ai.ingestion.retry_scheduled'
  | 'ai.ingestion.retry_started'
  | 'ai.ingestion.retry_completed'
  | 'ai.ingestion.retry_exhausted'
  | 'ai.ingestion.completed'
  | 'ai.ingestion.failed'
  | 'ai.document.processing.started'
  | 'ai.document.processing.completed'
  | 'ai.document.processing.failed'
  | 'ai.embedding.started'
  | 'ai.embedding.completed'
  | 'ai.embedding.failed'
  | 'ai.retrieval.started'
  | 'ai.retrieval.completed'
  | 'ai.retrieval.empty'
  | 'ai.retrieval.failed'
  | 'ai.generation.started'
  | 'ai.generation.completed'
  | 'ai.generation.abstained'
  | 'ai.generation.timeout'
  | 'ai.generation.cancelled'
  | 'ai.generation.failed'
  | 'ai.provider.availability_check.completed'
  | 'ai.provider.unavailable'
  | 'ai.provider.model_unavailable'
  | 'ai.provider.request_failed'
  | 'ai.provider.recovered'
  | 'ai.provider.health_transition'
  | 'ai.model.availability_transition'
  | 'ai.model.lifecycle_observed'
  | 'ai.resource.telemetry_unavailable'
  | 'ai.resource.pressure_transition'
  | 'ai.worker.retry_scheduled'
  | 'ai.worker.recovery_completed'
  | 'ai.health.checked'
  | 'ai.alert.state_transition';

export type AiServiceName = 'kinergy-api' | 'kinergy-worker';

export type AiLogStatus =
  | 'SUCCESS'
  | 'EMPTY'
  | 'ABSTAINED'
  | 'DENIED'
  | 'REJECTED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'RETRY_SCHEDULED'
  | 'FAILED';

export interface AiStructuredLogEvent {
  readonly timestamp: string;
  readonly level: AiStructuredLogLevel;
  readonly event: AiStructuredLogEventName;
  readonly service: AiServiceName;
  readonly component: string;
  readonly environment: string;
  readonly correlationId?: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly operation: string;
  readonly provider?: string;
  readonly model?: string;
  readonly status?: AiLogStatus;
  readonly durationMs?: number;
  readonly ttftMs?: number;
  readonly outputTokenCount?: number;
  readonly streamingOutcome?: 'COMPLETED' | 'INTERRUPTED' | 'CANCELLED' | 'FAILED';
  readonly stage?: string;
  readonly attempt?: number;
  readonly attemptId?: string;
  readonly ingestionJobId?: string;
  readonly documentId?: string;
  readonly documentVersionId?: string;
  readonly isTerminal?: boolean;
  readonly batchSize?: number;
  readonly itemCount?: number;
  readonly batchCount?: number;
  readonly retryCount?: number;
  readonly strategy?: string;
  readonly resultCount?: number;
  readonly isEmpty?: boolean;
  readonly rerankingEnabled?: boolean;
  readonly degraded?: boolean;
  readonly errorCategory?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface RecordStructuredAiLogInput {
  readonly level: AiStructuredLogLevel;
  readonly event: AiStructuredLogEventName;
  readonly component: string;
  readonly operation: string;
  readonly service?: AiServiceName;
  readonly environment?: string;
  readonly timestamp?: Date;
  readonly correlationId?: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly status?: AiLogStatus;
  readonly durationMs?: number;
  readonly ttftMs?: number;
  readonly outputTokenCount?: number;
  readonly streamingOutcome?: 'COMPLETED' | 'INTERRUPTED' | 'CANCELLED' | 'FAILED';
  readonly stage?: string;
  readonly attempt?: number;
  readonly attemptId?: string;
  readonly ingestionJobId?: string;
  readonly documentId?: string;
  readonly documentVersionId?: string;
  readonly isTerminal?: boolean;
  readonly batchSize?: number;
  readonly itemCount?: number;
  readonly batchCount?: number;
  readonly retryCount?: number;
  readonly strategy?: string;
  readonly resultCount?: number;
  readonly isEmpty?: boolean;
  readonly rerankingEnabled?: boolean;
  readonly degraded?: boolean;
  readonly errorCategory?: string;
  readonly errorCode?: string;
  readonly message?: string;
}
