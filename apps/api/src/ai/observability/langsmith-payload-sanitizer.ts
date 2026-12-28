import { createHmac } from 'crypto';
import { classifyAiException } from './ai-exception-classifier';
import { AiRunMetadataValue } from './ai-run-tracer.port';
import {
  LANGSMITH_METADATA_SCHEMA,
  MAX_METADATA_KEYS_PER_EVENT,
  MAX_SERIALIZED_EVENT_BYTES,
  validateMetadataField,
} from './langsmith-metadata.schema';

export const SANITIZER_MAX_DEPTH = 3;
export const SANITIZER_MAX_ARRAY_LENGTH = 10;
export const SANITIZER_MAX_STRING_LENGTH = 256;

export const ALLOWED_LANGSMITH_METADATA_KEYS: ReadonlySet<string> = new Set([
  'service',
  'environment',
  'subsystem',
  'operation',
  'provider',
  'model',
  'search_mode',
  'top_k',
  'reranking_enabled',
  'outcome',
  'error_category',
  'error_code',
  'correlation_id',
  'request_id',
  'execution_id',
  'w3c_trace_id',
  'eval_run_id',
  'eval_dataset_id',
  'eval_case_id',
  'prompt_version',
  'attempt',
  'privacy_classification',
  'normalization_strategy',
  'normalization_config',
  'embedding_dimensions',
  'retry_count',
  'retrieval_strategy',
  'retrieval_methods_count',
  'index_config',
  'search_config',
  'fusion_strategy',
  'rrf_constant',
  'reranking_strategy',
  'rerank_config',
  'tokenizer_kind',
  'truncation_strategy',
  'model_config',
  'citation_validation_strategy',
  'continuity_disposition',
  'graph_id',
  'scheduling_action',
  'graph_node',
  'confirmation_outcome',
  'checkpoint_backend',
  'checkpoint_outcome',
  'trigger_category',
  'has_active_workflow',
  'active_phase',
  'routing_category',
  'routing_source',
  'extraction_strategy',
  'transition_category',
  'tool_category',
  'permission_outcome',
  'operation_category',
  'appointment_type',
  'idempotency_outcome',
  'availability_outcome',
  'execution_mode',
  'interrupt_count',
  'interrupt_reason',
  'awaiting_action',
  'recovery_status',
  'prior_phase',
  'pending_writes_count',
]);

export const ALLOWED_LANGSMITH_IO_KEYS: ReadonlySet<string> = new Set([
  'operation',
  'status',
  'outcome',
  'grounded',
  'abstention_reason',
  'retrieval_count',
  'selected_chunks',
  'omitted_chunks',
  'citation_count',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'duration_ms',
  'ttft_ms',
  'finish_reason',
  'tool_name',
  'access_mode',
  'phase',
  'intent',
  'query_summary',
  'response_summary',
  'items',
  'query_length',
  'privacy_classification',
  'normalization_strategy',
  'normalization_config',
  'embedding_dimensions',
  'retry_count',
  'error_category',
  'error_code',
  'search_mode',
  'retrieval_strategy',
  'retrieval_methods_count',
  'index_config',
  'search_config',
  'candidate_count',
  'vector_candidate_count',
  'fulltext_candidate_count',
  'combined_candidate_count',
  'ranked_candidate_count',
  'fusion_strategy',
  'rrf_constant',
  'degraded',
  'top_k',
  'reranking_strategy',
  'rerank_config',
  'input_candidate_count',
  'output_candidate_count',
  'document_count',
  'context_chars',
  'context_tokens',
  'evidence_tokens',
  'context_limit_tokens',
  'budget_remaining_tokens',
  'tokenizer_kind',
  'truncated',
  'truncation_strategy',
  'context_limit_reached',
  'model_config',
  'timeout_status',
  'cancelled_status',
  'citation_validation_strategy',
  'citations_checked_count',
  'valid_citations_count',
  'invalid_citations_count',
  'total_duration_ms',
  'continuity_disposition',
  'graph_id',
  'scheduling_action',
  'graph_node',
  'confirmation_outcome',
  'checkpoint_backend',
  'checkpoint_outcome',
  'result_count',
  'trigger_category',
  'has_active_workflow',
  'active_phase',
  'routing_category',
  'routing_source',
  'needs_clarification',
  'awaiting_confirmation',
  'is_clear',
  'extraction_strategy',
  'confidence',
  'extracted_entity_categories_count',
  'extracted_entity_categories',
  'previous_phase',
  'next_phase',
  'transition_category',
  'tool_category',
  'permission_outcome',
  'operation_category',
  'appointment_type',
  'idempotency_outcome',
  'availability_outcome',
  'execution_mode',
  'interrupt_count',
  'interrupt_reason',
  'awaiting_action',
  'recovery_status',
  'prior_phase',
  'pending_writes_count',
]);

const SENSITIVE_KEY_PATTERN =
  /token|secret|password|auth|cookie|credential|dsn|clinical|soap|patient|diagnosis|ssn|dni|tenant|user|actor|client|conversation|email|phone|stack/i;

const PROHIBITED_CONTENT_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replace: string;
}> = [
  { pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, replace: '[REDACTED]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}\b/g,
    replace: '[REDACTED_JWT]',
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: '[REDACTED_API_KEY]' },
  {
    pattern: /\b(?:postgres(?:ql)?|mysql|redis|mongodb|amqp):\/\/\S+/gi,
    replace: '[REDACTED_DB_URL]',
  },
  {
    pattern: /https?:\/\/(?:127\.0\.0\.1|localhost|ollama|host\.docker\.internal)(?::\d+)?\S*/gi,
    replace: '[REDACTED_INTERNAL_URL]',
  },
  {
    pattern: /(?:[A-Za-z]:\\[^\s"']+|\/(?:Users|home|var|tmp|etc|opt|srv|app)\/[^\s"']+)/g,
    replace: '[REDACTED_PATH]',
  },
  {
    pattern:
      /([?&](?:token|api_?key|secret|password|auth|x-amz-signature|signature|sig)=)[^&\s]+/gi,
    replace: '$1[REDACTED]',
  },
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
];

const CLINICAL_OR_PHI_PATTERN =
  /\b(?:historia\s+cl[ií]nica|nota\s+soap|cie-?10|icd-?10|signos\s+vitales|presi[oó]n\s+arterial|c[eé]dula|dni|mrn)\b|(?:^|\n)\s*(?:s|o|a|p)\s*[-–:]\s+/im;

export interface SanitizerOptions {
  readonly allowHashedIds?: boolean;
  readonly hmacSecret?: string;
  readonly hmacKeyVersion?: string;
  readonly inputsEnabled?: boolean;
  readonly outputsEnabled?: boolean;
}

export interface SanitizedSafeError {
  readonly errorCategory: string;
  readonly errorCode: string;
  readonly safeMessage: string;
}

export type SanitizeResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/**
 * Mandatory security boundary for all data exported to LangSmith.
 * Enforces strict allowlisting, unknown-field dropping, depth/array/string bounds,
 * secret/PHI redaction, optional HMAC-SHA-256 pseudonymization, and fail-closed behavior.
 */
export class LangSmithPayloadSanitizer {
  private readonly allowHashedIds: boolean;
  private readonly hmacSecret?: string;
  private readonly hmacKeyVersion: string;
  private readonly inputsEnabled: boolean;
  private readonly outputsEnabled: boolean;

  constructor(options: SanitizerOptions = {}) {
    this.allowHashedIds = options.allowHashedIds === true;
    this.hmacSecret =
      typeof options.hmacSecret === 'string' && options.hmacSecret.trim().length >= 32
        ? options.hmacSecret.trim()
        : undefined;
    this.hmacKeyVersion = options.hmacKeyVersion ?? 'v1';
    this.inputsEnabled = options.inputsEnabled === true;
    this.outputsEnabled = options.outputsEnabled === true;
  }

  public hashIdentifier(rawId: string | undefined): string | undefined {
    if (!this.allowHashedIds || !this.hmacSecret || !rawId || rawId.trim().length === 0) {
      return undefined;
    }
    const digest = createHmac('sha256', this.hmacSecret)
      .update(rawId.trim())
      .digest('hex')
      .slice(0, 16);
    return `${this.hmacKeyVersion}:${digest}`;
  }

  public sanitizeMetadata(
    raw?: Readonly<Record<string, AiRunMetadataValue | undefined>>,
    hashedIds?: { readonly tenantId?: string; readonly threadId?: string },
  ): SanitizeResult<Record<string, AiRunMetadataValue>> {
    try {
      const out: Record<string, AiRunMetadataValue> = {};
      if (raw) {
        let count = 0;
        for (const [key, val] of Object.entries(raw)) {
          if (count >= MAX_METADATA_KEYS_PER_EVENT) {
            break;
          }
          if (val === undefined || val === null || !LANGSMITH_METADATA_SCHEMA.has(key)) {
            continue;
          }
          if (SENSITIVE_KEY_PATTERN.test(key)) {
            continue;
          }
          const validated = validateMetadataField(key, val);
          if (validated === undefined) {
            continue;
          }
          const cleaned = this.sanitizePrimitive(validated);
          if (cleaned !== undefined) {
            out[key] = cleaned;
            count += 1;
          }
        }
      }

      const tenantHash = this.hashIdentifier(hashedIds?.tenantId);
      if (tenantHash) {
        out['tenant_id_hash'] = tenantHash;
      }
      const threadHash = this.hashIdentifier(hashedIds?.threadId);
      if (threadHash) {
        out['thread_id'] = threadHash;
      }

      if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_SERIALIZED_EVENT_BYTES) {
        return { ok: false, reason: 'METADATA_SIZE_EXCEEDED' };
      }

      return { ok: true, value: out };
    } catch {
      return { ok: false, reason: 'METADATA_SANITIZATION_ERROR' };
    }
  }

  public sanitizeTags(raw?: readonly string[]): string[] {
    if (!raw || !Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (out.length >= SANITIZER_MAX_ARRAY_LENGTH) break;
      if (typeof item !== 'string') continue;
      const cleaned = this.sanitizeString(item, 64);
      if (
        cleaned.length > 0 &&
        !cleaned.includes('REDACTED') &&
        /^[a-z0-9][a-z0-9._:-]{0,63}$/.test(cleaned)
      ) {
        out.push(cleaned);
      }
    }
    return out;
  }

  public sanitizeInputs(
    raw?: Readonly<Record<string, unknown>>,
  ): SanitizeResult<Record<string, unknown> | undefined> {
    if (!this.inputsEnabled) {
      return { ok: true, value: undefined };
    }
    if (!raw) {
      return { ok: true, value: undefined };
    }
    try {
      // Fail closed on circular references or non-serializable input objects
      JSON.stringify(raw);

      const out: Record<string, AiRunMetadataValue> = {};
      for (const [key, val] of Object.entries(raw)) {
        if (!ALLOWED_LANGSMITH_IO_KEYS.has(key) || SENSITIVE_KEY_PATTERN.test(key)) {
          continue;
        }
        if (key === 'query_summary' || key === 'response_summary') {
          if (typeof val === 'string') {
            const scrubbed = this.sanitizeString(val, SANITIZER_MAX_STRING_LENGTH);
            out[key] =
              scrubbed === '[REDACTED_PHI]' ? '[REDACTED_PHI]' : '[REDACTED_CONVERSATION_INPUT]';
          }
          continue;
        }
        // Structurally exclude message arrays and nested objects from inputs
        if (key === 'items' || val === null || val === undefined || typeof val === 'object') {
          continue;
        }
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
          const cleaned = this.sanitizePrimitive(val);
          if (cleaned !== undefined) {
            out[key] = cleaned;
          }
        }
      }
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_SERIALIZED_EVENT_BYTES) {
        return { ok: false, reason: 'INPUT_SIZE_EXCEEDED' };
      }
      return { ok: true, value: out };
    } catch {
      return { ok: false, reason: 'INPUT_SANITIZATION_ERROR' };
    }
  }

  public sanitizeOutputs(
    raw?: Readonly<Record<string, unknown>>,
  ): SanitizeResult<Record<string, unknown> | undefined> {
    if (!this.outputsEnabled) {
      return { ok: true, value: undefined };
    }
    return this.sanitizeAllowlistedRecord(raw);
  }

  public sanitizeError(error: unknown): SanitizeResult<SanitizedSafeError> {
    try {
      const classified = classifyAiException(error);
      return {
        ok: true,
        value: {
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
          safeMessage: this.sanitizeString(classified.safeMessage, SANITIZER_MAX_STRING_LENGTH),
        },
      };
    } catch {
      return { ok: false, reason: 'ERROR_SANITIZATION_FAILED' };
    }
  }

  private sanitizeAllowlistedRecord(
    raw?: Readonly<Record<string, unknown>>,
  ): SanitizeResult<Record<string, unknown> | undefined> {
    if (!raw) {
      return { ok: true, value: undefined };
    }
    try {
      const out: Record<string, unknown> = {};
      const seen = new WeakSet<object>();
      seen.add(raw);
      for (const [key, val] of Object.entries(raw)) {
        if (!ALLOWED_LANGSMITH_IO_KEYS.has(key)) {
          continue;
        }
        const cleaned = this.sanitizeValue(val, 1, seen);
        if (cleaned !== undefined) {
          out[key] = cleaned;
        }
      }
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_SERIALIZED_EVENT_BYTES) {
        return { ok: false, reason: 'IO_SIZE_EXCEEDED' };
      }
      return { ok: true, value: out };
    } catch {
      return { ok: false, reason: 'IO_SANITIZATION_ERROR' };
    }
  }

  private sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return this.sanitizePrimitive(value);
    }
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      throw new Error('Unsupported serialization value');
    }
    if (typeof value !== 'object') {
      return undefined;
    }
    if (seen.has(value)) {
      throw new Error('Circular reference detected');
    }
    if (depth >= SANITIZER_MAX_DEPTH) {
      return '[MAX_DEPTH]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
      const bounded = value.slice(0, SANITIZER_MAX_ARRAY_LENGTH);
      return bounded
        .map((item) => this.sanitizeValue(item, depth + 1, seen))
        .filter((item) => item !== undefined);
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        continue;
      }
      const cleaned = this.sanitizeValue(v, depth + 1, seen);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }

  private sanitizePrimitive(value: string | number | boolean): AiRunMetadataValue | undefined {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    const cleaned = this.sanitizeString(value, SANITIZER_MAX_STRING_LENGTH);
    return cleaned.length > 0 ? cleaned : undefined;
  }

  private sanitizeString(raw: string, maxLength: number): string {
    // eslint-disable-next-line no-control-regex
    let text = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
    if (CLINICAL_OR_PHI_PATTERN.test(text)) {
      return '[REDACTED_PHI]';
    }
    for (const rule of PROHIBITED_CONTENT_PATTERNS) {
      text = text.replace(rule.pattern, rule.replace);
    }
    return text.slice(0, maxLength);
  }
}
