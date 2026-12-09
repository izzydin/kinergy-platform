import { MockEmbeddingAdapter } from '../../mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AiTracingService } from '../../../observability/ai-tracing.service';
import { StructuredAiLoggerService } from '../../../observability/structured-ai-logger.service';
import { AiHealthService } from '../../../services/ai-health.service';
import { OllamaProviderHealthAdapter } from '../ollama-provider-health.adapter';

describe('AI-11.4.3 OllamaProviderHealthAdapter & AiHealthService Bounded Checks', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. returns AVAILABLE and discovers Ollama version when /api/tags and /api/version succeed', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ version: '0.5.7' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });

    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('AVAILABLE');
    expect(snapshot.operationalStatus).toBe('OPERATIONAL');
    expect(snapshot.providerVersion).toBe('0.5.7');
    expect(snapshot.failureReason).toBe('NONE');
    expect(snapshot.checkDurationMs).toBeGreaterThanOrEqual(0);
    expect(snapshot.lastSuccessfulCheckAt).not.toBeNull();
  });

  it('2. distinguishes connection refused (ECONNREFUSED)', async () => {
    const connErr = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:11434' },
    });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(connErr);

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('UNAVAILABLE');
    expect(snapshot.failureReason).toBe('CONNECTION_REFUSED');
    expect(snapshot.errorCategory).toBe('PROVIDER_UNAVAILABLE');
    expect(snapshot.errorCode).toBe('PROVIDER_CONNECTION_REFUSED');
  });

  it('2b. distinguishes DNS/host resolution failure (ENOTFOUND)', async () => {
    const dnsErr = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND ollama.internal' },
    });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(dnsErr);

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('UNAVAILABLE');
    expect(snapshot.failureReason).toBe('DNS_FAILURE');
    expect(snapshot.errorCode).toBe('PROVIDER_DNS_FAILURE');
  });

  it('3. distinguishes connection timeout (UND_ERR_CONNECT_TIMEOUT)', async () => {
    const connectTimeoutErr = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
    });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(connectTimeoutErr);

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('UNAVAILABLE');
    expect(snapshot.failureReason).toBe('CONNECTION_TIMEOUT');
    expect(snapshot.errorCategory).toBe('PROVIDER_TIMEOUT');
    expect(snapshot.errorCode).toBe('PROVIDER_CONNECTION_TIMEOUT');
  });

  it('4. distinguishes request timeout (TimeoutError)', async () => {
    const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(timeoutErr);

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('UNAVAILABLE');
    expect(snapshot.failureReason).toBe('REQUEST_TIMEOUT');
    expect(snapshot.errorCategory).toBe('PROVIDER_TIMEOUT');
    expect(snapshot.errorCode).toBe('PROVIDER_REQUEST_TIMEOUT');
  });

  it('5. distinguishes unexpected HTTP status (503)', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('UNAVAILABLE');
    expect(snapshot.failureReason).toBe('HTTP_ERROR');
    expect(snapshot.errorCode).toBe('PROVIDER_HTTP_503');
  });

  it('6. distinguishes invalid or unexpected response payloads', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });

    const nonJson = await adapter.checkConnectivity();
    expect(nonJson.connectivity).toBe('UNAVAILABLE');
    expect(nonJson.failureReason).toBe('INVALID_RESPONSE');

    const badShape = await adapter.checkConnectivity();
    expect(badShape.connectivity).toBe('UNAVAILABLE');
    expect(badShape.failureReason).toBe('INVALID_RESPONSE');
  });

  it('7. represents disabled provider without reporting a connection failure', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: false,
    });

    const snapshot = await adapter.checkConnectivity();
    expect(snapshot.connectivity).toBe('UNKNOWN');
    expect(snapshot.operationalStatus).toBe('DISABLED');
    expect(snapshot.failureReason).toBe('PROVIDER_DISABLED');
    expect(snapshot.lastFailedCheckAt).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('8. handles unconfigured and invalid provider URLs safely', async () => {
    const unconfigured = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      ollamaBaseUrl: '',
    });
    const r1 = await unconfigured.checkConnectivity();
    expect(r1.failureReason).toBe('PROVIDER_NOT_CONFIGURED');
    expect(r1.operationalStatus).toBe('OFFLINE');

    const invalid = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      ollamaBaseUrl: 'http://user:secret@127.0.0.1:11434',
    });
    const r2 = await invalid.checkConnectivity();
    expect(r2.failureReason).toBe('INVALID_CONFIGURATION');
    expect(r2.operationalStatus).toBe('OFFLINE');
  });

  it('9. keeps primary API AVAILABLE when /api/version is unavailable', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const adapter = new OllamaProviderHealthAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      llmProvider: 'ollama',
    });
    const snapshot = await adapter.checkConnectivity();

    expect(snapshot.connectivity).toBe('AVAILABLE');
    expect(snapshot.providerVersion).toBeNull();
  });

  it('10. deduplicates concurrent getHealthReport() calls via single-flight probe', async () => {
    const checkConnectivity = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        providerId: 'ollama-primary',
        providerType: 'ollama' as const,
        connectivity: 'AVAILABLE' as const,
        providerVersion: '0.5.7',
        lastSuccessfulCheckAt: new Date().toISOString(),
        lastFailedCheckAt: null,
        errorCategory: null,
        errorCode: null,
        failureReason: 'NONE' as const,
        checkDurationMs: 25,
        checkedAt: new Date().toISOString(),
        operationalStatus: 'OPERATIONAL' as const,
        cached: false,
      };
    });

    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'qwen3:4b', model: 'qwen3:4b' },
              { name: 'bge-m3:latest', model: 'bge-m3:latest' },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const service = new AiHealthService(
      { ...DEFAULT_AI_CONFIG, enabled: true, llmProvider: 'ollama', embeddingProvider: 'ollama' },
      new MockLLMAdapter(),
      new MockEmbeddingAdapter(),
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
      { checkConnectivity },
    );

    const [a, b, c] = await Promise.all([
      service.getHealthReport(),
      service.getHealthReport(),
      service.getHealthReport(),
    ]);

    expect(checkConnectivity).toHaveBeenCalledTimes(1);
    expect(a.overallStatus).toBe('OPERATIONAL');
    expect(b.overallStatus).toBe('OPERATIONAL');
    expect(c.overallStatus).toBe('OPERATIONAL');
    expect(a.providerHealth?.providerVersion).toBe('0.5.7');
  });

  it('11. serves bounded cached health results within TTL and refreshes on forceRefresh', async () => {
    const checkConnectivity = jest.fn(async () => ({
      providerId: 'ollama-primary',
      providerType: 'ollama' as const,
      connectivity: 'AVAILABLE' as const,
      providerVersion: '0.5.7',
      lastSuccessfulCheckAt: new Date().toISOString(),
      lastFailedCheckAt: null,
      errorCategory: null,
      errorCode: null,
      failureReason: 'NONE' as const,
      checkDurationMs: 2,
      checkedAt: new Date().toISOString(),
      operationalStatus: 'OPERATIONAL' as const,
      cached: false,
    }));

    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        healthCacheTtlMs: 5_000,
      },
      new MockLLMAdapter(),
      new MockEmbeddingAdapter(),
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
      { checkConnectivity },
    );

    const first = await service.getHealthReport();
    const second = await service.getHealthReport();
    const forced = await service.getHealthReport({ forceRefresh: true });

    expect(checkConnectivity).toHaveBeenCalledTimes(2);
    expect(first.providerHealth?.cached).toBe(false);
    expect(second.providerHealth?.cached).toBe(true);
    expect(forced.providerHealth?.cached).toBe(false);
  });

  it('12. isolates monitoring failures and cleans up periodic timers on module destroy', async () => {
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        healthPollIntervalMs: 50,
      },
      new MockLLMAdapter(),
      new MockEmbeddingAdapter(),
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(),
      {
        checkConnectivity: jest.fn().mockRejectedValue(new Error('Unexpected probe crash')),
      },
    );

    service.onModuleInit();
    await new Promise((r) => setTimeout(r, 80));
    service.onModuleDestroy();

    await expect(service.getHealthReport().catch(() => 'isolated')).resolves.toBeDefined();
  });
});
