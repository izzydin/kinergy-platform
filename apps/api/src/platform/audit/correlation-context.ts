import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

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
    const incomingCorrelationId = readHeaderValue(req.headers?.['x-correlation-id']);
    const incomingRequestId = readHeaderValue(req.headers?.['x-request-id']);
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
  }
}
