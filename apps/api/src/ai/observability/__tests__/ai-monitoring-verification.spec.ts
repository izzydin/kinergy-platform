import { MockEmbeddingAdapter } from '../../adapters/mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../adapters/mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { IModelInventoryPort } from '../model-health.types';
import { IProviderHealthCheckerPort } from '../provider-health.types';
import { IModelLifecyclePort, IResourceTelemetryPort } from '../resource-health.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

describe('AI-11.4.9 — Cross-Cutting Monitoring Verification', () => {
  it('observes model unload transition (LOADED -> NOT_LOADED) without fabricating intermediate states', async () => {
    const llmProvider = new MockLLMAdapter();
    const embeddingProvider = new MockEmbeddingAdapter();
    const generateSpy = jest.spyOn(llmProvider, 'generateText');
    const embedSpy = jest.spyOn(embeddingProvider, 'generateEmbedding');

    const providerHealthChecker: IProviderHealthCheckerPort = {
      checkConnectivity: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'AVAILABLE',
        providerVersion: '0.5.7',
        lastSuccessfulCheckAt: new Date().toISOString(),
        lastFailedCheckAt: null,
        errorCategory: null,
        errorCode: null,
        failureReason: null,
        checkDurationMs: 10,
        checkedAt: new Date().toISOString(),
        cached: false,
        operationalStatus: 'OPERATIONAL',
      }),
    };

    const modelInventoryPort: IModelInventoryPort = {
      discoverInstalledModels: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: 'SUCCESS',
        verifiedAt: new Date().toISOString(),
        errorCategory: null,
        errorCode: null,
        cached: false,
        models: [
          {
            name: 'llama3.1:8b',
            identifier: 'llama3.1:8b',
            tag: '8b',
            digest: 'sha256:llm-1',
            sizeBytes: 4_700_000_000,
            format: 'gguf',
            family: 'llama',
            parameterSize: '8B',
            quantizationLevel: 'Q4_K_M',
            installed: true,
          },
          {
            name: 'nomic-embed-text:latest',
            identifier: 'nomic-embed-text:latest',
            tag: 'latest',
            digest: 'sha256:embed-1',
            sizeBytes: 274_000_000,
            format: 'gguf',
            family: 'nomic-bert',
            parameterSize: '137M',
            quantizationLevel: 'F16',
            installed: true,
          },
        ],
      }),
    };

    const inspectLoadedModels = jest
      .fn()
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        loadedModels: [
          {
            name: 'llama3.1:8b',
            model: 'llama3.1:8b',
            digest: 'sha256:llm-1',
            sizeBytes: 4_700_000_000,
            vramBytes: 4_200_000_000,
            expiresAt: '2026-12-09T15:00:00Z',
          },
        ],
        observedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        loadedModels: [],
        observedAt: new Date().toISOString(),
      });
    const lifecyclePort: IModelLifecyclePort = { inspectLoadedModels };

    const logger = new StructuredAiLoggerService();
    const infoSpy = jest.spyOn(logger, 'info');

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      llmProvider,
      embeddingProvider,
      logger,
      undefined,
      undefined,
      providerHealthChecker,
      modelInventoryPort,
      undefined,
      lifecyclePort,
    );

    const loaded = await service.getHealthReport({ forceRefresh: true });
    expect(loaded.lifecycleHealth?.llm.state).toBe('LOADED');

    const unloaded = await service.getHealthReport({ forceRefresh: true });
    expect(unloaded.lifecycleHealth?.llm.state).toBe('NOT_LOADED');

    const lifecycleEvents = infoSpy.mock.calls
      .map((c) => c[0])
      .filter((e) => e.event === 'ai.model.lifecycle_observed' && e.stage === 'LLM');
    expect(lifecycleEvents.map((e) => e.message)).toEqual([
      'UNKNOWN->LOADED',
      'LOADED->NOT_LOADED',
    ]);

    // Monitoring never triggers model inference or embedding calls
    expect(generateSpy).not.toHaveBeenCalled();
    expect(embedSpy).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent health probes and does not block when resource telemetry rejects', async () => {
    const llmProvider = new MockLLMAdapter();
    const embeddingProvider = new MockEmbeddingAdapter();

    const checkConnectivity = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              providerId: 'ollama-primary',
              providerType: 'ollama',
              connectivity: 'AVAILABLE',
              providerVersion: '0.5.7',
              lastSuccessfulCheckAt: new Date().toISOString(),
              lastFailedCheckAt: null,
              errorCategory: null,
              errorCode: null,
              failureReason: null,
              checkDurationMs: 15,
              checkedAt: new Date().toISOString(),
              cached: false,
              operationalStatus: 'OPERATIONAL',
            });
          }, 20);
        }),
    );

    const resourcePort: IResourceTelemetryPort = {
      collectResources: jest.fn().mockRejectedValue(new Error('Collector crashed')),
    };

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      llmProvider,
      embeddingProvider,
      undefined,
      undefined,
      undefined,
      { checkConnectivity },
      {
        discoverInstalledModels: jest.fn().mockResolvedValue({
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'SUCCESS',
          verifiedAt: new Date().toISOString(),
          errorCategory: null,
          errorCode: null,
          cached: false,
          models: [],
        }),
      },
      undefined,
      {
        inspectLoadedModels: jest.fn().mockResolvedValue({
          status: 'SUCCESS',
          loadedModels: [],
          observedAt: new Date().toISOString(),
        }),
      },
      resourcePort,
    );

    const [first, second] = await Promise.all([
      service.getHealthReport({ forceRefresh: true }),
      service.getHealthReport({ forceRefresh: true }),
    ]);

    expect(checkConnectivity).toHaveBeenCalledTimes(1);
    expect(first.timestamp).toBe(second.timestamp);
    expect(first.resourceHealth).toBeUndefined();
  });
});
