import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import {
  TraceContext,
  TraceContextData,
  generateSpanId,
  generateTraceId,
  normalizeTracestate,
  parseTraceparent,
} from '../../ai/observability/trace-context';

export interface CorrelationContextData {
  readonly correlationId: string;
  readonly requestId: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly sourceChannel: 'API' | 'WORKER' | 'SYSTEM';
}

/**
 * AsyncLocalStorage-backed correlation context shared across HTTP requests and background workers.
 */
export class CorrelationContext {
  private static readonly storage = new AsyncLocalStorage<CorrelationContextData>();

  public static run<R>(data: CorrelationContextData, callback: () => R): R {
    return this.storage.run(Object.freeze({ ...data }), callback);
  }

  public static current(): CorrelationContextData | null {
    return this.storage.getStore() ?? null;
  }
}

const SAFE_CORRELATION_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export function normalizeExternalCorrelationId(
  value: string | string[] | undefined,
): string | null {
  const raw =
    typeof value === 'string'
      ? value
      : Array.isArray(value) && typeof value[0] === 'string'
        ? value[0]
        : null;
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!SAFE_CORRELATION_ID_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim().slice(0, 128);
  }
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim().length > 0) {
    return value[0].trim().slice(0, 128);
  }
  return null;
}

@Injectable()
export class CorrelationContextMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incomingCorrelationId = normalizeExternalCorrelationId(req.headers?.['x-correlation-id']);
    const incomingRequestId = normalizeExternalCorrelationId(req.headers?.['x-request-id']);
    const correlationId = incomingCorrelationId || incomingRequestId || randomUUID();
    const requestId = incomingRequestId || correlationId;

    if (typeof res.setHeader === 'function') {
      res.setHeader('x-correlation-id', correlationId);
      res.setHeader('x-request-id', requestId);
    }

    const forwardedFor = readHeaderValue(req.headers?.['x-forwarded-for']);
    const rawIp = forwardedFor ? forwardedFor.split(',')[0]?.trim() : req.ip;
    const ipAddress = rawIp ? rawIp.slice(0, 45) : null;
    const rawUserAgent = readHeaderValue(req.headers?.['user-agent']);
    const userAgent = rawUserAgent ? rawUserAgent.slice(0, 256) : null;

    const runWithCorrelation = (): void => {
      CorrelationContext.run(
        {
          correlationId,
          requestId,
          ipAddress,
          userAgent,
          sourceChannel: 'API',
        },
        next,
      );
    };

    if (process.env.TRACING_ENABLED === 'true' && process.env.OBSERVABILITY_ENABLED !== 'false') {
      const traceCtx = resolveHttpTraceContext(req.headers);
      TraceContext.run(traceCtx, runWithCorrelation);
      return;
    }

    runWithCorrelation();
  }
}

function resolveHttpTraceContext(
  headers?: Readonly<Record<string, string | string[] | undefined>>,
): TraceContextData {
  const trustIncoming = process.env.TRUSTED_TRACE_CONTEXT_ENABLED === 'true';
  if (trustIncoming && headers) {
    const parsed = parseTraceparent(headers['traceparent']);
    if (parsed) {
      return {
        traceId: parsed.traceId,
        spanId: parsed.spanId,
        sampled: parsed.sampled,
        tracestate: normalizeTracestate(headers['tracestate']),
      };
    }
  }

  const rawRate = process.env.TRACING_SAMPLE_RATE;
  const rate =
    rawRate !== undefined && Number.isFinite(Number(rawRate))
      ? Math.min(1, Math.max(0, Number(rawRate)))
      : process.env.NODE_ENV === 'production'
        ? 0.1
        : 1.0;

  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    sampled: rate >= 1 ? true : rate <= 0 ? false : Math.random() < rate,
  };
}
