import { GenerationCancelledException, ProviderTimeoutException } from '@kinergy-platform/core';
import {
  AiSpanRecord,
  AiTraceExporterPort,
  AiTracingService,
  StructuredAiLoggerService,
  TraceContext,
  formatTraceparent,
  parseTraceparent,
} from '../index';

describe('AI-11.3.03 — Shared Distributed Tracing Foundation', () => {
  it('initializes idempotently, exposes bounded resource attributes, and disables safely by default', async () => {
    const exported: AiSpanRecord[] = [];
    const exporter: AiTraceExporterPort = {
      exportSpan: (span) => {
        exported.push(span);
      },
    };

    const disabledService = new AiTracingService(exporter, {
      enabled: false,
      serviceName: 'kinergy-api',
      serviceVersion: '1.2.3',
      environment: 'test',
    });
    expect(disabledService.isInitialized()).toBe(true);
    expect(disabledService.isEnabled()).toBe(false);
    expect(disabledService.getResourceAttributes()).toEqual({
      'service.name': 'kinergy-api',
      'service.version': '1.2.3',
      environment: 'test',
    });

    // Repeated initialization without error
    disabledService.initialize();
    disabledService.initialize({ enabled: false });

    const res = await disabledService.startSpan({ name: 'rag.noop' }, async (span) => {
      expect(span.isRecording).toBe(false);
      expect(TraceContext.current()).toBeNull();
      return 'ok';
    });
    expect(res).toBe('ok');
    expect(exported).toHaveLength(0);
  });

  it('parses valid W3C traceparent, rejects invalid/untrusted headers, and drops baggage', () => {
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toEqual({
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
      sampled: true,
    });
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('invalid-header')).toBeNull();

    // Untrusted public edge ignores external traceparent by default
    const untrustedSvc = new AiTracingService(undefined, { enabled: true, sampleRate: 1 });
    const ctxUntrusted = untrustedSvc.createContextFromHeaders({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      baggage: 'secret=patient-123',
    });
    expect(ctxUntrusted.traceId).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736');

    // Trusted internal proxy continues traceparent when valid and drops baggage
    const trustedSvc = new AiTracingService(undefined, {
      enabled: true,
      sampleRate: 1,
      trustIncomingTraceparent: true,
    });
    const ctxTrusted = trustedSvc.createContextFromHeaders({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      tracestate: 'congo=t61rcWkgMzE',
      baggage: 'secret=patient-123',
    });
    expect(ctxTrusted.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(ctxTrusted.spanId).toBe('00f067aa0ba902b7');
    expect(formatTraceparent(ctxTrusted)).toBe(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    );
  });

  it('propagates parent-child spans across async boundaries and attaches traceId/spanId to structured logs', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const capturedLogs: string[] = [];
    const logger = new StructuredAiLoggerService({
      log: (msg: unknown) => capturedLogs.push(String(msg)),
      error: (msg: unknown) => capturedLogs.push(String(msg)),
      warn: (msg: unknown) => capturedLogs.push(String(msg)),
      debug: (msg: unknown) => capturedLogs.push(String(msg)),
    });

    await tracing.startSpan({ name: 'ai.request', kind: 'SERVER' }, async (parent) => {
      await tracing.startSpan({ name: 'ai.retrieval' }, async (child) => {
        child.setOutcome('EMPTY');
        logger.info({
          event: 'ai.retrieval.empty',
          component: 'TestComponent',
          operation: 'retrieval.search',
          status: 'EMPTY',
        });
        expect(child.traceId).toBe(parent.traceId);
      });
    });

    expect(exported).toHaveLength(2);
    const childSpan = exported.find((s) => s.name === 'ai.retrieval');
    const parentSpan = exported.find((s) => s.name === 'ai.request');
    expect(childSpan?.parentSpanId).toBe(parentSpan?.spanId);
    expect(childSpan?.status).toBe('OK');
    expect(childSpan?.outcome).toBe('EMPTY');

    const logObj = JSON.parse(capturedLogs[0]!) as { traceId?: string; spanId?: string };
    expect(logObj.traceId).toBe(childSpan?.traceId);
    expect(logObj.spanId).toBe(childSpan?.spanId);
  });

  it('respects sampling=0, strips prohibited attributes, redacts secrets, and handles errors and cancellations', async () => {
    const exported: AiSpanRecord[] = [];
    const exporter: AiTraceExporterPort = {
      exportSpan: (s) => {
        exported.push(s);
      },
    };

    const unsampled = new AiTracingService(exporter, { enabled: true, sampleRate: 0 });
    unsampled.startSpan({ name: 'unsampled.op' }, (span) => {
      expect(span.isRecording).toBe(false);
    });
    expect(exported).toHaveLength(0);

    const sampled = new AiTracingService(exporter, { enabled: true, sampleRate: 1 });

    // Timeout error with prohibited/secret attributes scrubbed
    await expect(
      sampled.startSpan(
        {
          name: 'ai.generation',
          attributes: {
            'ai.provider': 'ollama',
            'ai.model': 'Bearer super-secret-token',
            prompt: 'SYNTHETIC_PATIENT_PROMPT',
            tenantId: 'tenant-secret-1',
            sql: 'SELECT * FROM users',
          },
        },
        async () => {
          throw new ProviderTimeoutException('Timed out calling http://127.0.0.1:11434');
        },
      ),
    ).rejects.toThrow(ProviderTimeoutException);

    // Cancellation
    await expect(
      sampled.startSpan({ name: 'ai.generation.cancel' }, async () => {
        throw new GenerationCancelledException();
      }),
    ).rejects.toThrow(GenerationCancelledException);

    expect(exported).toHaveLength(2);
    const errSpan = exported[0]!;
    expect(errSpan.status).toBe('ERROR');
    expect(errSpan.outcome).toBe('TIMEOUT');
    expect(errSpan.errorCategory).toBe('PROVIDER_TIMEOUT');
    expect(errSpan.attributes).toEqual({
      'ai.provider': 'ollama',
      'ai.model': '[REDACTED]',
      'error.category': 'PROVIDER_TIMEOUT',
      'error.code': 'PROVIDER_TIMEOUT',
    });
    expect(errSpan.safeErrorMessage).not.toContain('127.0.0.1:11434');

    const cancelSpan = exported[1]!;
    expect(cancelSpan.status).toBe('OK');
    expect(cancelSpan.outcome).toBe('CANCELLED');
  });

  it('isolates exporter failures and supports graceful shutdown', async () => {
    const shutdownMock = jest.fn().mockResolvedValue(undefined);
    const failingExporter: AiTraceExporterPort = {
      exportSpan: jest.fn(() => {
        throw new Error('OTLP collector unreachable');
      }),
      shutdown: shutdownMock,
    };

    const tracing = new AiTracingService(failingExporter, { enabled: true, sampleRate: 1 });
    const value = tracing.startSpan({ name: 'resilient.op' }, () => 'completed-ok');
    expect(value).toBe('completed-ok');
    expect(tracing.getInternalErrorCount()).toBe(1);

    await tracing.shutdown();
    expect(shutdownMock).toHaveBeenCalledTimes(1);
    expect(tracing.isEnabled()).toBe(false);
  });
});
