import type { AiRunMetadataValue } from './ai-run-tracer.port';

export const MAX_METADATA_KEYS_PER_EVENT = 64;
export const MAX_SERIALIZED_EVENT_BYTES = 16_384;
export const MAX_DURATION_MS = 3_600_000;
export const MAX_COUNT_VALUE = 10_000_000;

export type MetadataValueType = 'string' | 'number' | 'integer' | 'boolean';

export interface MetadataFieldRule {
  readonly key: string;
  readonly type: MetadataValueType;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly enumValues?: ReadonlySet<string>;
  readonly pattern?: RegExp;
  readonly justification: string;
}

const STATIC_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const STATIC_OPERATION_PATTERN = /^[a-z0-9._-]{1,128}$/;
const LOWERCASE_SNAKE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;

const FIELD_RULES: readonly MetadataFieldRule[] = [
  {
    key: 'service',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Service identifier',
  },
  {
    key: 'environment',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['development', 'test', 'staging', 'production', 'local']),
    justification: 'Deployment environment',
  },
  {
    key: 'subsystem',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['rag', 'scheduling', 'evaluation', 'observability']),
    justification: 'AI subsystem classification',
  },
  {
    key: 'operation',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_OPERATION_PATTERN,
    justification: 'Static trace operation name',
  },
  {
    key: 'provider',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'AI provider identifier',
  },
  {
    key: 'model',
    type: 'string',
    maxLength: 128,
    pattern: MODEL_ID_PATTERN,
    justification: 'Model identifier',
  },
  {
    key: 'search_mode',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['HYBRID', 'VECTOR', 'FULLTEXT', 'LEXICAL', 'SEMANTIC']),
    justification: 'RAG retrieval mode',
  },
  { key: 'top_k', type: 'integer', min: 0, max: 1000, justification: 'Configured retrieval top-K' },
  { key: 'reranking_enabled', type: 'boolean', justification: 'Whether reranking is enabled' },
  {
    key: 'outcome',
    type: 'string',
    maxLength: 32,
    enumValues: new Set([
      'SUCCESS',
      'EMPTY',
      'ABSTAINED',
      'PARTIAL_FALLBACK',
      'CANCELLED',
      'TIMEOUT',
      'FAILED',
      'COMPLETED',
      'INTERRUPTED',
    ]),
    justification: 'Execution outcome enum',
  },
  {
    key: 'error_category',
    type: 'string',
    maxLength: 64,
    enumValues: new Set([
      'VALIDATION',
      'AUTHENTICATION',
      'AUTHORIZATION',
      'PROVIDER_UNAVAILABLE',
      'PROVIDER_TIMEOUT',
      'PROVIDER_ERROR',
      'MODEL_UNAVAILABLE',
      'EMBEDDING_FAILED',
      'RETRIEVAL_FAILED',
      'GENERATION_FAILED',
      'DOCUMENT_PROCESSING_FAILED',
      'INGESTION_FAILED',
      'PERSISTENCE_FAILED',
      'RATE_LIMITED',
      'CANCELLED',
      'INTERNAL',
      'TOOL_NOT_FOUND',
      'TOOL_DEFERRED',
      'TOOL_UNAUTHORIZED',
      'TOOL_INPUT_INVALID',
      'TOOL_OUTPUT_INVALID',
      'TOOL_ENTITY_NOT_FOUND',
      'TOOL_AMBIGUOUS_MATCH',
      'TOOL_TIMEOUT',
      'TOOL_LIMIT_EXCEEDED',
      'TOOL_EXECUTION_FAILED',
    ]),
    justification: 'Safe error category enum',
  },
  {
    key: 'error_code',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Safe error code',
  },
  {
    key: 'correlation_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'Request correlation ID',
  },
  {
    key: 'request_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'HTTP request ID',
  },
  {
    key: 'execution_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'Execution ID',
  },
  {
    key: 'w3c_trace_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'W3C trace ID',
  },
  {
    key: 'eval_run_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'AI-12 evaluation run ID',
  },
  {
    key: 'eval_dataset_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'AI-12 dataset ID',
  },
  {
    key: 'eval_case_id',
    type: 'string',
    maxLength: 128,
    pattern: STATIC_ID_PATTERN,
    justification: 'AI-12 case ID',
  },
  {
    key: 'prompt_version',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Static prompt version',
  },
  { key: 'attempt', type: 'integer', min: 0, max: 100, justification: 'Attempt number' },
  {
    key: 'tool_name',
    type: 'string',
    maxLength: 64,
    pattern: LOWERCASE_SNAKE_PATTERN,
    justification: 'Static tool name',
  },
  {
    key: 'access_mode',
    type: 'string',
    maxLength: 16,
    enumValues: new Set(['READ_ONLY', 'MUTATING']),
    justification: 'Tool access mode',
  },
  {
    key: 'phase',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Workflow phase enum',
  },
  {
    key: 'intent',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Scheduling intent enum',
  },
  { key: 'grounded', type: 'boolean', justification: 'RAG groundedness flag' },
  {
    key: 'abstention_reason',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'RAG abstention reason enum',
  },
  {
    key: 'query_length',
    type: 'integer',
    min: 0,
    max: MAX_COUNT_VALUE,
    justification: 'Query character length',
  },
  {
    key: 'privacy_classification',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Privacy class label',
  },
  {
    key: 'normalization_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Query normalization strategy',
  },
  {
    key: 'normalization_config',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Normalization config ID',
  },
  {
    key: 'embedding_dimensions',
    type: 'integer',
    min: 0,
    max: 65536,
    justification: 'Embedding vector dimensionality',
  },
  { key: 'retry_count', type: 'integer', min: 0, max: 100, justification: 'Retry count' },
  {
    key: 'retrieval_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Retrieval strategy',
  },
  {
    key: 'retrieval_methods_count',
    type: 'integer',
    min: 0,
    max: 100,
    justification: 'Retrieval method count',
  },
  {
    key: 'index_config',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Index configuration identifier',
  },
  {
    key: 'search_config',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Search configuration identifier',
  },
  {
    key: 'fusion_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'RRF fusion strategy',
  },
  { key: 'rrf_constant', type: 'number', min: 0, max: 10000, justification: 'RRF constant k' },
  {
    key: 'reranking_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Reranking strategy',
  },
  {
    key: 'rerank_config',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Rerank config identifier',
  },
  {
    key: 'tokenizer_kind',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Tokenizer identifier',
  },
  {
    key: 'truncation_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Context truncation strategy',
  },
  {
    key: 'model_config',
    type: 'string',
    maxLength: 128,
    pattern: MODEL_ID_PATTERN,
    justification: 'Safe model config ID',
  },
  {
    key: 'citation_validation_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Citation validation strategy',
  },
  {
    key: 'continuity_disposition',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Workflow continuity disposition',
  },
  {
    key: 'graph_id',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_OPERATION_PATTERN,
    justification: 'Static LangGraph ID',
  },
  {
    key: 'scheduling_action',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Structured scheduling action enum',
  },
  {
    key: 'graph_node',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_OPERATION_PATTERN,
    justification: 'Static LangGraph node name',
  },
  {
    key: 'confirmation_outcome',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Confirmation outcome enum',
  },
  {
    key: 'checkpoint_backend',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['postgres', 'memory']),
    justification: 'Checkpointer backend type',
  },
  {
    key: 'checkpoint_outcome',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['FOUND', 'NOT_FOUND', 'PERSISTED', 'RESTORED', 'FAILED']),
    justification: 'Checkpoint operation outcome',
  },
  {
    key: 'trigger_category',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Turn trigger category',
  },
  { key: 'has_active_workflow', type: 'boolean', justification: 'Active workflow presence flag' },
  {
    key: 'active_phase',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Active workflow phase',
  },
  {
    key: 'routing_category',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Routing decision category',
  },
  {
    key: 'routing_source',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Routing decision source',
  },
  {
    key: 'extraction_strategy',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Intent extraction strategy',
  },
  {
    key: 'transition_category',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['PHASE_CHANGED', 'PHASE_UNCHANGED']),
    justification: 'Graph phase transition summary',
  },
  {
    key: 'tool_category',
    type: 'string',
    maxLength: 64,
    enumValues: new Set([
      'availability',
      'appointment_mutation',
      'appointment_lookup',
      'identity_lookup',
      'service_catalog',
      'other',
    ]),
    justification: 'Scheduling tool category',
  },
  {
    key: 'permission_outcome',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['ALLOWED', 'DENIED', 'UNKNOWN']),
    justification: 'Permission check outcome',
  },
  {
    key: 'operation_category',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['CREATE', 'RESCHEDULE', 'CANCEL', 'CHECK_AVAILABILITY', 'FIND', 'LOOKUP']),
    justification: 'Scheduling operation category',
  },
  {
    key: 'appointment_type',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Appointment type enum',
  },
  {
    key: 'idempotency_outcome',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['EXECUTED', 'ALREADY_COMPLETED']),
    justification: 'Idempotency execution outcome',
  },
  {
    key: 'availability_outcome',
    type: 'string',
    maxLength: 32,
    enumValues: new Set(['AVAILABLE', 'NO_AVAILABILITY']),
    justification: 'Availability lookup outcome',
  },
  {
    key: 'execution_mode',
    type: 'string',
    maxLength: 16,
    enumValues: new Set(['EXECUTE', 'RESUME']),
    justification: 'Graph invocation mode',
  },
  { key: 'interrupt_count', type: 'integer', min: 0, max: 100, justification: 'Interrupt count' },
  {
    key: 'interrupt_reason',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Interrupt reason enum',
  },
  {
    key: 'awaiting_action',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Awaiting human action enum',
  },
  {
    key: 'recovery_status',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Workflow recovery status',
  },
  {
    key: 'prior_phase',
    type: 'string',
    maxLength: 64,
    pattern: STATIC_ID_PATTERN,
    justification: 'Prior workflow phase',
  },
  {
    key: 'pending_writes_count',
    type: 'integer',
    min: 0,
    max: MAX_COUNT_VALUE,
    justification: 'Pending checkpoint writes count',
  },
  {
    key: 'candidate_count',
    type: 'integer',
    min: 0,
    max: MAX_COUNT_VALUE,
    justification: 'Candidate result count',
  },
  {
    key: 'result_count',
    type: 'integer',
    min: 0,
    max: MAX_COUNT_VALUE,
    justification: 'Result count',
  },
  {
    key: 'duration_ms',
    type: 'number',
    min: 0,
    max: MAX_DURATION_MS,
    justification: 'Operation duration in milliseconds',
  },
];

export const LANGSMITH_METADATA_SCHEMA: ReadonlyMap<string, MetadataFieldRule> = new Map(
  FIELD_RULES.map((rule) => [rule.key, rule]),
);

export function validateMetadataField(key: string, value: unknown): AiRunMetadataValue | undefined {
  const rule = LANGSMITH_METADATA_SCHEMA.get(key);
  if (!rule || value === null || value === undefined) {
    return undefined;
  }

  if (rule.type === 'boolean') {
    return typeof value === 'boolean' ? value : undefined;
  }

  if (rule.type === 'number' || rule.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return undefined;
    }
    if (rule.type === 'integer' && !Number.isInteger(value)) {
      return undefined;
    }
    if (rule.min !== undefined && value < rule.min) {
      return undefined;
    }
    if (rule.max !== undefined && value > rule.max) {
      return undefined;
    }
    return value;
  }

  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const maxLen = rule.maxLength ?? 256;
  const bounded = trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
  if (rule.enumValues && !rule.enumValues.has(bounded)) {
    return undefined;
  }
  if (rule.pattern && !rule.pattern.test(bounded)) {
    return undefined;
  }
  return bounded;
}
