import { OllamaEmbeddingAdapter } from '../../adapters/embedding/ollama-embedding.adapter';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { MockEmbeddingAdapter } from '../../adapters/mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../adapters/mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import {
  InferenceHealthTrackerService,
  classifyOllamaInferenceError,
} from '../inference-health-tracker.service';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

describe('AI-11.4.5 Inference Execution Monitoring & Provider Error Classification', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeLlm = (tracker: InferenceHealthTrackerService) =>
    new OllamaLLMAdapter(
      { ...DEFAULT_AI_CONFIG, enabled: true, llmProvider: 'ollama', failureThreshold: 3 },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
      tracker,
    );

  const makeEmbed = (tracker: InferenceHealthTrackerService) =>
    new OllamaEmbeddingAdapter(
      { ...DEFAULT_AI_CONFIG, enabled: true, embeddingProvider: 'ollama' },
      new StructuredAiLoggerService(),
      new AiTracingService(),
      tracker,
    );

  it('1. records successful embedding without logging vectors', async () => {
    const tracker = new InferenceHealthTrackerService();
    const vec = new Array<number>(1024).fill(0.05);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: 'bge-m3:latest',
          embeddings: [vec],
          load_duration: 15_000_000,
        }),
        { status: 200 },
      ),
    );

    const out = await makeEmbed(tracker).generateEmbedding('SYNTHETIC_CLINICAL_TEXT');
    expect(out).toHaveLength(1024);

    const snap = tracker.getSnapshot('EMBEDDING', 'ollama', 'bge-m3:latest');
    expect(snap.status).toBe('SUCCESS');
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.lastLoadDurationMs).toBe(15);
  });

  it('2 & 11. records successful generation and recovers after previous failure', async () => {
    const tracker = new InferenceHealthTrackerService();
    const llm = makeLlm(tracker);
    const fetchSpy = jest.spyOn(global, 'fetch');

    fetchSpy.mockResolvedValueOnce(new Response('Internal Error', { status: 500 }));
    await expect(llm.generateText('prompt 1')).rejects.toThrow();
    expect(tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b').status).toBe('FAILURE');
    expect(tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b').consecutiveFailures).toBe(1);

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ response: 'SYNTHETIC_SAFE_ANSWER', prompt_eval_count: 10, eval_count: 5 }),
        { status: 200 },
      ),
    );
    const res = await llm.generateText('prompt 2');
    expect(res.text).toBe('SYNTHETIC_SAFE_ANSWER');

    const recovered = tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b');
    expect(recovered.status).toBe('SUCCESS');
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.lastErrorCategory).toBeNull();
  });

  it('3. classifies 404 model-not-found as MODEL_NOT_FOUND', async () => {
    const tracker = new InferenceHealthTrackerService();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('model "qwen3:4b" not found', { status: 404 }));

    await expect(makeLlm(tracker).generateText('prompt')).rejects.toThrow();
    expect(tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b').lastErrorCategory).toBe(
      'MODEL_NOT_FOUND',
    );
  });

  it('4. classifies model loading failure as MODEL_LOAD_FAILURE', async () => {
    const tracker = new InferenceHealthTrackerService();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('unable to load model qwen3:4b', { status: 500 }));

    await expect(makeLlm(tracker).generateText('prompt')).rejects.toThrow();
    expect(tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b').lastErrorCategory).toBe(
      'MODEL_LOAD_FAILURE',
    );
    expect(
      classifyOllamaInferenceError({ httpStatus: 507, bodyText: 'out of memory allocating VRAM' }),
    ).toBe('RESOURCE_EXHAUSTION');
  });

  it('5. classifies provider connection failure separately from inference errors', async () => {
    const tracker = new InferenceHealthTrackerService();
    const connErr = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:11434' },
    });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(connErr);

    await expect(makeEmbed(tracker).generateEmbedding('hello')).rejects.toThrow();
    expect(tracker.getSnapshot('EMBEDDING', 'ollama', 'bge-m3:latest').lastErrorCategory).toBe(
      'CONNECTION_FAILURE',
    );
  });

  it('6. classifies inference timeout as INFERENCE_TIMEOUT', async () => {
    const tracker = new InferenceHealthTrackerService();
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(abortErr);

    await expect(makeLlm(tracker).generateText('prompt')).rejects.toThrow();
    const snap = tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b');
    expect(snap.status).toBe('TIMEOUT');
    expect(snap.lastErrorCategory).toBe('INFERENCE_TIMEOUT');
  });

  it('7. classifies invalid embedding response and dimension mismatch', async () => {
    const tracker = new InferenceHealthTrackerService();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ model: 'bge-m3:latest', embeddings: [[0.1, 0.2]] }), {
        status: 200,
      }),
    );

    await expect(makeEmbed(tracker).generateEmbedding('hello')).rejects.toThrow();
    expect(tracker.getSnapshot('EMBEDDING', 'ollama', 'bge-m3:latest').lastErrorCategory).toBe(
      'INVALID_PROVIDER_RESPONSE',
    );
  });

  it('8. classifies invalid generation JSON response as INVALID_PROVIDER_RESPONSE', async () => {
    const tracker = new InferenceHealthTrackerService();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('not-json', { status: 200 }));

    await expect(makeLlm(tracker).generateText('prompt')).rejects.toThrow();
    expect(tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b').lastErrorCategory).toBe(
      'INVALID_PROVIDER_RESPONSE',
    );
  });

  it('9. captures streaming failure after initial content token', async () => {
    const tracker = new InferenceHealthTrackerService();
    let pullCount = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ response: 'Hello ', done: false }) + '\n'),
          );
          return;
        }
        controller.error(new Error('Stream socket reset'));
      },
    });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(stream, { status: 200 }));

    const chunks: string[] = [];
    await expect(async () => {
      for await (const c of makeLlm(tracker).generateStream('prompt')) {
        chunks.push(c);
      }
    }).rejects.toThrow();

    expect(chunks).toEqual(['Hello ']);
    const snap = tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b');
    expect(snap.status).toBe('FAILURE');
    expect(snap.lastErrorCategory).toBe('INFERENCE_EXECUTION_FAILURE');
  });

  it('10. treats streaming cancellation as CANCELLED without incrementing consecutiveFailures', async () => {
    const tracker = new InferenceHealthTrackerService();
    const ac = new AbortController();
    ac.abort();

    const chunks: string[] = [];
    await expect(async () => {
      for await (const c of makeLlm(tracker).generateStream('prompt', { signal: ac.signal })) {
        chunks.push(c);
      }
    }).rejects.toThrow();

    const snap = tracker.getSnapshot('LLM', 'ollama', 'qwen3:4b');
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.lastErrorCategory).toBe('CANCELLED');
  });

  it('12. failed inference does not overwrite independent provider API connectivity', async () => {
    const tracker = new InferenceHealthTrackerService();
    const llm = makeLlm(tracker);

    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('oops', { status: 500 }));
    await expect(llm.generateText('prompt')).rejects.toThrow();

    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'qwen3:4b', model: 'qwen3:4b', digest: 'd1', size: 100 },
              { name: 'bge-m3:latest', model: 'bge-m3:latest', digest: 'd2', size: 100 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const health = new AiHealthService(
      { ...DEFAULT_AI_CONFIG, enabled: true, llmProvider: 'ollama', embeddingProvider: 'ollama' },
      new MockLLMAdapter(),
      new MockEmbeddingAdapter(),
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
      undefined,
      undefined,
      tracker,
    );

    const report = await health.getHealthReport();
    expect(report.providerHealth?.connectivity).toBe('AVAILABLE');
    expect(report.inferenceHealth?.llm.status).toBe('FAILURE');
    expect(report.inferenceHealth?.llm.consecutiveFailures).toBe(1);
    expect(report.overallStatus).toBe('OPERATIONAL');
  });
});
