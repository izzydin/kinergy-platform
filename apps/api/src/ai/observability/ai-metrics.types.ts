export type AiMetricType = 'counter' | 'histogram' | 'gauge';

export type AiMetricLabelValue = string | number | boolean | undefined;

export type AiMetricLabels = Readonly<Record<string, AiMetricLabelValue>>;

export interface AiMetricDefinition {
  readonly name: AiMetricName;
  readonly type: AiMetricType;
  readonly unit: string;
  readonly description: string;
  readonly allowedLabels: readonly string[];
  readonly buckets?: readonly number[];
  readonly ai11_0LogicalMapping: string;
}

export const AI_METRIC_NAMES = {
  REQUEST_DURATION_MS: 'ai_request_duration_ms',
  RETRIEVAL_DURATION_MS: 'ai_retrieval_duration_ms',
  EMBEDDING_DURATION_MS: 'ai_embedding_duration_ms',
  GENERATION_DURATION_MS: 'ai_generation_duration_ms',
  STREAMING_DURATION_MS: 'ai_streaming_duration_ms',
  TIME_TO_FIRST_TOKEN_MS: 'ai_time_to_first_token_ms',
  RETRIEVED_CHUNKS: 'ai_retrieved_chunks',
  INGESTION_FAILURES: 'ai_ingestion_failures',
  INGESTION_VALIDATION_REJECTIONS: 'ai_ingestion_validation_rejections',
  GENERATION_FAILURES: 'ai_generation_failures',
  PROMPT_TOKENS: 'ai_prompt_tokens',
  COMPLETION_TOKENS: 'ai_completion_tokens',
  PROVIDER_AVAILABILITY: 'ai_provider_availability',
  REQUESTS_TOTAL: 'ai_requests_total',
  REQUESTS_FAILED_TOTAL: 'ai_requests_failed_total',
  CONTEXT_CONSTRUCTION_DURATION_MS: 'ai_context_construction_duration_ms',
  CONTEXT_TOKENS: 'ai_context_tokens',
  CONTEXT_CHARACTERS: 'ai_context_characters',
  CONTEXT_INCLUDED_CHUNKS: 'ai_context_included_chunks',
  CONTEXT_OMITTED_CHUNKS: 'ai_context_omitted_chunks',
} as const;

export type AiMetricName = (typeof AI_METRIC_NAMES)[keyof typeof AI_METRIC_NAMES];

export const PROHIBITED_METRIC_LABELS = new Set<string>([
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
  'requestId',
  'request_id',
  'correlationId',
  'correlation_id',
  'jobId',
  'job_id',
  'filename',
  'fileName',
  'file_name',
  'prompt',
  'query',
  'content',
  'response',
  'completion',
  'message',
  'rawError',
  'raw_error',
  'stack',
  'token',
  'authorization',
  'password',
  'email',
]);

export const AI_METRIC_DEFINITIONS: Readonly<Record<AiMetricName, AiMetricDefinition>> = {
  [AI_METRIC_NAMES.REQUEST_DURATION_MS]: {
    name: AI_METRIC_NAMES.REQUEST_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'End-to-end AI request duration in milliseconds.',
    allowedLabels: ['operation', 'provider', 'model', 'status', 'environment'],
    buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000],
    ai11_0LogicalMapping: 'kynergy_http_request_duration_seconds (AI subset, ms)',
  },
  [AI_METRIC_NAMES.RETRIEVAL_DURATION_MS]: {
    name: AI_METRIC_NAMES.RETRIEVAL_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'Retrieval request and sub-stage duration in milliseconds.',
    allowedLabels: ['stage', 'strategy', 'provider', 'status'],
    buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
    ai11_0LogicalMapping:
      'kynergy_ai_retrieval_duration_seconds / kynergy_ai_retrieval_stage_duration_seconds',
  },
  [AI_METRIC_NAMES.EMBEDDING_DURATION_MS]: {
    name: AI_METRIC_NAMES.EMBEDDING_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'Query or document batch embedding execution duration in milliseconds.',
    allowedLabels: ['operation', 'provider', 'model', 'status'],
    buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
    ai11_0LogicalMapping: 'kynergy_ai_embedding_duration_seconds',
  },
  [AI_METRIC_NAMES.GENERATION_DURATION_MS]: {
    name: AI_METRIC_NAMES.GENERATION_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'LLM generation execution duration in milliseconds.',
    allowedLabels: ['operation', 'provider', 'model', 'status'],
    buckets: [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000],
    ai11_0LogicalMapping: 'kynergy_ai_generation_duration_seconds',
  },
  [AI_METRIC_NAMES.STREAMING_DURATION_MS]: {
    name: AI_METRIC_NAMES.STREAMING_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description:
      'Total LLM stream duration from initiation to terminal stream outcome in milliseconds.',
    allowedLabels: ['provider', 'model', 'outcome'],
    buckets: [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000],
    ai11_0LogicalMapping: 'kynergy_ai_generation_duration_seconds (streaming terminal outcome)',
  },
  [AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS]: {
    name: AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'Streaming time to first non-empty token in milliseconds.',
    allowedLabels: ['provider', 'model'],
    buckets: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
    ai11_0LogicalMapping: 'kynergy_ai_generation_ttft_seconds',
  },
  [AI_METRIC_NAMES.RETRIEVED_CHUNKS]: {
    name: AI_METRIC_NAMES.RETRIEVED_CHUNKS,
    type: 'histogram',
    unit: 'chunks',
    description: 'Number of chunks returned at retrieval stages.',
    allowedLabels: ['stage', 'strategy', 'is_empty'],
    buckets: [0, 1, 2, 5, 10, 20, 50],
    ai11_0LogicalMapping: 'kynergy_ai_retrieval_results_count',
  },
  [AI_METRIC_NAMES.INGESTION_FAILURES]: {
    name: AI_METRIC_NAMES.INGESTION_FAILURES,
    type: 'counter',
    unit: 'failures',
    description: 'Document ingestion and processing failures partitioned by terminal vs retry.',
    allowedLabels: ['stage', 'error_category', 'error_code', 'is_terminal', 'environment'],
    ai11_0LogicalMapping: 'kynergy_ai_ingestion_jobs_total{status="failed"} / retries',
  },
  [AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS]: {
    name: AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS,
    type: 'counter',
    unit: 'rejections',
    description:
      'Expected document upload validation, security, and duplicate rejections prior to job execution.',
    allowedLabels: ['error_category', 'error_code', 'environment'],
    ai11_0LogicalMapping: 'kynergy_ai_ingestion_validation_rejections_total',
  },
  [AI_METRIC_NAMES.GENERATION_FAILURES]: {
    name: AI_METRIC_NAMES.GENERATION_FAILURES,
    type: 'counter',
    unit: 'failures',
    description: 'LLM generation failures partitioned by error category and code.',
    allowedLabels: ['operation', 'provider', 'model', 'error_category', 'error_code'],
    ai11_0LogicalMapping: 'kynergy_ai_generation_requests_total{outcome!="success"}',
  },
  [AI_METRIC_NAMES.PROMPT_TOKENS]: {
    name: AI_METRIC_NAMES.PROMPT_TOKENS,
    type: 'counter',
    unit: 'tokens',
    description: 'Provider-reported input prompt tokens.',
    allowedLabels: ['provider', 'model', 'operation', 'outcome'],
    ai11_0LogicalMapping: 'kynergy_ai_generation_tokens_total{direction="input"}',
  },
  [AI_METRIC_NAMES.COMPLETION_TOKENS]: {
    name: AI_METRIC_NAMES.COMPLETION_TOKENS,
    type: 'counter',
    unit: 'tokens',
    description: 'Provider-reported output completion tokens.',
    allowedLabels: ['provider', 'model', 'operation', 'outcome'],
    ai11_0LogicalMapping: 'kynergy_ai_generation_tokens_total{direction="output"}',
  },
  [AI_METRIC_NAMES.PROVIDER_AVAILABILITY]: {
    name: AI_METRIC_NAMES.PROVIDER_AVAILABILITY,
    type: 'gauge',
    unit: 'state',
    description: 'Current AI provider/model availability state (1=available, 0=unavailable).',
    allowedLabels: ['provider', 'model', 'role'],
    ai11_0LogicalMapping: 'kynergy_infra_ollama_up / kynergy_infra_ollama_model_ready',
  },
  [AI_METRIC_NAMES.REQUESTS_TOTAL]: {
    name: AI_METRIC_NAMES.REQUESTS_TOTAL,
    type: 'counter',
    unit: 'requests',
    description:
      'Cumulative count of AI requests by operation, provider, model, status, and environment.',
    allowedLabels: ['operation', 'provider', 'model', 'status', 'environment'],
    ai11_0LogicalMapping:
      'kynergy_ai_generation_requests_total / kynergy_ai_retrieval_requests_total',
  },
  [AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL]: {
    name: AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL,
    type: 'counter',
    unit: 'requests',
    description: 'Cumulative count of failed AI requests by error category and code.',
    allowedLabels: [
      'operation',
      'provider',
      'model',
      'error_category',
      'error_code',
      'environment',
    ],
    ai11_0LogicalMapping: 'kynergy_ai_generation_requests_total{outcome="error"}',
  },
  [AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS]: {
    name: AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS,
    type: 'histogram',
    unit: 'ms',
    description: 'RAG context construction duration in milliseconds (excludes LLM inference).',
    allowedLabels: ['status', 'tokenizer_kind'],
    buckets: [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500],
    ai11_0LogicalMapping: 'kynergy_ai_context_construction_duration_seconds',
  },
  [AI_METRIC_NAMES.CONTEXT_TOKENS]: {
    name: AI_METRIC_NAMES.CONTEXT_TOKENS,
    type: 'histogram',
    unit: 'tokens',
    description:
      'Per-request assembled RAG context token count (BPE adapter or heuristic estimate).',
    allowedLabels: ['status', 'tokenizer_kind'],
    buckets: [0, 100, 250, 500, 1000, 1500, 2000, 3000, 4096, 8192],
    ai11_0LogicalMapping: 'kynergy_ai_context_tokens',
  },
  [AI_METRIC_NAMES.CONTEXT_CHARACTERS]: {
    name: AI_METRIC_NAMES.CONTEXT_CHARACTERS,
    type: 'histogram',
    unit: 'chars',
    description: 'Per-request assembled RAG context character length.',
    allowedLabels: ['status'],
    buckets: [0, 250, 500, 1000, 2500, 5000, 10000, 20000, 40000],
    ai11_0LogicalMapping: 'kynergy_ai_context_characters',
  },
  [AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS]: {
    name: AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS,
    type: 'histogram',
    unit: 'chunks',
    description: 'Per-request number of evidence chunks included in assembled RAG context.',
    allowedLabels: ['status'],
    buckets: [0, 1, 2, 3, 5, 10, 20],
    ai11_0LogicalMapping: 'kynergy_ai_context_included_chunks',
  },
  [AI_METRIC_NAMES.CONTEXT_OMITTED_CHUNKS]: {
    name: AI_METRIC_NAMES.CONTEXT_OMITTED_CHUNKS,
    type: 'histogram',
    unit: 'chunks',
    description: 'Per-request number of evidence chunks omitted due to context token budget.',
    allowedLabels: ['status'],
    buckets: [0, 1, 2, 3, 5, 10, 20],
    ai11_0LogicalMapping: 'kynergy_ai_context_omitted_chunks',
  },
};
