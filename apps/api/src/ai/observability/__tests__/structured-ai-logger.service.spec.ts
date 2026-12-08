import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { PlatformLoggerService } from '../../../platform/logging/platform-logger.service';
import {
  createStructuredAiLogEvent,
  StructuredAiLoggerService,
} from '../structured-ai-logger.service';

describe('StructuredAiLoggerService & createStructuredAiLogEvent (AI-11.1.02)', () => {
  it('creates a structured event with UTC timestamp, required fields, and omits undefined optional fields', () => {
    const fixedDate = new Date('2026-12-08T18:30:00.123Z');
    const event = createStructuredAiLogEvent(
      {
        level: 'INFO',
        event: 'ai.retrieval.completed',
        component: 'SecureSemanticSearchService',
        operation: 'rag.retrieve',
        timestamp: fixedDate,
        durationMs: 14.567,
        status: 'SUCCESS',
      },
      { defaultEnvironment: 'test' },
    );

    expect(event).toEqual({
      timestamp: '2026-12-08T18:30:00.123Z',
      level: 'INFO',
      event: 'ai.retrieval.completed',
      service: 'kinergy-api',
      component: 'SecureSemanticSearchService',
      environment: 'test',
      operation: 'rag.retrieve',
      status: 'SUCCESS',
      durationMs: 14.57,
    });
    expect('provider' in event).toBe(false);
    expect('model' in event).toBe(false);
    expect('errorCode' in event).toBe(false);
  });

  it('normalizes negative or non-finite durationMs safely', () => {
    const negEvent = createStructuredAiLogEvent({
      level: 'WARN',
      event: 'ai.generation.timeout',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      durationMs: -42,
    });
    expect(negEvent.durationMs).toBe(0);

    const nanEvent = createStructuredAiLogEvent({
      level: 'WARN',
      event: 'ai.generation.timeout',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      durationMs: Number.NaN,
    });
    expect('durationMs' in nanEvent).toBe(false);
  });

  it('propagates CorrelationContext for API and WORKER channels without mutating or leaking', () => {
    const workerEvent = CorrelationContext.run(
      {
        correlationId: 'corr-worker-1',
        requestId: 'req-worker-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'WORKER',
      },
      () =>
        createStructuredAiLogEvent({
          level: 'INFO',
          event: 'ai.ingestion.stage_completed',
          component: 'IngestionOrchestratorService',
          operation: 'ingest.parse',
          durationMs: 12,
        }),
    );

    expect(workerEvent.service).toBe('kinergy-worker');
    expect(workerEvent.correlationId).toBe('corr-worker-1');
    expect(workerEvent.requestId).toBe('req-worker-1');

    // Outside CorrelationContext, correlationId/requestId remain omitted
    const outsideEvent = createStructuredAiLogEvent({
      level: 'INFO',
      event: 'ai.health.checked',
      component: 'AiHealthService',
      operation: 'health.check',
    });
    expect('correlationId' in outsideEvent).toBe(false);
  });

  it('scrubs tokens, Bearer secrets, API keys, and internal URLs from safe message field', () => {
    const event = createStructuredAiLogEvent({
      level: 'ERROR',
      event: 'ai.provider.unavailable',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      message:
        'Failed calling http://127.0.0.1:11434/api/chat?token=secret123 with Bearer abc.def.ghi and sk-synthkey123456',
    });

    expect(event.message).not.toContain('secret123');
    expect(event.message).not.toContain('abc.def.ghi');
    expect(event.message).not.toContain('sk-synthkey123456');
    expect(event.message).not.toContain('127.0.0.1:11434');
    expect(event.message).toContain('token=[REDACTED]');
    expect(event.message).toContain('Bearer [REDACTED]');
    expect(event.message).toContain('[REDACTED_API_KEY]');
    expect(event.message).toContain('[REDACTED_INTERNAL_URL]');
  });

  it('dispatches JSON payloads to ILoggerPort without blocking or throwing on logger failure', () => {
    const failingLogger: ILoggerPort = {
      log: () => {
        throw new Error('stdout broken');
      },
      error: () => {
        throw new Error('stderr broken');
      },
      warn: () => {
        throw new Error('warn broken');
      },
      debug: () => {
        throw new Error('debug broken');
      },
    };

    const service = new StructuredAiLoggerService(failingLogger);
    const result = service.error({
      event: 'ai.generation.failed',
      component: 'GroundedGenerationService',
      operation: 'rag.generate',
      errorCategory: 'PROVIDER_ERROR',
      errorCode: 'OLLAMA_UNREACHABLE',
    });

    expect(result).toBeNull();
  });

  it('is compatible with PlatformLoggerService (ILoggerPort) and emits valid JSON', () => {
    const platformLogger = new PlatformLoggerService();
    const logSpy = jest.spyOn(platformLogger, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(platformLogger, 'warn').mockImplementation(() => undefined);

    const service = new StructuredAiLoggerService(platformLogger);
    const emitted = service.info({
      event: 'ai.upload.accepted',
      component: 'SecureDocumentUploadService',
      operation: 'upload.accept',
      status: 'SUCCESS',
      durationMs: 8.2,
    });
    service.warn({
      event: 'ai.upload.rejected',
      component: 'DocumentContentValidatorService',
      operation: 'upload.validate',
      status: 'REJECTED',
      errorCode: 'INVALID_MIME',
    });

    expect(emitted).not.toBeNull();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const parsed = JSON.parse(logSpy.mock.calls[0]![0]) as Record<string, unknown>;
    expect(parsed.event).toBe('ai.upload.accepted');
    expect(parsed.component).toBe('SecureDocumentUploadService');
    expect(logSpy.mock.calls[0]![1]).toBe('SecureDocumentUploadService');
  });

  it('falls back cleanly to NestJS Logger when LOGGER_PORT is omitted', () => {
    const service = new StructuredAiLoggerService();
    const emitted = service.debug({
      event: 'ai.retrieval.empty',
      component: 'RAGOrchestratorService',
      operation: 'rag.retrieve',
      status: 'EMPTY',
      durationMs: 3.1,
    });

    expect(emitted).not.toBeNull();
    expect(emitted?.event).toBe('ai.retrieval.empty');
    expect(emitted?.status).toBe('EMPTY');
  });
});
