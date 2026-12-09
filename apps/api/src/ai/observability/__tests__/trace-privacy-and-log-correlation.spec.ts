import 'reflect-metadata';
import { ArgumentsHost } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Request, Response } from 'express';
import {
  CorrelationContext,
  CorrelationContextMiddleware,
} from '../../../platform/audit/correlation-context';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { AiHealthController } from '../../controllers/ai-health.controller';
import { AiIngestionController } from '../../controllers/ai-ingestion.controller';
import { AiExceptionFilter } from '../../filters/ai-exception.filter';
import { AiHttpTracingMiddleware } from '../ai-http-tracing.middleware';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import {
  createStructuredAiLogEvent,
  StructuredAiLoggerService,
} from '../structured-ai-logger.service';
import { TraceContext } from '../trace-context';

describe('AI-11.3.08 Trace-Log Correlation, Error Context, and Telemetry Privacy', () => {
  it('correlates structured logs with active traceId, spanId, parentSpanId, and correlationId', () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    const capturedLogs: ReturnType<typeof createStructuredAiLogEvent>[] = [];

    CorrelationContext.run(
      {
        correlationId: 'corr-log-trace-1',
        requestId: 'req-log-trace-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () => {
        tracing.startSpan(
          { name: 'ai.request', kind: 'INTERNAL', attributes: { operation: 'rag.ask' } },
          (parentSpan) => {
            tracing.startSpan(
              { name: 'ai.retrieval', kind: 'INTERNAL', attributes: { operation: 'rag.retrieve' } },
              (childSpan) => {
                const logEvent = createStructuredAiLogEvent({
                  level: 'INFO',
                  event: 'ai.retrieval.completed',
                  component: 'SecureSemanticSearchService',
                  operation: 'rag.retrieve',
                  status: 'SUCCESS',
                });
                capturedLogs.push(logEvent);
                expect(logEvent.correlationId).toBe('corr-log-trace-1');
                expect(logEvent.traceId).toBe(parentSpan.traceId);
                expect(logEvent.traceId).toBe(childSpan.traceId);
                expect(logEvent.spanId).toBe(childSpan.spanId);
                expect(logEvent.parentSpanId).toBe(parentSpan.spanId);
              },
            );
          },
        );
      },
    );

    expect(capturedLogs).toHaveLength(1);
    expect(exported).toHaveLength(2);
  });

  it('does not fabricate traceId, spanId, or parentSpanId when tracing is disabled or missing', () => {
    const disabledTracing = new AiTracingService(undefined, { enabled: false });

    const missingCtxLog = createStructuredAiLogEvent({
      level: 'INFO',
      event: 'ai.request.started',
      component: 'RAGOrchestratorService',
      operation: 'rag.ask',
    });
    expect(missingCtxLog.traceId).toBeUndefined();
    expect(missingCtxLog.spanId).toBeUndefined();
    expect(missingCtxLog.parentSpanId).toBeUndefined();

    disabledTracing.startSpan({ name: 'ai.request' }, () => {
      const disabledLog = createStructuredAiLogEvent({
        level: 'INFO',
        event: 'ai.request.completed',
        component: 'RAGOrchestratorService',
        operation: 'rag.ask',
        status: 'SUCCESS',
      });
      expect(disabledLog.traceId).toBeUndefined();
      expect(disabledLog.spanId).toBeUndefined();
      expect(disabledLog.parentSpanId).toBeUndefined();
    });
  });

  it('preserves classified error context internally while stripping trace details and stack traces from public API error responses', () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    const secretErr = new Error(
      'SYNTHETIC_SECRET_TOKEN_MARKER Bearer eyJhbGciOiJIUzI1NiJ9.secret postgresql://user:pass@db:5432/app SYNTHETIC_CLINICAL_DATA_MARKER',
    );
    let errorLog: ReturnType<typeof createStructuredAiLogEvent> | undefined;

    CorrelationContext.run(
      {
        correlationId: 'corr-err-1',
        requestId: 'req-err-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () => {
        expect(() =>
          tracing.startSpan(
            {
              name: 'ai.generation',
              kind: 'CLIENT',
              attributes: {
                'ai.provider': 'ollama',
                'ai.model': 'qwen3:4b',
                operation: 'llm.generate',
              },
            },
            () => {
              errorLog = createStructuredAiLogEvent({
                level: 'ERROR',
                event: 'ai.generation.failed',
                component: 'OllamaLLMAdapter',
                operation: 'llm.generate',
                provider: 'ollama',
                model: 'qwen3:4b',
                status: 'FAILED',
                errorCategory: 'INTERNAL',
                errorCode: 'AI_INTERNAL_ERROR',
                message: secretErr.message,
              });
              throw secretErr;
            },
          ),
        ).toThrow();
      },
    );

    expect(exported[0]?.status).toBe('ERROR');
    expect(exported[0]?.errorCategory).toBeDefined();
    expect(exported[0]?.errorCode).toBeDefined();
    expect(errorLog?.traceId).toBe(exported[0]?.traceId);
    expect(errorLog?.spanId).toBe(exported[0]?.spanId);
    expect(JSON.stringify(errorLog)).not.toContain('eyJhbGciOiJIUzI1NiJ9.secret');
    expect(JSON.stringify(errorLog)).not.toContain('postgresql://user:pass@db:5432/app');

    // Public API error response via AiExceptionFilter must not expose traceId, spanId, stack, or secret payload
    const filter = new AiExceptionFilter();
    const setHeader = jest.fn();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/v1/ai/rag/ask',
          headers: { 'x-correlation-id': 'corr-err-1' },
        }),
        getResponse: () => ({ setHeader, status }),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(secretErr, host);

    expect(status).toHaveBeenCalledWith(500);
    const body = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.correlationId).toBe('corr-err-1');
    expect(body['traceId']).toBeUndefined();
    expect(body['spanId']).toBeUndefined();
    expect(body['parentSpanId']).toBeUndefined();
    expect(body['stack']).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('SYNTHETIC_SECRET_TOKEN_MARKER');
    expect(JSON.stringify(body)).not.toContain('SYNTHETIC_CLINICAL_DATA_MARKER');
    expect(JSON.stringify(body)).not.toContain('postgresql://');
  });

  it('never leaks trace headers in HTTP responses and ignores untrusted baggage headers', () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    const prevTracing = process.env.TRACING_ENABLED;
    process.env.TRACING_ENABLED = 'true';

    try {
      const correlationMw = new CorrelationContextMiddleware();
      const httpTracingMw = new AiHttpTracingMiddleware(tracing);

      const listeners: Record<string, () => void> = {};
      const resHeaders: Record<string, string> = {};
      const req = {
        method: 'POST',
        path: '/api/v1/ai/rag/ask',
        route: { path: '/api/v1/ai/rag/ask' },
        headers: {
          'x-correlation-id': 'corr-baggage-test',
          baggage: 'tenantId=victim-tenant,secret=SYNTHETIC_SECRET_TOKEN_MARKER',
        },
        ip: '127.0.0.1',
      } as unknown as Request;
      const res = {
        statusCode: 200,
        writableEnded: true,
        setHeader: jest.fn((k: string, v: string) => {
          resHeaders[k.toLowerCase()] = v;
        }),
        once: jest.fn((ev: string, cb: () => void) => {
          listeners[ev] = cb;
        }),
      } as unknown as Response;

      correlationMw.use(req, res, () => {
        httpTracingMw.use(req, res, () => {
          listeners['finish']?.();
        });
      });

      expect(resHeaders['x-correlation-id']).toBe('corr-baggage-test');
      expect(resHeaders['traceparent']).toBeUndefined();
      expect(resHeaders['x-trace-id']).toBeUndefined();
      expect(resHeaders['x-span-id']).toBeUndefined();
      expect(JSON.stringify(exported)).not.toContain('SYNTHETIC_SECRET_TOKEN_MARKER');
      expect(JSON.stringify(exported)).not.toContain('victim-tenant');
    } finally {
      if (prevTracing === undefined) {
        delete process.env.TRACING_ENABLED;
      } else {
        process.env.TRACING_ENABLED = prevTracing;
      }
    }
  });

  it('rejects prohibited and sensitive attributes on spans and sanitizes credential or path strings', () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    tracing.startSpan(
      {
        name: 'ai.request',
        attributes: {
          operation: 'rag.ask',
          prompt: 'SYNTHETIC_PRIVATE_PROMPT_MARKER',
          completion: 'SYNTHETIC_CLINICAL_DATA_MARKER',
          content: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER',
          authorization: 'Bearer SYNTHETIC_SECRET_TOKEN_MARKER',
          baggage: 'secret=123',
          tenantId: 'tenant-1',
          userId: 'user-1',
          documentId: 'doc-1',
          conversationId: 'conv-1',
          filename: 'patient-chart.pdf',
          component: 'Bearer SYNTHETIC_SECRET_TOKEN_MARKER',
          'ai.model': '/Users/clinic/private/patient-chart.pdf',
          'ai.provider': 'password=SYNTHETIC_SECRET_TOKEN_MARKER',
        },
      },
      () => undefined,
    );

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('SYNTHETIC_PRIVATE_PROMPT_MARKER');
    expect(serialized).not.toContain('SYNTHETIC_CLINICAL_DATA_MARKER');
    expect(serialized).not.toContain('SYNTHETIC_DOCUMENT_CONTENT_MARKER');
    expect(serialized).not.toContain('SYNTHETIC_SECRET_TOKEN_MARKER');
    expect(serialized).not.toContain('patient-chart.pdf');
    expect(serialized).not.toContain('tenant-1');
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('doc-1');
    expect(serialized).not.toContain('conv-1');
    expect(exported[0]?.attributes['component']).toBe('[REDACTED]');
    expect(exported[0]?.attributes['ai.model']).toBe('[REDACTED]');
    expect(exported[0]?.attributes['ai.provider']).toBe('[REDACTED]');
  });

  it('enforces authentication and authorization guards on AI telemetry controllers', () => {
    const healthGuards = Reflect.getMetadata(GUARDS_METADATA, AiHealthController) as unknown[];
    const ingestionGuards = Reflect.getMetadata(
      GUARDS_METADATA,
      AiIngestionController,
    ) as unknown[];

    expect(healthGuards).toEqual(expect.arrayContaining([AuthenticationGuard, AuthorizationGuard]));
    expect(ingestionGuards).toEqual(
      expect.arrayContaining([AuthenticationGuard, AuthorizationGuard]),
    );
  });

  it('propagates trace context coherently even when head sampling drops export (sampleRate = 0)', () => {
    const exported: AiSpanRecord[] = [];
    const unsampledTracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 0 },
    );

    let rootTraceId: string | undefined;
    let childTraceId: string | undefined;
    let loggerTraceId: string | undefined;

    unsampledTracing.startSpan({ name: 'ai.request' }, () => {
      rootTraceId = TraceContext.current()?.traceId;
      expect(TraceContext.current()?.sampled).toBe(false);
      unsampledTracing.startSpan({ name: 'ai.retrieval' }, () => {
        childTraceId = TraceContext.current()?.traceId;
        const log = createStructuredAiLogEvent({
          level: 'INFO',
          event: 'ai.retrieval.completed',
          component: 'SecureSemanticSearchService',
          operation: 'rag.retrieve',
          status: 'EMPTY',
        });
        loggerTraceId = log.traceId;
      });
    });

    expect(exported).toHaveLength(0);
    expect(rootTraceId).toMatch(/^[0-9a-f]{32}$/);
    expect(childTraceId).toBe(rootTraceId);
    expect(loggerTraceId).toBe(rootTraceId);
  });

  it('never throws from StructuredAiLoggerService when underlying logger port fails', () => {
    const logger = new StructuredAiLoggerService({
      log: () => {
        throw new Error('Exporter failure');
      },
      warn: () => {
        throw new Error('Exporter failure');
      },
      error: () => {
        throw new Error('Exporter failure');
      },
      debug: () => {
        throw new Error('Exporter failure');
      },
    });

    expect(() =>
      logger.info({
        event: 'ai.request.completed',
        component: 'RAGOrchestratorService',
        operation: 'rag.ask',
        status: 'SUCCESS',
      }),
    ).not.toThrow();
  });
});
