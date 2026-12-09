import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { TraceContext } from './trace-context';
import { ILoggerPort, LOGGER_PORT } from '../../platform/logging/logger-port.interface';
import {
  AiServiceName,
  AiStructuredLogEvent,
  RecordStructuredAiLogInput,
} from './structured-ai-log-event.types';

export const STRUCTURED_AI_LOGGER = Symbol('StructuredAiLogger');

const MAX_SAFE_STRING_LENGTH = 256;

function stripControlChars(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
}

function sanitizeSafeText(raw: string): string {
  return stripControlChars(raw)
    .replace(/([?&](?:token|api_?key|secret|password|auth)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\bAuthorization\s*:\s*[^\r\n,;]+/gi, 'Authorization: [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]')
    .replace(
      /\b(password|secret|api_?key|access_?token|refresh_?token|client_secret)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]',
    )
    .replace(
      /\b(?:postgres(?:ql)?|mysql|redis|mongodb|amqp|https?):\/\/[^\s:@/]+:[^\s@/]+@[^\s]+/gi,
      '[REDACTED_CREDENTIAL_URL]',
    )
    .replace(
      /https?:\/\/(?:127\.0\.0\.1|localhost|ollama|host\.docker\.internal)(?::\d+)?/gi,
      '[REDACTED_INTERNAL_URL]',
    )
    .replace(
      /(?:[A-Za-z]:\\[^\s"']+|\/(?:Users|home|var|tmp|etc|opt|srv|app)\/[^\s"']+)/g,
      '[REDACTED_PATH]',
    )
    .slice(0, MAX_SAFE_STRING_LENGTH);
}

function normalizeNonNegativeDuration(durationMs: number | undefined): number | undefined {
  if (durationMs === undefined || typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
    return undefined;
  }
  return Math.max(0, Math.round(durationMs * 100) / 100);
}

function normalizeNonNegativeInteger(value: number | undefined): number | undefined {
  if (value === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function cleanOptionalString(value: string | undefined, maxLen = 128): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = stripControlChars(value);
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.slice(0, maxLen);
}

export interface CreateStructuredAiLogOptions {
  readonly defaultService?: AiServiceName;
  readonly defaultEnvironment?: string;
}

/**
 * Builds a canonical, privacy-safe structured AI log event containing only
 * defined relevant fields, UTC timestamp, non-negative duration, and
 * AsyncLocalStorage correlation metadata.
 */
export function createStructuredAiLogEvent(
  input: RecordStructuredAiLogInput,
  options: CreateStructuredAiLogOptions = {},
): AiStructuredLogEvent {
  const ctx = CorrelationContext.current();
  const traceCtx = TraceContext.current();
  const timestamp = (
    input.timestamp instanceof Date && !Number.isNaN(input.timestamp.getTime())
      ? input.timestamp
      : new Date()
  ).toISOString();

  const service: AiServiceName =
    input.service ??
    options.defaultService ??
    (ctx?.sourceChannel === 'WORKER' ? 'kinergy-worker' : 'kinergy-api');
  const environment =
    cleanOptionalString(input.environment, 64) ??
    cleanOptionalString(options.defaultEnvironment, 64) ??
    cleanOptionalString(process.env.NODE_ENV, 64) ??
    'development';

  const correlationId = cleanOptionalString(input.correlationId ?? ctx?.correlationId, 128);
  const requestId = cleanOptionalString(input.requestId ?? ctx?.requestId, 128);
  const traceId = cleanOptionalString(input.traceId ?? traceCtx?.traceId, 64);
  const spanId = cleanOptionalString(input.spanId ?? traceCtx?.spanId, 32);
  const parentSpanId = cleanOptionalString(input.parentSpanId ?? traceCtx?.parentSpanId, 32);
  const provider = cleanOptionalString(input.provider, 64);
  const model = cleanOptionalString(input.model, 128);
  const durationMs = normalizeNonNegativeDuration(input.durationMs);
  const ttftMs = normalizeNonNegativeDuration(input.ttftMs);
  const outputTokenCount = normalizeNonNegativeInteger(input.outputTokenCount);
  const streamingOutcome = input.streamingOutcome;
  const stage = cleanOptionalString(input.stage, 64);
  const attempt = normalizeNonNegativeInteger(input.attempt);
  const attemptId = cleanOptionalString(input.attemptId, 128);
  const ingestionJobId = cleanOptionalString(input.ingestionJobId, 128);
  const documentId = cleanOptionalString(input.documentId, 128);
  const documentVersionId = cleanOptionalString(input.documentVersionId, 128);
  const isTerminal = typeof input.isTerminal === 'boolean' ? input.isTerminal : undefined;
  const batchSize = normalizeNonNegativeInteger(input.batchSize);
  const itemCount = normalizeNonNegativeInteger(input.itemCount);
  const batchCount = normalizeNonNegativeInteger(input.batchCount);
  const retryCount = normalizeNonNegativeInteger(input.retryCount);
  const strategy = cleanOptionalString(input.strategy, 32);
  const resultCount = normalizeNonNegativeInteger(input.resultCount);
  const isEmpty = typeof input.isEmpty === 'boolean' ? input.isEmpty : undefined;
  const rerankingEnabled =
    typeof input.rerankingEnabled === 'boolean' ? input.rerankingEnabled : undefined;
  const degraded = typeof input.degraded === 'boolean' ? input.degraded : undefined;
  const errorCategory = cleanOptionalString(input.errorCategory, 64);
  const errorCode = cleanOptionalString(input.errorCode, 96);
  const safeMessage =
    typeof input.message === 'string' && input.message.trim().length > 0
      ? sanitizeSafeText(input.message.trim())
      : undefined;

  return {
    timestamp,
    level: input.level,
    event: input.event,
    service,
    component: cleanOptionalString(input.component, 96) ?? 'UnknownComponent',
    environment,
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    operation: cleanOptionalString(input.operation, 96) ?? 'unknown',
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(outputTokenCount !== undefined ? { outputTokenCount } : {}),
    ...(streamingOutcome !== undefined ? { streamingOutcome } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(ingestionJobId !== undefined ? { ingestionJobId } : {}),
    ...(documentId !== undefined ? { documentId } : {}),
    ...(documentVersionId !== undefined ? { documentVersionId } : {}),
    ...(isTerminal !== undefined ? { isTerminal } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(itemCount !== undefined ? { itemCount } : {}),
    ...(batchCount !== undefined ? { batchCount } : {}),
    ...(retryCount !== undefined ? { retryCount } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(resultCount !== undefined ? { resultCount } : {}),
    ...(isEmpty !== undefined ? { isEmpty } : {}),
    ...(rerankingEnabled !== undefined ? { rerankingEnabled } : {}),
    ...(degraded !== undefined ? { degraded } : {}),
    ...(errorCategory !== undefined ? { errorCategory } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(safeMessage !== undefined ? { message: safeMessage } : {}),
  };
}

/**
 * Best-effort structured logger for Kynergy AI/RAG operations.
 * Reuses ILoggerPort (PlatformLoggerService / NestJS Logger) and never throws
 * or blocks business execution if logging fails.
 */
export interface StructuredAiIncidentSummary {
  readonly timestamp: string;
  readonly event: string;
  readonly component: string;
  readonly operation: string;
  readonly stage: string | null;
  readonly errorCategory: string | null;
  readonly errorCode: string | null;
  readonly severity: 'WARN' | 'ERROR';
  readonly outcome: string | null;
  readonly correlationId: string | null;
}

const MAX_RECENT_INCIDENTS = 100;

@Injectable()
export class StructuredAiLoggerService {
  private readonly fallbackLogger = new Logger(StructuredAiLoggerService.name);
  private readonly recentIncidents: StructuredAiIncidentSummary[] = [];

  constructor(
    @Optional()
    @Inject(LOGGER_PORT)
    private readonly loggerPort?: ILoggerPort,
  ) {}

  public emit(input: RecordStructuredAiLogInput): AiStructuredLogEvent | null {
    try {
      const event = createStructuredAiLogEvent(input);
      if (event.level === 'ERROR' || event.level === 'WARN') {
        this.recordRecentIncident(event);
      }
      const serialized = JSON.stringify(event);
      this.dispatch(event.level, serialized, event.component);
      return event;
    } catch {
      return null;
    }
  }

  public getRecentIncidents(options?: {
    readonly limit?: number;
    readonly startMs?: number;
    readonly endMs?: number;
  }): readonly StructuredAiIncidentSummary[] {
    const limit = Math.min(Math.max(1, options?.limit ?? 20), MAX_RECENT_INCIDENTS);
    const filtered: StructuredAiIncidentSummary[] = [];
    for (let i = this.recentIncidents.length - 1; i >= 0; i -= 1) {
      const item = this.recentIncidents[i]!;
      const ts = Date.parse(item.timestamp);
      if (options?.startMs !== undefined && Number.isFinite(ts) && ts < options.startMs) {
        continue;
      }
      if (options?.endMs !== undefined && Number.isFinite(ts) && ts > options.endMs) {
        continue;
      }
      filtered.push(item);
      if (filtered.length >= limit) {
        break;
      }
    }
    return filtered;
  }

  private recordRecentIncident(event: AiStructuredLogEvent): void {
    this.recentIncidents.push({
      timestamp: event.timestamp,
      event: event.event,
      component: event.component,
      operation: event.operation,
      stage: event.stage ?? null,
      errorCategory: event.errorCategory ?? null,
      errorCode: event.errorCode ?? null,
      severity: event.level === 'ERROR' ? 'ERROR' : 'WARN',
      outcome: event.status ?? null,
      correlationId: event.correlationId ?? null,
    });
    if (this.recentIncidents.length > MAX_RECENT_INCIDENTS) {
      this.recentIncidents.shift();
    }
  }

  public info(input: Omit<RecordStructuredAiLogInput, 'level'>): AiStructuredLogEvent | null {
    return this.emit({ ...input, level: 'INFO' });
  }

  public warn(input: Omit<RecordStructuredAiLogInput, 'level'>): AiStructuredLogEvent | null {
    return this.emit({ ...input, level: 'WARN' });
  }

  public error(input: Omit<RecordStructuredAiLogInput, 'level'>): AiStructuredLogEvent | null {
    return this.emit({ ...input, level: 'ERROR' });
  }

  public debug(input: Omit<RecordStructuredAiLogInput, 'level'>): AiStructuredLogEvent | null {
    return this.emit({ ...input, level: 'DEBUG' });
  }

  private dispatch(level: AiStructuredLogEvent['level'], payload: string, component: string): void {
    const target = this.loggerPort;
    if (target) {
      switch (level) {
        case 'ERROR':
          target.error(payload, undefined, component);
          return;
        case 'WARN':
          target.warn(payload, component);
          return;
        case 'DEBUG':
          target.debug(payload, component);
          return;
        case 'INFO':
        default:
          target.log(payload, component);
          return;
      }
    }

    switch (level) {
      case 'ERROR':
        this.fallbackLogger.error(payload, undefined, component);
        return;
      case 'WARN':
        this.fallbackLogger.warn(payload, component);
        return;
      case 'DEBUG':
        this.fallbackLogger.debug(payload, component);
        return;
      case 'INFO':
      default:
        this.fallbackLogger.log(payload, component);
        return;
    }
  }
}
