import {
  ExecuteConversationTurnUseCase,
  GenerationCancelledException,
  GenerationFailedException,
  IAiConversationTurnRepositoryPort,
  IEmbeddingProviderPort,
  ILLMProviderPort,
  ModelNotFoundException,
  ProviderTimeoutException,
  TurnStatus,
} from '@kinergy-platform/core';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import {
  AiMetricsService,
  AiSpanRecord,
  AiTracingService,
  StructuredAiLoggerService,
} from '../index';

function makeStreamBody(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(ctrl) {
      for (const l of lines) ctrl.enqueue(enc.encode(l));
      ctrl.close();
    },
  });
}

describe('AI-11.3.06 — LLM Provider Execution and Streaming Tracing', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('traces non-streaming generation, retries in GroundedGenerationService, and protects prompt/completion content', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const adapter = new OllamaLLMAdapter(
      { ollamaBaseUrl: 'http://127.0.0.1:11434', llmModel: 'qwen3:4b', timeoutMs: 5000 },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    let call = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      call += 1;
      const bodyText =
        call === 1
          ? 'NOT_VALID_JSON'
          : '{"answer":"SYNTHETIC_SECRET_ANSWER","grounded":false,"citedChunkIds":[],"abstentionReason":"INSUFFICIENT_EVIDENCE"}';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: bodyText,
          done: true,
          prompt_eval_count: 40,
          eval_count: 15,
        }),
      } as unknown as Response;
    });

    const grounded = new GroundedGenerationService(
      adapter,
      {
        ...DEFAULT_AI_CONFIG,
        llmProvider: 'ollama',
        chatModel: 'qwen3:4b',
        generationMaxRetries: 1,
        generationRetryBaseDelayMs: 1,
      },
      new StructuredAiLoggerService(),
      tracing,
    );

    const res = await grounded.generateGroundedAnswer({
      query: 'SYNTHETIC_SECRET_PROMPT',
      constructedContext: {
        formattedContext: '<retrieved_evidence>SYNTHETIC_EVIDENCE</retrieved_evidence>',
        includedChunks: [],
        excludedChunks: [],
        totalContextTokens: 100,
        evidenceTokens: 0,
        historyTokens: 0,
        systemPromptTokens: 100,
        budgetRemaining: 3000,
        omittedChunkCount: 0,
      } as never,
      language: 'en',
    });

    expect(res.answer).toBe('SYNTHETIC_SECRET_ANSWER');
    const genSpans = exported.filter((s) => s.name === 'ai.generation');
    expect(genSpans).toHaveLength(2);
    expect(genSpans[0]?.events.map((e) => e.name)).toEqual([
      'ai.generation.started',
      'ai.generation.completed',
    ]);
    const parent = exported.find((s) => s.name === 'ai.grounded_generation')!;
    expect(parent.attributes['ai.retry.attempt']).toBe(2);
    expect(genSpans[0]?.parentSpanId).toBe(parent.spanId);

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('SYNTHETIC_SECRET_PROMPT');
    expect(serialized).not.toContain('SYNTHETIC_SECRET_ANSWER');
    expect(serialized).not.toContain('SYNTHETIC_EVIDENCE');
  });

  it('traces streaming lifecycle with first-token event, empty stream, client disconnect, and no per-token spans', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const adapter = new OllamaLLMAdapter(
      { ollamaBaseUrl: 'http://127.0.0.1:11434', llmModel: 'qwen3:4b', timeoutMs: 5000 },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    // 1. Normal multi-token stream -> single span with first_token event
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([
        JSON.stringify({ response: '', done: false }) + '\n',
        JSON.stringify({ response: 'Hello', done: false }) + '\n',
        JSON.stringify({ response: ' world', done: false }) + '\n',
        JSON.stringify({ response: '', done: true, prompt_eval_count: 10, eval_count: 2 }) + '\n',
      ]),
    } as unknown as Response);

    const out: string[] = [];
    for await (const tok of adapter.generateStream('Hi')) out.push(tok);
    expect(out).toEqual(['Hello', ' world']);
    expect(exported).toHaveLength(1);
    expect(exported[0]?.name).toBe('ai.generation.stream');
    expect(exported[0]?.events.map((e) => e.name)).toEqual([
      'ai.generation.started',
      'ai.generation.first_token',
      'ai.generation.completed',
    ]);
    expect(exported[0]?.attributes['ai.generation.streaming_outcome']).toBe('COMPLETED');

    exported.length = 0;
    // 2. Empty stream -> no first_token event
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([JSON.stringify({ response: '', done: true }) + '\n']),
    } as unknown as Response);
    for await (const tok of adapter.generateStream('Empty')) expect(tok).toBeUndefined();
    expect(exported[0]?.events.map((e) => e.name)).toEqual([
      'ai.generation.started',
      'ai.generation.completed',
    ]);

    exported.length = 0;
    // 3. Client disconnect -> CLIENT_CANCELLED, status OK
    const ac = new AbortController();
    ac.abort('client_disconnect');
    global.fetch = jest.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    await expect(async () => {
      for await (const tok of adapter.generateStream('Abort', { signal: ac.signal })) {
        expect(tok).toBeUndefined();
      }
    }).rejects.toThrow(GenerationCancelledException);
    expect(exported[0]?.outcome).toBe('CANCELLED');
    expect(exported[0]?.status).toBe('OK');
    expect(exported[0]?.attributes['ai.generation.streaming_outcome']).toBe('CLIENT_CANCELLED');
  });

  it('distinguishes timeout, 404 model unavailable, HTTP 500 inference failure, and provider availability checks', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const adapter = new OllamaLLMAdapter(
      { ollamaBaseUrl: 'http://127.0.0.1:11434', llmModel: 'qwen3:4b', timeoutMs: 20 },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    global.fetch = jest.fn().mockRejectedValue(abortErr);
    await expect(adapter.generateText('t')).rejects.toThrow(ProviderTimeoutException);

    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 } as unknown as Response);
    await expect(adapter.generateText('m')).rejects.toThrow(ModelNotFoundException);

    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 } as unknown as Response);
    await expect(adapter.generateText('i')).rejects.toThrow(GenerationFailedException);

    expect(exported.map((s) => s.errorCategory)).toEqual([
      'PROVIDER_TIMEOUT',
      'MODEL_UNAVAILABLE',
      'GENERATION_FAILED',
    ]);

    exported.length = 0;
    const health = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        healthCheckEnabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
      },
      {} as ILLMProviderPort,
      {} as IEmbeddingProviderPort,
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await health.getHealthReport();
    expect(exported[0]?.name).toBe('ai.provider.availability_check');
    expect(exported[0]?.outcome).toBe('FAILED');
  });

  it('records worker span failure when persistence fails after generation', async () => {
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
      findById: jest
        .fn()
        .mockResolvedValue({ id: { value: 'turn-1' }, status: TurnStatus.PENDING }),
    } as unknown as IAiConversationTurnRepositoryPort;
    const executeTurnUseCase = {
      execute: jest.fn().mockRejectedValue(new Error('PostgreSQL persistence failure')),
    } as unknown as ExecuteConversationTurnUseCase;

    const dispatcher = new AiTurnDispatcherService(
      turnRepo,
      executeTurnUseCase,
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    await dispatcher.dispatchTurn({
      tenantId: 't-1',
      userId: 'u-1',
      conversationId: 'c-1',
      turnId: 'turn-1',
      attemptId: 'att-1',
      attemptNumber: 1,
      actorContext: { roles: ['ROLE_TRAINER'], permissions: [] },
    });

    await new Promise((r) => setTimeout(r, 30));

    const workerSpan = exported.find((s) => s.name === 'ai.turn.worker');
    expect(workerSpan?.status).toBe('ERROR');
    expect(workerSpan?.outcome).toBe('FAILED');
  });
});
