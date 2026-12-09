import { MockEmbeddingAdapter } from '../../mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AiTracingService } from '../../../observability/ai-tracing.service';
import { StructuredAiLoggerService } from '../../../observability/structured-ai-logger.service';
import { AiHealthService } from '../../../services/ai-health.service';
import {
  OllamaModelInventoryAdapter,
  matchOllamaModelIdentifier,
} from '../ollama-model-inventory.adapter';

describe('AI-11.4.4 LLM & Embedding Model Availability Monitoring', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeTagsResponse = (
    models: Array<{
      name: string;
      model?: string;
      digest?: string;
      size?: number;
      format?: string;
      family?: string;
    }>,
  ) =>
    new Response(
      JSON.stringify({
        models: models.map((m) => ({
          name: m.name,
          model: m.model ?? m.name,
          digest: m.digest ?? 'sha256:abc123',
          size: m.size ?? 1024,
          details: { format: m.format ?? 'gguf', family: m.family ?? 'qwen3' },
        })),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const makeHealthService = (overrides?: Partial<typeof DEFAULT_AI_CONFIG>) => {
    const config = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama' as const,
      embeddingProvider: 'ollama' as const,
      ...overrides,
    };
    return new AiHealthService(
      config,
      new MockLLMAdapter(),
      new MockEmbeddingAdapter(),
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
    );
  };

  it('1. marks both LLM and embedding models AVAILABLE when both are installed', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([
          { name: 'qwen3:4b', digest: 'sha256:llm-1', size: 2500 },
          { name: 'bge-m3:latest', digest: 'sha256:emb-1', size: 1200, family: 'bert' },
        ]);
      }
      if (String(url).includes('/api/version')) {
        return new Response(JSON.stringify({ version: '0.5.7' }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [{ name: 'qwen3:4b', size_vram: 2500 }] }), {
        status: 200,
      });
    });

    const report = await makeHealthService().getHealthReport();
    expect(report.overallStatus).toBe('OPERATIONAL');
    expect(report.modelHealth?.llm.availability).toBe('AVAILABLE');
    expect(report.modelHealth?.llm.digest).toBe('sha256:llm-1');
    expect(report.modelHealth?.llm.loadedState).toBe('LOADED');
    expect(report.modelHealth?.embedding.availability).toBe('AVAILABLE');
    expect(report.modelHealth?.embedding.digest).toBe('sha256:emb-1');
    expect(report.modelHealth?.embedding.loadedState).toBe('UNLOADED');
  });

  it('2 & 11. marks LLM MISSING while embedding remains AVAILABLE (DEGRADED)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([{ name: 'bge-m3:latest', digest: 'sha256:emb-1' }]);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const report = await makeHealthService().getHealthReport();
    expect(report.overallStatus).toBe('DEGRADED');
    expect(report.modelHealth?.llm.availability).toBe('MISSING');
    expect(report.modelHealth?.embedding.availability).toBe('AVAILABLE');
  });

  it('3. marks embedding MISSING while LLM remains AVAILABLE (DEGRADED)', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([{ name: 'qwen3:4b', digest: 'sha256:llm-1' }]);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const report = await makeHealthService().getHealthReport();
    expect(report.overallStatus).toBe('DEGRADED');
    expect(report.modelHealth?.llm.availability).toBe('AVAILABLE');
    expect(report.modelHealth?.embedding.availability).toBe('MISSING');
  });

  it('4. marks both models MISSING and overallStatus OFFLINE when provider is reachable with empty inventory', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([]);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const report = await makeHealthService().getHealthReport();
    expect(report.overallStatus).toBe('OFFLINE');
    expect(report.modelHealth?.llm.availability).toBe('MISSING');
    expect(report.modelHealth?.embedding.availability).toBe('MISSING');
  });

  it('5. marks models UNAVAILABLE (never MISSING) during provider outage', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:11434'));

    const report = await makeHealthService().getHealthReport();
    expect(report.overallStatus).toBe('OFFLINE');
    expect(report.modelHealth?.llm.availability).toBe('UNAVAILABLE');
    expect(report.modelHealth?.embedding.availability).toBe('UNAVAILABLE');
  });

  it('6. treats malformed inventory response as INVALID_RESPONSE / UNAVAILABLE rather than empty inventory', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ wrong: 'shape' }), { status: 200 }));

    const adapter = new OllamaModelInventoryAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const inv = await adapter.discoverInstalledModels();
    expect(inv.status).toBe('INVALID_RESPONSE');
    expect(inv.models).toEqual([]);
  });

  it('7. detects model digest changes across inventory checks', async () => {
    let digest = 'sha256:v1';
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([
          { name: 'qwen3:4b', digest },
          { name: 'bge-m3:latest', digest: 'sha256:emb-1' },
        ]);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const service = makeHealthService();
    const r1 = await service.getHealthReport();
    expect(r1.modelHealth?.llm.digestChanged).toBe(false);

    digest = 'sha256:v2';
    const r2 = await service.getHealthReport();
    expect(r2.modelHealth?.llm.digest).toBe('sha256:v2');
    expect(r2.modelHealth?.llm.digestChanged).toBe(true);
  });

  it('8. enforces strict Ollama tag semantics (no unsafe prefix/tag mismatch, handles :latest default)', () => {
    expect(
      matchOllamaModelIdentifier('qwen3:4b', { name: 'qwen3:4b', identifier: 'qwen3:4b' }),
    ).toBe(true);
    expect(
      matchOllamaModelIdentifier('qwen3:4b', { name: 'qwen3:8b', identifier: 'qwen3:8b' }),
    ).toBe(false);
    expect(matchOllamaModelIdentifier('qwen3', { name: 'qwen3:4b', identifier: 'qwen3:4b' })).toBe(
      false,
    );
    expect(
      matchOllamaModelIdentifier('bge-m3', { name: 'bge-m3:latest', identifier: 'bge-m3:latest' }),
    ).toBe(true);
    expect(
      matchOllamaModelIdentifier('bge-m3:latest', { name: 'bge-m3', identifier: 'bge-m3' }),
    ).toBe(true);
  });

  it('9. serves cached model inventory within TTL and refreshes after expiration', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => makeTagsResponse([{ name: 'qwen3:4b', digest: 'sha256:1' }]));

    const adapter = new OllamaModelInventoryAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      healthCacheTtlMs: 40,
    });

    const first = await adapter.discoverInstalledModels();
    const second = await adapter.discoverInstalledModels();
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 55));
    const third = await adapter.discoverInstalledModels();
    expect(third.cached).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('10. recovers from MISSING to AVAILABLE once the missing model is installed', async () => {
    let models = [{ name: 'bge-m3:latest', digest: 'sha256:emb' }];
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse(models);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const service = makeHealthService();
    const before = await service.getHealthReport();
    expect(before.modelHealth?.llm.availability).toBe('MISSING');
    expect(before.modelHealth?.llm.lastSuccessfulVerificationAt).toBeNull();

    models = [
      { name: 'bge-m3:latest', digest: 'sha256:emb' },
      { name: 'qwen3:4b', digest: 'sha256:llm' },
    ];
    const after = await service.getHealthReport();
    expect(after.overallStatus).toBe('OPERATIONAL');
    expect(after.modelHealth?.llm.availability).toBe('AVAILABLE');
    expect(after.modelHealth?.llm.lastSuccessfulVerificationAt).not.toBeNull();
  });

  it('12. marks unconfigured model identifier as UNKNOWN rather than MISSING', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return makeTagsResponse([{ name: 'qwen3:4b', digest: 'sha256:llm' }]);
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const report = await makeHealthService({ embeddingModel: '' }).getHealthReport();
    expect(report.modelHealth?.embedding.availability).toBe('UNKNOWN');
    expect(report.modelHealth?.llm.availability).toBe('AVAILABLE');
  });
});
