import { Inject, Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { AI_TRACING_SERVICE, AiTracingService } from './ai-tracing.service';
import { TraceContext } from './trace-context';

/**
 * Lightweight HTTP server span middleware applied exclusively to AI routes.
 * Reuses the active TraceContext established by CorrelationContextMiddleware
 * and never exposes internal trace/span metadata in HTTP response headers.
 */
@Injectable()
export class AiHttpTracingMiddleware implements NestMiddleware {
  constructor(
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
  ) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (!this.tracingService || !this.tracingService.isEnabled()) {
      next();
      return;
    }

    const parentContext = TraceContext.current();
    const safeRoute =
      typeof req.route?.path === 'string'
        ? req.route.path
        : typeof req.path === 'string'
          ? req.path.split('?')[0]
          : '/ai';

    this.tracingService.startSpan(
      {
        name: 'http.server',
        kind: 'SERVER',
        parentContext,
        attributes: {
          'http.method': req.method,
          'http.route': safeRoute,
        },
      },
      (span) =>
        new Promise<void>((resolve) => {
          let settled = false;
          const finalize = (cancelled: boolean): void => {
            if (settled) return;
            settled = true;
            const statusCode = res.statusCode;
            span.setAttribute('http.status_code', statusCode);
            if (cancelled && !res.writableEnded) {
              span.setOutcome('CANCELLED');
            } else if (statusCode >= 500) {
              span.setOutcome('FAILED');
            } else if (statusCode >= 400) {
              span.setOutcome('FAILED');
            } else {
              span.setOutcome('SUCCESS');
            }
            resolve();
          };

          res.once('finish', () => finalize(false));
          res.once('close', () => finalize(true));
          next();
        }),
    );
  }
}
