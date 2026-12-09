import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { classifyAiException } from './ai-exception-classifier';
import {
  ALLOWED_SPAN_ATTRIBUTES,
  AiActiveSpan,
  AiSpanAttributes,
  AiSpanAttributeValue,
  AiSpanEvent,
  AiSpanKind,
  AiSpanLink,
  AiSpanOutcome,
  AiSpanRecord,
  AiSpanStatus,
  AiTraceExporterPort,
  AiTracingOptions,
  PROHIBITED_SPAN_ATTRIBUTES,
} from './ai-tracing.types';
import {
  TraceContext,
  TraceContextData,
  generateSpanId,
  generateTraceId,
  normalizeTracestate,
  parseTraceparent,
} from './trace-context';

export const AI_TRACING_SERVICE = Symbol('AiTracingService');
export const AI_TRACE_EXPORTER = Symbol('AiTraceExporter');

const MAX_ATTR_VALUE_LENGTH = 128;

const NOOP_SPAN: AiActiveSpan = {
  traceId: '00000000000000000000000000000000',
  spanId: '0000000000000000',
  isRecording: false,
  setAttribute: () => undefined,
  setAttributes: () => undefined,
  addEvent: () => undefined,
  setOutcome: () => undefined,
  recordSafeException: () => undefined,
};

function sanitizeAttributeValue(raw: AiSpanAttributeValue): AiSpanAttributeValue {
  if (typeof raw !== 'string') {
    return raw;
  }
  const normalized = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (
    /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/i.test(normalized) ||
    /\bsk-[A-Za-z0-9_-]{8,}/.test(normalized) ||
    /([?&](?:token|api_?key|secret|password|auth)=)[^&\s]+/i.test(normalized) ||
    /\b(?:password|secret|api_?key|access_?token|refresh_?token|client_secret)\s*[:=]\s*\S+/i.test(
      normalized,
    ) ||
    /postgres(?:ql)?:\/\/\S+/i.test(normalized) ||
    /https?:\/\/\S+/i.test(normalized) ||
    /(?:[A-Za-z]:\\[^\s"']+|\/(?:Users|home|var|tmp|etc|opt|srv|app)\/[^\s"']+)/.test(normalized)
  ) {
    return '[REDACTED]';
  }
  return normalized.slice(0, MAX_ATTR_VALUE_LENGTH);
}

function sanitizeSpanAttributes(raw?: AiSpanAttributes): Record<string, AiSpanAttributeValue> {
  if (!raw) return {};
  const out: Record<string, AiSpanAttributeValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      value === undefined ||
      PROHIBITED_SPAN_ATTRIBUTES.has(key) ||
      !ALLOWED_SPAN_ATTRIBUTES.has(key)
    ) {
      continue;
    }
    const cleaned = sanitizeAttributeValue(value);
    if (typeof cleaned === 'string' && cleaned.length === 0) continue;
    out[key] = cleaned;
  }
  return out;
}

function resolveDefaultEnabled(): boolean {
  if (process.env.OBSERVABILITY_ENABLED === 'false') return false;
  return process.env.TRACING_ENABLED === 'true';
}

function resolveDefaultSampleRate(): number {
  const raw = process.env.TRACING_SAMPLE_RATE;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  }
  return process.env.NODE_ENV === 'production' ? 0.1 : 1.0;
}

export interface StartSpanOptions {
  readonly name: string;
  readonly kind?: AiSpanKind;
  readonly attributes?: AiSpanAttributes;
  readonly links?: readonly AiSpanLink[];
  readonly parentContext?: TraceContextData | null;
}

/**
 * Zero-dependency, W3C Trace Context / OpenTelemetry-compatible tracing service.
 *
 * Design guarantees:
 * - Disabled by default (`TRACING_ENABLED=false`) with zero-allocation no-op spans.
 * - Idempotent initialization and graceful shutdown for application and Jest lifecycles.
 * - Strict attribute allowlist + secret redaction (never captures prompts, SQL params, or tokens).
 * - Exporter failures are isolated and never break business execution.
 */
@Injectable()
export class AiTracingService implements OnModuleDestroy {
  private readonly logger = new Logger(AiTracingService.name);
  private enabled: boolean;
  private sampleRate: number;
  private serviceName: string;
  private serviceVersion: string;
  private environment: string;
  private trustIncomingTraceparent: boolean;
  private initialized = false;
  private isShutDown = false;
  private internalErrorCount = 0;
  private hasLoggedExporterWarning = false;

  constructor(
    @Optional()
    @Inject(AI_TRACE_EXPORTER)
    private readonly exporter?: AiTraceExporterPort,
    @Optional()
    options?: AiTracingOptions,
  ) {
    this.enabled = options?.enabled ?? resolveDefaultEnabled();
    this.sampleRate = this.clampSampleRate(options?.sampleRate ?? resolveDefaultSampleRate());
    this.serviceName = options?.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'kinergy-api';
    this.serviceVersion = options?.serviceVersion ?? process.env.npm_package_version ?? '1.0.0';
    this.environment = options?.environment ?? process.env.NODE_ENV ?? 'development';
    this.trustIncomingTraceparent =
      options?.trustIncomingTraceparent ?? process.env.TRUSTED_TRACE_CONTEXT_ENABLED === 'true';
    this.initialized = true;
  }

  /**
   * Idempotent initialization helper (safe to call repeatedly in tests or bootstrap).
   */
  public initialize(options?: AiTracingOptions): void {
    if (this.initialized && !this.isShutDown && !options) {
      return;
    }
    if (options?.enabled !== undefined) this.enabled = options.enabled;
    if (options?.sampleRate !== undefined) {
      this.sampleRate = this.clampSampleRate(options.sampleRate);
    }
    if (options?.serviceName !== undefined) this.serviceName = options.serviceName;
    if (options?.serviceVersion !== undefined) this.serviceVersion = options.serviceVersion;
    if (options?.environment !== undefined) this.environment = options.environment;
    if (options?.trustIncomingTraceparent !== undefined) {
      this.trustIncomingTraceparent = options.trustIncomingTraceparent;
    }
    this.initialized = true;
    this.isShutDown = false;
  }

  public isEnabled(): boolean {
    return this.enabled && !this.isShutDown;
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public getInternalErrorCount(): number {
    return this.internalErrorCount;
  }

  public getResourceAttributes(): Readonly<Record<string, string>> {
    return {
      'service.name': this.serviceName,
      'service.version': this.serviceVersion,
      environment: this.environment,
    };
  }

  /**
   * Resolves incoming W3C trace context from headers.
   * Untrusted external `traceparent` headers are ignored unless `trustIncomingTraceparent` is true.
   * External `baggage` headers are always dropped.
   */
  public createContextFromHeaders(
    headers?: Readonly<Record<string, string | string[] | undefined>>,
  ): TraceContextData {
    if (this.trustIncomingTraceparent && headers) {
      const parsed = parseTraceparent(headers['traceparent']);
      if (parsed) {
        return {
          traceId: parsed.traceId,
          spanId: parsed.spanId,
          sampled: parsed.sampled && this.shouldSample(),
          tracestate: normalizeTracestate(headers['tracestate']),
        };
      }
    }

    return {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      sampled: this.isEnabled() ? this.shouldSample() : false,
    };
  }

  public beginSpan(options: StartSpanOptions): {
    readonly span: AiActiveSpan;
    readonly context: TraceContextData | null;
    end(): void;
  } {
    if (!this.isEnabled()) {
      return { span: NOOP_SPAN, context: TraceContext.current(), end: () => undefined };
    }

    const activeParent =
      options.parentContext === null ? null : (options.parentContext ?? TraceContext.current());
    const sampled = activeParent ? activeParent.sampled : this.shouldSample();
    const traceId = activeParent?.traceId ?? generateTraceId();
    const parentSpanId = activeParent?.spanId;
    const spanId = generateSpanId();

    const nextCtx: TraceContextData = {
      traceId,
      spanId,
      parentSpanId,
      sampled,
      tracestate: activeParent?.tracestate,
    };

    if (!sampled) {
      return { span: NOOP_SPAN, context: nextCtx, end: () => undefined };
    }

    const startTimeMs = Date.now();
    const startPerf = performance.now();
    const attributes: Record<string, AiSpanAttributeValue> = {
      ...sanitizeSpanAttributes(options.attributes),
    };
    const events: AiSpanEvent[] = [];
    const links: AiSpanLink[] = (options.links ?? []).map((l) => ({
      traceId: l.traceId,
      spanId: l.spanId,
      ...(l.correlationId ? { correlationId: l.correlationId } : {}),
      ...(l.attributes ? { attributes: sanitizeSpanAttributes(l.attributes) } : {}),
    }));

    let status: AiSpanStatus = 'OK';
    let outcome: AiSpanOutcome = 'SUCCESS';
    let errorCategory: string | undefined;
    let errorCode: string | undefined;
    let safeErrorMessage: string | undefined;
    let finalized = false;

    const spanHandle: AiActiveSpan = {
      traceId,
      spanId,
      isRecording: true,
      setAttribute: (key, value) => {
        if (
          value === undefined ||
          PROHIBITED_SPAN_ATTRIBUTES.has(key) ||
          !ALLOWED_SPAN_ATTRIBUTES.has(key)
        ) {
          return;
        }
        const cleaned = sanitizeAttributeValue(value);
        if (typeof cleaned === 'string' && cleaned.length === 0) return;
        attributes[key] = cleaned;
      },
      setAttributes: (attrs) => {
        Object.assign(attributes, sanitizeSpanAttributes(attrs));
      },
      addEvent: (name, attrs) => {
        events.push({
          name,
          timestampMs: Date.now(),
          ...(attrs ? { attributes: sanitizeSpanAttributes(attrs) } : {}),
        });
      },
      setOutcome: (nextOutcome) => {
        outcome = nextOutcome;
        status = nextOutcome === 'FAILED' || nextOutcome === 'TIMEOUT' ? 'ERROR' : 'OK';
      },
      recordSafeException: (error) => {
        const classified = classifyAiException(error);
        errorCategory = classified.errorCategory;
        errorCode = classified.errorCode;
        safeErrorMessage = classified.safeMessage;
        attributes['error.category'] = classified.errorCategory;
        attributes['error.code'] = classified.errorCode;
        if (classified.errorCategory === 'CANCELLED') {
          outcome = 'CANCELLED';
          status = 'OK';
        } else if (classified.errorCategory === 'PROVIDER_TIMEOUT') {
          outcome = 'TIMEOUT';
          status = 'ERROR';
        } else {
          outcome = 'FAILED';
          status = 'ERROR';
        }
      },
    };

    const end = (): void => {
      if (finalized) return;
      finalized = true;
      const durationMs = Math.max(0, Math.round((performance.now() - startPerf) * 1000) / 1000);
      const record: AiSpanRecord = {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: options.name,
        kind: options.kind ?? 'INTERNAL',
        startTimeMs,
        endTimeMs: startTimeMs + durationMs,
        durationMs,
        status,
        outcome,
        sampled: true,
        serviceName: this.serviceName,
        serviceVersion: this.serviceVersion,
        environment: this.environment,
        attributes,
        events,
        links,
        ...(errorCategory ? { errorCategory } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(safeErrorMessage ? { safeErrorMessage } : {}),
      };
      this.safeExport(record);
    };

    return { span: spanHandle, context: nextCtx, end };
  }

  public startSpan<T>(options: StartSpanOptions, fn: (span: AiActiveSpan) => T): T {
    if (!this.isEnabled()) {
      return fn(NOOP_SPAN);
    }

    const activeParent =
      options.parentContext === null ? null : (options.parentContext ?? TraceContext.current());
    const sampled = activeParent ? activeParent.sampled : this.shouldSample();
    const traceId = activeParent?.traceId ?? generateTraceId();
    const parentSpanId = activeParent?.spanId;
    const spanId = generateSpanId();

    if (!sampled) {
      return TraceContext.run(
        { traceId, spanId, parentSpanId, sampled: false, tracestate: activeParent?.tracestate },
        () => fn(NOOP_SPAN),
      );
    }

    const startTimeMs = Date.now();
    const startPerf = performance.now();
    const attributes: Record<string, AiSpanAttributeValue> = {
      ...sanitizeSpanAttributes(options.attributes),
    };
    const events: AiSpanEvent[] = [];
    const links: AiSpanLink[] = (options.links ?? []).map((l) => ({
      traceId: l.traceId,
      spanId: l.spanId,
      ...(l.correlationId ? { correlationId: l.correlationId } : {}),
      ...(l.attributes ? { attributes: sanitizeSpanAttributes(l.attributes) } : {}),
    }));

    let status: AiSpanStatus = 'OK';
    let outcome: AiSpanOutcome = 'SUCCESS';
    let errorCategory: string | undefined;
    let errorCode: string | undefined;
    let safeErrorMessage: string | undefined;
    let finalized = false;

    const spanHandle: AiActiveSpan = {
      traceId,
      spanId,
      isRecording: true,
      setAttribute: (key, value) => {
        if (
          value === undefined ||
          PROHIBITED_SPAN_ATTRIBUTES.has(key) ||
          !ALLOWED_SPAN_ATTRIBUTES.has(key)
        ) {
          return;
        }
        const cleaned = sanitizeAttributeValue(value);
        if (typeof cleaned === 'string' && cleaned.length === 0) return;
        attributes[key] = cleaned;
      },
      setAttributes: (attrs) => {
        Object.assign(attributes, sanitizeSpanAttributes(attrs));
      },
      addEvent: (name, attrs) => {
        events.push({
          name,
          timestampMs: Date.now(),
          ...(attrs ? { attributes: sanitizeSpanAttributes(attrs) } : {}),
        });
      },
      setOutcome: (nextOutcome) => {
        outcome = nextOutcome;
        if (nextOutcome === 'FAILED' || nextOutcome === 'TIMEOUT') {
          status = 'ERROR';
        } else {
          status = 'OK';
        }
      },
      recordSafeException: (error) => {
        const classified = classifyAiException(error);
        errorCategory = classified.errorCategory;
        errorCode = classified.errorCode;
        safeErrorMessage = classified.safeMessage;
        attributes['error.category'] = classified.errorCategory;
        attributes['error.code'] = classified.errorCode;
        if (classified.errorCategory === 'CANCELLED') {
          outcome = 'CANCELLED';
          status = 'OK';
        } else if (classified.errorCategory === 'PROVIDER_TIMEOUT') {
          outcome = 'TIMEOUT';
          status = 'ERROR';
        } else {
          outcome = 'FAILED';
          status = 'ERROR';
        }
      },
    };

    const finishSpan = (): void => {
      if (finalized) return;
      finalized = true;
      const durationMs = Math.max(0, Math.round((performance.now() - startPerf) * 1000) / 1000);
      const record: AiSpanRecord = {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: options.name,
        kind: options.kind ?? 'INTERNAL',
        startTimeMs,
        endTimeMs: startTimeMs + durationMs,
        durationMs,
        status,
        outcome,
        sampled: true,
        serviceName: this.serviceName,
        serviceVersion: this.serviceVersion,
        environment: this.environment,
        attributes,
        events,
        links,
        ...(errorCategory ? { errorCategory } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(safeErrorMessage ? { safeErrorMessage } : {}),
      };
      this.safeExport(record);
    };

    const nextCtx: TraceContextData = {
      traceId,
      spanId,
      parentSpanId,
      sampled: true,
      tracestate: activeParent?.tracestate,
    };

    return TraceContext.run(nextCtx, () => {
      try {
        const result = fn(spanHandle);
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          'then' in result &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          return (result as unknown as Promise<unknown>).then(
            (resolved) => {
              finishSpan();
              return resolved;
            },
            (err: unknown) => {
              spanHandle.recordSafeException(err);
              finishSpan();
              throw err;
            },
          ) as unknown as T;
        }
        finishSpan();
        return result;
      } catch (err: unknown) {
        spanHandle.recordSafeException(err);
        finishSpan();
        throw err;
      }
    });
  }

  public async shutdown(): Promise<void> {
    if (this.isShutDown) return;
    this.isShutDown = true;
    try {
      await this.exporter?.shutdown?.();
    } catch (err: unknown) {
      this.recordInternalError(err);
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  private shouldSample(): boolean {
    if (this.sampleRate <= 0) return false;
    if (this.sampleRate >= 1) return true;
    return Math.random() < this.sampleRate;
  }

  private clampSampleRate(rate: number): number {
    if (!Number.isFinite(rate)) return 1.0;
    return Math.min(1, Math.max(0, rate));
  }

  private safeExport(record: AiSpanRecord): void {
    if (!this.exporter?.exportSpan) return;
    try {
      const res = this.exporter.exportSpan(record);
      if (res && typeof (res as Promise<void>).catch === 'function') {
        (res as Promise<void>).catch((err: unknown) => this.recordInternalError(err));
      }
    } catch (err: unknown) {
      this.recordInternalError(err);
    }
  }

  private recordInternalError(err: unknown): void {
    this.internalErrorCount += 1;
    if (!this.hasLoggedExporterWarning) {
      this.hasLoggedExporterWarning = true;
      const safeReason = err instanceof Error ? err.name : 'UnknownTracingError';
      this.logger.warn(`Tracing exporter degraded safely (${safeReason}).`);
    }
  }
}
