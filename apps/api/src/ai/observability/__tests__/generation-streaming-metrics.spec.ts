import {
  GenerationCancelledException,
  GenerationFailedException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '@kinergy-platform/core';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

function makeStreamBody(
  chunks: Array<string | (() => Promise<string | null>)>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const item = chunks[idx++];
      if (typeof item === 'function') {
        const result = await item();
        if (result === null) {
          controller.error(new Error('Simulated stream transport failure'));
          return;
        }
        controller.enqueue(encoder.encode(result));
      } else {
        controller.enqueue(encoder.encode(item));
      }
    },
  });
}

describe('AI-11.2.06 — LLM Generation and Streaming Performance Instrumentation', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function createAdapter(timeoutMs = 5000): {
    adapter: OllamaLLMAdapter;
    metrics: AiMetricsService;
  } {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const adapter = new OllamaLLMAdapter(
      {
        ollamaBaseUrl: 'http://localhost:11434',
        llmModel: 'qwen3:4b',
        timeoutMs,
      },
      logger,
      metrics,
    );
    return { adapter, metrics };
  }

  it('records non-streaming generation duration and provider token usage exactly once without TTFT or content leakage', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: 'SYNTHETIC_GENERATED_ANSWER_SECRET',
        done: true,
        prompt_eval_count: 140,
        eval_count: 35,
      }),
    } as Response);

    const res = await adapter.generateText('SYNTHETIC_PROMPT_SECRET');
    expect(res.text).toBe('SYNTHETIC_GENERATED_ANSWER_SECRET');

    const genDur = metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS);
    expect(genDur?.histogramSeries).toHaveLength(1);
    expect(genDur?.histogramSeries[0]?.count).toBe(1);
    expect(genDur?.histogramSeries[0]?.labels).toEqual({
      operation: 'llm.generate',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
    });

    const promptTok = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROMPT_TOKENS);
    expect(promptTok?.scalarSeries).toEqual([
      {
        labels: {
          provider: 'ollama',
          model: 'qwen3:4b',
          operation: 'llm.generate',
          outcome: 'SUCCESS',
        },
        value: 140,
      },
    ]);

    const compTok = metrics.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS);
    expect(compTok?.scalarSeries).toEqual([
      {
        labels: {
          provider: 'ollama',
          model: 'qwen3:4b',
          operation: 'llm.generate',
          outcome: 'SUCCESS',
        },
        value: 35,
      },
    ]);

    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS)?.histogramSeries,
    ).toEqual([]);
    const prom = metrics.renderPrometheusMetrics();
    expect(prom).not.toContain('SYNTHETIC_PROMPT_SECRET');
    expect(prom).not.toContain('SYNTHETIC_GENERATED_ANSWER_SECRET');
  });

  it('omits token counters when provider does not report usage rather than fabricating zero', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: 'Respuesta sin conteo',
        done: true,
      }),
    } as Response);

    await adapter.generateText('Hola');

    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.PROMPT_TOKENS)?.scalarSeries).toEqual([]);
    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS)?.scalarSeries).toEqual([]);
  });

  it('records streaming duration, delayed TTFT after empty metadata chunks, and stream token usage once', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([
        JSON.stringify({ response: '', thinking: 'internal', done: false }) + '\n',
        async () => {
          await new Promise((r) => setTimeout(r, 25));
          return JSON.stringify({ response: 'Hola', done: false }) + '\n';
        },
        JSON.stringify({ response: ' mundo', done: false }) + '\n',
        JSON.stringify({
          response: '',
          done: true,
          prompt_eval_count: 90,
          eval_count: 12,
        }) + '\n',
      ]),
    } as Response);

    const tokens: string[] = [];
    for await (const tok of adapter.generateStream('Saludo')) {
      tokens.push(tok);
    }

    expect(tokens).toEqual(['Hola', ' mundo']);

    const ttft = metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS);
    expect(ttft?.histogramSeries).toHaveLength(1);
    expect(ttft?.histogramSeries[0]?.count).toBe(1);
    expect(ttft?.histogramSeries[0]?.sum).toBeGreaterThanOrEqual(15);

    const streamDur = metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS);
    expect(streamDur?.histogramSeries).toHaveLength(1);
    expect(streamDur?.histogramSeries[0]?.labels).toEqual({
      provider: 'ollama',
      model: 'qwen3:4b',
      outcome: 'COMPLETED',
    });
    expect(streamDur?.histogramSeries[0]?.sum).toBeGreaterThanOrEqual(
      ttft?.histogramSeries[0]?.sum ?? 0,
    );

    const genDur = metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS);
    expect(genDur?.histogramSeries[0]?.count).toBe(1);
    expect(genDur?.histogramSeries[0]?.labels.status).toBe('SUCCESS');

    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.PROMPT_TOKENS)?.scalarSeries[0]?.value).toBe(
      90,
    );
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS)?.scalarSeries[0]?.value,
    ).toBe(12);
  });

  it('does not record TTFT on an empty stream', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([JSON.stringify({ response: '', done: true }) + '\n']),
    } as Response);

    const tokens: string[] = [];
    for await (const tok of adapter.generateStream('Vacío')) {
      tokens.push(tok);
    }

    expect(tokens).toEqual([]);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS)?.histogramSeries,
    ).toEqual([]);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS)?.histogramSeries[0]?.labels
        .outcome,
    ).toBe('COMPLETED');
  });

  it('handles stream failure before first token without recording TTFT', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([async () => null]),
    } as Response);

    await expect(async () => {
      for await (const tok of adapter.generateStream('Fallo temprano')) {
        expect(tok).toBeUndefined();
      }
    }).rejects.toThrow(GenerationFailedException);

    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS)?.histogramSeries,
    ).toEqual([]);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS)?.histogramSeries[0]?.labels
        .outcome,
    ).toBe('PROVIDER_FAILED');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_FAILURES)?.scalarSeries[0]?.labels
        .error_category,
    ).toBe('GENERATION_FAILED');
  });

  it('records TTFT once and records failure metrics when stream fails after first token', async () => {
    const { adapter, metrics } = createAdapter();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([
        JSON.stringify({ response: 'Primer', done: false }) + '\n',
        async () => null,
      ]),
    } as Response);

    const received: string[] = [];
    await expect(async () => {
      for await (const tok of adapter.generateStream('Fallo tardío')) {
        received.push(tok);
      }
    }).rejects.toThrow(GenerationFailedException);

    expect(received).toEqual(['Primer']);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS)?.histogramSeries[0]?.count,
    ).toBe(1);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS)?.histogramSeries[0]?.labels
        .outcome,
    ).toBe('PROVIDER_FAILED');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS)?.histogramSeries[0]?.count,
    ).toBe(1);
  });

  it('distinguishes client cancellation and records partial usage at most once for interrupted streams', async () => {
    const { adapter, metrics } = createAdapter();
    const ac = new AbortController();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: makeStreamBody([
        JSON.stringify({ response: 'Uno', done: false, eval_count: 1 }) + '\n',
        JSON.stringify({ response: 'Dos', done: false, eval_count: 5 }) + '\n',
        JSON.stringify({ response: 'Tres', done: false, eval_count: 9 }) + '\n',
      ]),
    } as Response);

    const received: string[] = [];
    for await (const tok of adapter.generateStream('Cancelar', { signal: ac.signal })) {
      received.push(tok);
      if (received.length === 2) {
        break;
      }
    }

    expect(received).toEqual(['Uno', 'Dos']);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS)?.histogramSeries[0]?.labels
        .outcome,
    ).toBe('INTERRUPTED');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_FAILURES)?.scalarSeries[0]?.labels
        .error_category,
    ).toBe('CANCELLED');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS)?.scalarSeries[0]?.value,
    ).toBe(5);

    // Also verify AbortError during stream read with client_disconnect signal
    const ac2 = new AbortController();
    global.fetch = jest.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    ac2.abort('client_disconnect');
    await expect(async () => {
      for await (const tok of adapter.generateStream('Cancelar fetch', { signal: ac2.signal })) {
        expect(tok).toBeUndefined();
      }
    }).rejects.toThrow(GenerationCancelledException);
    const streamSnaps = metrics.getMetricSnapshot(
      AI_METRIC_NAMES.STREAMING_DURATION_MS,
    )?.histogramSeries;
    expect(streamSnaps?.some((s) => s.labels.outcome === 'CLIENT_CANCELLED')).toBe(true);
  });

  it('distinguishes provider timeout, model unavailable, and invalid JSON response', async () => {
    const { adapter, metrics } = createAdapter(20);

    // 1. Timeout via AbortError
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    global.fetch = jest.fn().mockRejectedValue(abortErr);
    await expect(adapter.generateText('Timeout')).rejects.toThrow(ProviderTimeoutException);

    // 2. Model unavailable (404)
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
    } as Response);
    await expect(adapter.generateText('404')).rejects.toThrow(ModelNotFoundException);

    // 3. Invalid JSON response (200 OK with malformed body)
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    } as unknown as Response);
    await expect(adapter.generateText('Bad JSON')).rejects.toThrow(GenerationFailedException);

    const failSeries = metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_FAILURES)?.scalarSeries;
    const categories = failSeries?.map((s) => s.labels.error_category);
    expect(categories).toEqual(
      expect.arrayContaining(['PROVIDER_TIMEOUT', 'MODEL_UNAVAILABLE', 'INVALID_RESPONSE']),
    );
  });
});
