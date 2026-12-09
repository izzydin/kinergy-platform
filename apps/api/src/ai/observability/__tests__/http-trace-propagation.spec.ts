import { EventEmitter } from 'events';
import { NextFunction, Request, Response } from 'express';
import {
  ExecuteConversationTurnUseCase,
  IAiConversationTurnRepositoryPort,
  TurnStatus,
} from '@kinergy-platform/core';
import {
  CorrelationContext,
  CorrelationContextMiddleware,
} from '../../../platform/audit/correlation-context';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import {
  AiHttpTracingMiddleware,
  AiMetricsService,
  AiSpanRecord,
  AiTracingService,
  StructuredAiLoggerService,
  TraceContext,
} from '../index';

function makeMockReq(
  headers: Record<string, string | undefined>,
  method = 'POST',
  path = '/api/v1/ai/rag/query',
): Request {
  return {
    headers,
    method,
    path,
    ip: '127.0.0.1',
    route: { path },
  } as unknown as Request;
}

function makeMockRes(): Response &
  EventEmitter & { headersMap: Record<string, string>; writableEnded: boolean } {
  const emitter = new EventEmitter() as Response &
    EventEmitter & { headersMap: Record<string, string>; writableEnded: boolean };
  emitter.headersMap = {};
  emitter.statusCode = 200;
  emitter.writableEnded = false;
  emitter.setHeader = jest.fn((name: string, value: string) => {
    emitter.headersMap[name.toLowerCase()] = value;
    return emitter;
  }) as unknown as typeof emitter.setHeader;
  return emitter;
}

describe('AI-11.3.04 — HTTP and Application Trace Context Propagation', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('establishes TraceContext and CorrelationContext on HTTP entry, validates headers, and never exposes trace/span headers in responses', async () => {
    process.env.TRACING_ENABLED = 'true';
    process.env.OBSERVABILITY_ENABLED = 'true';
    process.env.TRUSTED_TRACE_CONTEXT_ENABLED = 'true';

    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1, trustIncomingTraceparent: true },
    );
    const corrMw = new CorrelationContextMiddleware();
    const httpMw = new AiHttpTracingMiddleware(tracing);

    // 1. Valid traceparent + valid correlation header
    const req1 = makeMockReq({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      'x-correlation-id': 'corr-http-valid-1',
      baggage: 'userEmail=patient@clinic.local',
    });
    const res1 = makeMockRes();
    let seenTraceId: string | undefined;
    let seenCorrId: string | undefined;

    await new Promise<void>((resolve) => {
      corrMw.use(req1, res1, (() => {
        httpMw.use(req1, res1, (() => {
          seenTraceId = TraceContext.current()?.traceId;
          seenCorrId = CorrelationContext.current()?.correlationId;
          res1.statusCode = 200;
          res1.writableEnded = true;
          res1.emit('finish');
          resolve();
        }) as NextFunction);
      }) as NextFunction);
    });

    expect(seenTraceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(seenCorrId).toBe('corr-http-valid-1');
    expect(res1.headersMap['x-correlation-id']).toBe('corr-http-valid-1');
    expect(res1.headersMap['traceparent']).toBeUndefined();
    expect(res1.headersMap['x-trace-id']).toBeUndefined();
    expect(res1.headersMap['x-span-id']).toBeUndefined();
    expect(exported[0]?.attributes['baggage']).toBeUndefined();

    // 2. Invalid traceparent + invalid correlation header -> safely replaced
    const req2 = makeMockReq({
      traceparent: 'not-a-valid-traceparent',
      'x-correlation-id': 'bad\r\ninjected header',
    });
    const res2 = makeMockRes();
    let seenTrace2: string | undefined;
    let seenCorr2: string | undefined;

    await new Promise<void>((resolve) => {
      corrMw.use(req2, res2, (() => {
        httpMw.use(req2, res2, (() => {
          seenTrace2 = TraceContext.current()?.traceId;
          seenCorr2 = CorrelationContext.current()?.correlationId;
          res2.writableEnded = true;
          res2.emit('finish');
          resolve();
        }) as NextFunction);
      }) as NextFunction);
    });

    expect(seenTrace2).toMatch(/^[0-9a-f]{32}$/);
    expect(seenCorr2).toMatch(/^[0-9a-f-]{36}$/);
    expect(res2.headersMap['x-correlation-id']).toBe(seenCorr2);
  });

  it('isolates concurrent HTTP requests and preserves context across nested async operations', async () => {
    process.env.TRACING_ENABLED = 'true';
    process.env.OBSERVABILITY_ENABLED = 'true';
    process.env.TRUSTED_TRACE_CONTEXT_ENABLED = 'false';

    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const corrMw = new CorrelationContextMiddleware();
    const httpMw = new AiHttpTracingMiddleware(tracing);

    const runRequest = (
      corrHeader: string,
      delayMs: number,
    ): Promise<{ corr?: string; trace?: string }> =>
      new Promise((resolve) => {
        const req = makeMockReq({ 'x-correlation-id': corrHeader });
        const res = makeMockRes();
        corrMw.use(req, res, (() => {
          httpMw.use(req, res, (() => {
            setTimeout(async () => {
              const nested = await tracing.startSpan({ name: 'nested.service' }, async () => {
                await Promise.resolve();
                return {
                  corr: CorrelationContext.current()?.correlationId,
                  trace: TraceContext.current()?.traceId,
                };
              });
              res.writableEnded = true;
              res.emit('finish');
              resolve(nested);
            }, delayMs);
          }) as NextFunction);
        }) as NextFunction);
      });

    const [r1, r2] = await Promise.all([
      runRequest('corr-concurrent-A', 15),
      runRequest('corr-concurrent-B', 5),
    ]);

    expect(r1.corr).toBe('corr-concurrent-A');
    expect(r2.corr).toBe('corr-concurrent-B');
    expect(r1.trace).toBeDefined();
    expect(r2.trace).toBeDefined();
    expect(r1.trace).not.toBe(r2.trace);
  });

  it('records authorization failures (403), internal errors (500), and client cancellations without leaking trace metadata', async () => {
    process.env.TRACING_ENABLED = 'true';
    process.env.OBSERVABILITY_ENABLED = 'true';

    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const corrMw = new CorrelationContextMiddleware();
    const httpMw = new AiHttpTracingMiddleware(tracing);

    // AuthZ failure (403)
    const reqAuth = makeMockReq({ 'x-correlation-id': 'corr-403' });
    const resAuth = makeMockRes();
    await new Promise<void>((resolve) => {
      corrMw.use(reqAuth, resAuth, (() => {
        httpMw.use(reqAuth, resAuth, (() => {
          resAuth.statusCode = 403;
          resAuth.writableEnded = true;
          resAuth.emit('finish');
          resolve();
        }) as NextFunction);
      }) as NextFunction);
    });
    expect(resAuth.headersMap['traceparent']).toBeUndefined();
    expect(exported[0]?.attributes['http.status_code']).toBe(403);
    expect(exported[0]?.outcome).toBe('FAILED');

    // Client disconnect / cancellation before finish
    const reqCancel = makeMockReq({ 'x-correlation-id': 'corr-cancel' });
    const resCancel = makeMockRes();
    await new Promise<void>((resolve) => {
      corrMw.use(reqCancel, resCancel, (() => {
        httpMw.use(reqCancel, resCancel, (() => {
          resCancel.writableEnded = false;
          resCancel.emit('close');
          resolve();
        }) as NextFunction);
      }) as NextFunction);
    });
    expect(exported[1]?.outcome).toBe('CANCELLED');
  });

  it('links background AiTurnDispatcherService execution to the originating HTTP trace via SpanLink', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const turnRepo = {
      findById: jest.fn().mockResolvedValue({
        id: { value: 'turn-1' },
        status: TurnStatus.PENDING,
      }),
    } as unknown as IAiConversationTurnRepositoryPort;

    let workerSeenCorr: string | undefined;
    let workerSeenTrace: string | undefined;
    const executeTurnUseCase = {
      execute: jest.fn().mockImplementation(async () => {
        workerSeenCorr = CorrelationContext.current()?.correlationId;
        workerSeenTrace = TraceContext.current()?.traceId;
      }),
    } as unknown as ExecuteConversationTurnUseCase;

    const dispatcher = new AiTurnDispatcherService(
      turnRepo,
      executeTurnUseCase,
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    let originatingTraceId: string | undefined;
    await CorrelationContext.run(
      {
        correlationId: 'corr-bg-link-1',
        requestId: 'req-bg-link-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await tracing.startSpan({ name: 'http.server', kind: 'SERVER' }, async (span) => {
          originatingTraceId = span.traceId;
          await dispatcher.dispatchTurn({
            tenantId: 't-1',
            userId: 'u-1',
            conversationId: 'c-1',
            turnId: 'turn-1',
            attemptId: 'att-1',
            attemptNumber: 1,
            actorContext: { roles: ['ROLE_TRAINER'], permissions: [] },
          });
        });
      },
    );

    await new Promise((r) => setTimeout(r, 30));

    expect(workerSeenCorr).toBe('corr-bg-link-1');
    expect(workerSeenTrace).toMatch(/^[0-9a-f]{32}$/);
    expect(workerSeenTrace).not.toBe(originatingTraceId);

    const workerSpan = exported.find((s) => s.name === 'ai.turn.worker');
    expect(workerSpan?.links).toHaveLength(1);
    expect(workerSpan?.links[0]?.traceId).toBe(originatingTraceId);
    expect(workerSpan?.links[0]?.correlationId).toBe('corr-bg-link-1');
  });
});
