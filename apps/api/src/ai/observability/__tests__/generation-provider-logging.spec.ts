import {
  AiConfigurationInvalidException,
  ChunkId,
  GenerationCancelledException,
  GenerationFailedException,
  IEmbeddingProviderPort,
  ILLMProviderPort,
  ModelNotFoundException,
  ProviderTimeoutException,
  RAGConstructedContext,
  RAGEvidenceChunk,
  RetrievalProvenance,
  RetrievedChunk,
  SimilarityScore,
} from '@kinergy-platform/core';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

interface CapturedLogEntry {
  level: 'log' | 'warn' | 'error' | 'debug';
  message: string;
  event: AiStructuredLogEvent;
}

function createCapturingLogger(): {
  structuredLogger: StructuredAiLoggerService;
  entries: CapturedLogEntry[];
} {
  const entries: CapturedLogEntry[] = [];
  const capture = (level: CapturedLogEntry['level']) => (message: string) => {
    entries.push({
      level,
      message,
      event: JSON.parse(message) as AiStructuredLogEvent,
    });
  };

  const port: ILoggerPort = {
    log: jest.fn(capture('log')),
    warn: jest.fn(capture('warn')),
    error: jest.fn(capture('error')),
    debug: jest.fn(capture('debug')),
  };

  return {
    structuredLogger: new StructuredAiLoggerService(port),
    entries,
  };
}

function createNdjsonStream(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < lines.length) {
        controller.enqueue(encoder.encode(lines[index]!));
        index++;
      } else {
        controller.close();
      }
    },
  });
}

describe('Generation and Provider Availability Structured Logging (AI-11.1.07)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('OllamaLLMAdapter generation and streaming lifecycle', () => {
    it('logs generation success with provider token count, correlationId, and excludes prompt/response content', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          response: 'Respuesta clinica confidencial generada xyz-secret',
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 110,
          eval_count: 42,
        }),
      } as unknown as Response);

      const adapter = new OllamaLLMAdapter(
        {
          ollamaBaseUrl: 'http://localhost:11434',
          llmModel: 'qwen3:4b',
        },
        structuredLogger,
      );

      await CorrelationContext.run(
        {
          correlationId: 'corr-gen-ok-1',
          requestId: 'req-gen-ok-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () => adapter.generateText('Prompt secreto del paciente Juan Perez'),
      );

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.generation.completed',
      ]);

      const completed = entries[1]!.event;
      expect(completed.correlationId).toBe('corr-gen-ok-1');
      expect(completed.provider).toBe('ollama');
      expect(completed.model).toBe('qwen3:4b');
      expect(completed.operation).toBe('llm.generate');
      expect(completed.status).toBe('SUCCESS');
      expect(completed.outputTokenCount).toBe(42);
      expect(completed.durationMs).toBeGreaterThanOrEqual(0);

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Juan Perez');
      expect(serialized).not.toContain('xyz-secret');
    });

    it('distinguishes HTTP 404 model unavailable from 500 inference failure and 401 auth failure', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
        .mockResolvedValueOnce({ ok: false, status: 500 } as Response)
        .mockResolvedValueOnce({ ok: false, status: 401 } as Response);

      const adapter = new OllamaLLMAdapter(
        {
          ollamaBaseUrl: 'http://localhost:11434',
          llmModel: 'qwen3:4b',
          failureThreshold: 10,
        },
        structuredLogger,
      );

      await expect(adapter.generateText('p1')).rejects.toThrow(ModelNotFoundException);
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.provider.model_unavailable',
        'ai.generation.failed',
      ]);
      expect(entries[1]!.event.errorCategory).toBe('MODEL_UNAVAILABLE');
      expect(entries[1]!.event.errorCode).toBe('MODEL_NOT_FOUND');

      entries.length = 0;
      await expect(adapter.generateText('p2')).rejects.toThrow(GenerationFailedException);
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.provider.request_failed',
        'ai.generation.failed',
      ]);
      expect(entries[1]!.event.errorCategory).toBe('GENERATION_FAILED');

      entries.length = 0;
      await expect(adapter.generateText('p3')).rejects.toThrow(GenerationFailedException);
      expect(entries[1]!.event.errorCategory).toBe('AUTHENTICATION');
      expect(entries[1]!.event.errorCode).toBe('PROVIDER_AUTH_FAILED');
    });

    it('distinguishes provider unavailable, timeout, and caller cancellation', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';

      global.fetch = jest
        .fn()
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:11434'))
        .mockRejectedValueOnce(abortErr)
        .mockRejectedValueOnce(abortErr);

      const adapter = new OllamaLLMAdapter(
        {
          ollamaBaseUrl: 'http://localhost:11434',
          llmModel: 'qwen3:4b',
          failureThreshold: 10,
        },
        structuredLogger,
      );

      // 1) Provider endpoint unreachable
      await expect(adapter.generateText('p1')).rejects.toThrow();
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.provider.unavailable',
        'ai.generation.failed',
      ]);

      // 2) Provider timeout (AbortError without caller signal abort)
      entries.length = 0;
      await expect(adapter.generateText('p2')).rejects.toThrow(ProviderTimeoutException);
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.provider.request_failed',
        'ai.generation.failed',
      ]);
      expect(entries[2]!.event.status).toBe('TIMEOUT');
      expect(entries[2]!.event.errorCategory).toBe('PROVIDER_TIMEOUT');

      // 3) Caller cancellation
      entries.length = 0;
      const callerController = new AbortController();
      callerController.abort();
      await expect(adapter.generateText('p3', { signal: callerController.signal })).rejects.toThrow(
        GenerationCancelledException,
      );
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.generation.cancelled',
      ]);
      expect(entries[1]!.event.status).toBe('CANCELLED');
    });

    it('logs streaming completion with TTFT and token count, and logs interruption when caller breaks early', async () => {
      const { structuredLogger, entries } = createCapturingLogger();

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          body: createNdjsonStream([
            '{"response":"Hola ","done":false}\n',
            '{"response":"mundo","done":true,"eval_count":9}\n',
          ]),
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          body: createNdjsonStream([
            '{"response":"Primero ","done":false}\n',
            '{"response":"segundo","done":true,"eval_count":5}\n',
          ]),
        } as unknown as Response);

      const adapter = new OllamaLLMAdapter(
        {
          ollamaBaseUrl: 'http://localhost:11434',
          llmModel: 'qwen3:4b',
        },
        structuredLogger,
      );

      const fullTokens: string[] = [];
      for await (const tok of adapter.generateStream('Prompt stream')) {
        fullTokens.push(tok);
      }
      expect(fullTokens.join('')).toBe('Hola mundo');
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.generation.completed',
      ]);
      expect(entries[1]!.event.streamingOutcome).toBe('COMPLETED');
      expect(entries[1]!.event.ttftMs).toBeGreaterThanOrEqual(0);
      expect(entries[1]!.event.outputTokenCount).toBe(9);

      // Early break interruption
      entries.length = 0;
      for await (const tok of adapter.generateStream('Prompt interrupt')) {
        expect(tok).toBe('Primero ');
        break;
      }
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.generation.cancelled',
      ]);
      expect(entries[1]!.event.streamingOutcome).toBe('INTERRUPTED');
      expect(entries[1]!.event.ttftMs).toBeGreaterThanOrEqual(0);
    });

    it('logs invalid configuration without leaking URLs or embedded credentials', () => {
      const { structuredLogger, entries } = createCapturingLogger();

      expect(
        () =>
          new OllamaLLMAdapter(
            {
              ollamaBaseUrl: 'http://admin:super-secret-pass@ollama.internal:11434',
              llmModel: 'qwen3:4b',
            },
            structuredLogger,
          ),
      ).toThrow(AiConfigurationInvalidException);

      expect(entries).toHaveLength(1);
      expect(entries[0]!.event.event).toBe('ai.provider.request_failed');
      expect(entries[0]!.event.errorCategory).toBe('VALIDATION');
      expect(entries[0]!.event.errorCode).toBe('AI_CONFIGURATION_INVALID');
      expect(entries[0]!.message).not.toContain('super-secret-pass');
      expect(entries[0]!.message).not.toContain('ollama.internal');
    });
  });

  describe('AiHealthService availability checks and GroundedGenerationService', () => {
    it('distinguishes unreachable runtime from missing required model in AiHealthService', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockLlm: jest.Mocked<ILLMProviderPort> = {
        generateText: jest.fn(),
        generateStream: jest.fn(),
        getModelIdentifier: jest.fn().mockReturnValue('qwen3:4b'),
        checkHealth: jest.fn(),
      };
      const mockEmbed: jest.Mocked<IEmbeddingProviderPort> = {
        generateEmbedding: jest.fn(),
        generateBatchEmbeddings: jest.fn(),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3'),
        getDimensions: jest.fn().mockReturnValue(1024),
      };

      const healthService = new AiHealthService(
        {
          ...DEFAULT_AI_CONFIG,
          enabled: true,
          healthCheckEnabled: true,
          llmProvider: 'ollama',
          chatModel: 'qwen3:4b',
          embeddingModel: 'bge-m3',
        },
        mockLlm,
        mockEmbed,
        structuredLogger,
      );

      // 1) Runtime unreachable
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const offline = await healthService.getHealthReport();
      expect(offline.overallStatus).toBe('OFFLINE');
      expect(entries.map((e) => e.event.event)).toEqual(
        expect.arrayContaining([
          'ai.provider.unavailable',
          'ai.provider.availability_check.completed',
        ]),
      );

      // 2) Runtime reachable, chat model missing
      entries.length = 0;
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            models: [{ name: 'bge-m3:latest', model: 'bge-m3:latest', size: 1, digest: 'd' }],
          }),
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ models: [] }),
        } as unknown as Response);

      const degraded = await healthService.getHealthReport();
      expect(degraded.overallStatus).toBe('DEGRADED');
      expect(entries.map((e) => e.event.event)).toEqual(
        expect.arrayContaining([
          'ai.provider.model_unavailable',
          'ai.provider.availability_check.completed',
        ]),
      );
      const modelUnavailable = entries.find(
        (e) => e.event.event === 'ai.provider.model_unavailable',
      );
      const checkCompleted = entries.find(
        (e) => e.event.event === 'ai.provider.availability_check.completed',
      );
      expect(modelUnavailable?.event.model).toBe('qwen3:4b');
      expect(checkCompleted?.event.degraded).toBe(true);
    });

    it('logs GroundedGenerationService completion with CorrelationContext and zero prompt/answer leakage', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockLlm: jest.Mocked<ILLMProviderPort> = {
        generateText: jest.fn().mockResolvedValue({
          text: '{"answer":"Respuesta grounded confidencial","grounded":true,"citedChunkIds":["chk-1"]}',
          promptTokens: 80,
          completionTokens: 24,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        }),
        generateStream: jest.fn(),
        getModelIdentifier: jest.fn().mockReturnValue('qwen3:4b'),
        checkHealth: jest.fn(),
      };

      const groundedService = new GroundedGenerationService(
        mockLlm,
        { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama' },
        structuredLogger,
      );

      const chunk = RetrievedChunk.create({
        id: 'uuid-1',
        chunkId: ChunkId.fromString('chk-1'),
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        indexGenerationId: 'gen-1',
        content: 'Evidencia clinica confidencial',
        tokenCount: 15,
        similarity: SimilarityScore.create(0.95),
        distance: 0.05,
        provenance: RetrievalProvenance.create({
          documentTitle: 'Protocolo',
          documentVersionNumber: 1,
          originalFileName: 'p.pdf',
          mimeType: 'application/pdf',
          chunkSequence: 1,
          pageNumber: 1,
          language: 'es',
        }),
      });

      const context = RAGConstructedContext.create({
        formattedContext: '<retrieved_evidence>Evidencia clinica confidencial</retrieved_evidence>',
        includedChunks: [RAGEvidenceChunk.fromRetrievedChunk(chunk, 1)],
        excludedChunks: [],
        totalContextTokens: 100,
        evidenceTokens: 20,
        historyTokens: 0,
        systemPromptTokens: 80,
        budgetRemaining: 3000,
        omittedChunkCount: 0,
      });

      await CorrelationContext.run(
        {
          correlationId: 'corr-grounded-1',
          requestId: 'req-grounded-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () =>
          groundedService.generateGroundedAnswer({
            query: 'Pregunta secreta del paciente',
            constructedContext: context,
            language: 'es',
          }),
      );

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.generation.started',
        'ai.generation.completed',
      ]);
      expect(entries[1]!.event.correlationId).toBe('corr-grounded-1');
      expect(entries[1]!.event.outputTokenCount).toBe(24);
      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Pregunta secreta');
      expect(serialized).not.toContain('Respuesta grounded confidencial');
    });
  });
});
