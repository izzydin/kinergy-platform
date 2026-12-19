export type AiSpanKind = 'SERVER' | 'CLIENT' | 'INTERNAL';

export type AiSpanStatus = 'UNSET' | 'OK' | 'ERROR';

export type AiSpanOutcome =
  | 'SUCCESS'
  | 'EMPTY'
  | 'ABSTAINED'
  | 'PARTIAL_FALLBACK'
  | 'SKIPPED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'FAILED';

export type AiSpanAttributeValue = string | number | boolean;

export type AiSpanAttributes = Readonly<Record<string, AiSpanAttributeValue | undefined>>;

export interface AiSpanLink {
  readonly traceId: string;
  readonly spanId: string;
  readonly correlationId?: string;
  readonly attributes?: Readonly<Record<string, AiSpanAttributeValue>>;
}

export interface AiSpanEvent {
  readonly name: string;
  readonly timestampMs: number;
  readonly attributes?: Readonly<Record<string, AiSpanAttributeValue>>;
}

export interface AiSpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: AiSpanKind;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly durationMs: number;
  readonly status: AiSpanStatus;
  readonly outcome: AiSpanOutcome;
  readonly sampled: boolean;
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly environment: string;
  readonly attributes: Readonly<Record<string, AiSpanAttributeValue>>;
  readonly events: readonly AiSpanEvent[];
  readonly links: readonly AiSpanLink[];
  readonly errorCategory?: string;
  readonly errorCode?: string;
  readonly safeErrorMessage?: string;
}

export interface AiTraceExporterPort {
  exportSpan(span: AiSpanRecord): Promise<void> | void;
  shutdown?(): Promise<void> | void;
}

export interface AiTracingOptions {
  readonly enabled?: boolean;
  readonly sampleRate?: number;
  readonly serviceName?: string;
  readonly serviceVersion?: string;
  readonly environment?: string;
  readonly trustIncomingTraceparent?: boolean;
}

export interface AiActiveSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly isRecording: boolean;
  setAttribute(key: string, value: AiSpanAttributeValue | undefined): void;
  setAttributes(attributes: AiSpanAttributes): void;
  addEvent(name: string, attributes?: AiSpanAttributes): void;
  setOutcome(outcome: AiSpanOutcome): void;
  recordSafeException(error: unknown): void;
}

export const ALLOWED_SPAN_ATTRIBUTES = new Set<string>([
  'service.name',
  'service.version',
  'operation',
  'component',
  'ai.provider',
  'ai.model',
  'ai.operation',
  'outcome',
  'error.category',
  'error.code',
  'http.method',
  'http.route',
  'http.status_code',
  'document.format',
  'ingestion.stage',
  'ingestion.attempt',
  'ingestion.attempt_id',
  'ingestion.job_id',
  'ingestion.document_id',
  'ingestion.version_id',
  'ingestion.is_terminal',
  'ai.retrieval.strategy',
  'ai.retrieval.returned_count',
  'ai.retrieval.candidate_count',
  'ai.retrieval.is_empty',
  'ai.retrieval.reranking_enabled',
  'ai.embedding.dimensions',
  'ai.embedding.batch_size',
  'ai.context.tokenizer_kind',
  'ai.context.selected_chunks',
  'ai.context.omitted_chunks',
  'ai.context.tokens',
  'ai.context.truncated',
  'ai.generation.streaming',
  'ai.generation.streaming_outcome',
  'ai.generation.ttft_ms',
  'ai.retry.attempt',
  'recovery',
  'ai.request_id',
  'ai.correlation_id',
  'ai.execution_id',
  'ai.graph_id',
  'ai.graph_node',
  'ai.graph_status',
  'ai.tool_name',
  'ai.tool_call_id',
  'ai.tool_access_mode',
  'ai.operation_id',
  'ai.operation_type',
  'ai.operation_outcome',
  'ai.recovery.status',
  'ai.recovery.disposition',
  'ai.checkpoint.backend',
  'ai.checkpoint.outcome',
  'ai.auth.revalidated',
  'ai.auth.outcome',
  'ai.llm.prompt_tokens',
  'ai.llm.completion_tokens',
  'ai.llm.timeout',
]);

export const PROHIBITED_SPAN_ATTRIBUTES = new Set<string>([
  'prompt',
  'completion',
  'response',
  'query',
  'content',
  'sql',
  'parameters',
  'body',
  'authorization',
  'cookie',
  'token',
  'password',
  'email',
  'filename',
  'fileName',
  'tenantId',
  'tenant_id',
  'userId',
  'user_id',
  'documentId',
  'document_id',
  'conversationId',
  'conversation_id',
  'chunkId',
  'chunk_id',
  'baggage',
  'rawError',
  'stack',
]);
