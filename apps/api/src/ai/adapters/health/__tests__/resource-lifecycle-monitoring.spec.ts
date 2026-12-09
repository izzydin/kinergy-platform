import { MockEmbeddingAdapter } from '../../mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { IModelInventoryPort } from '../../../observability/model-health.types';
import { IProviderHealthCheckerPort } from '../../../observability/provider-health.types';
import {
  IModelLifecyclePort,
  IResourceTelemetryPort,
} from '../../../observability/resource-health.types';
import { AiHealthService } from '../../../services/ai-health.service';
import { LocalResourceTelemetryAdapter } from '../local-resource-telemetry.adapter';
import { OllamaModelLifecycleAdapter } from '../ollama-model-lifecycle.adapter';

function createMockProviders() {
  const llmProvider = new MockLLMAdapter();
  const embeddingProvider = new MockEmbeddingAdapter();

  const providerHealthChecker: jest.Mocked<IProviderHealthCheckerPort> = {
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
      checkDurationMs: 12,
      operationalStatus: 'OPERATIONAL',
    }),
  };

  const modelInventoryPort: jest.Mocked<IModelInventoryPort> = {
    discoverInstalledModels: jest.fn().mockResolvedValue({
      status: 'SUCCESS',
      models: [
        {
          name: 'llama3.1:8b',
          identifier: 'llama3.1:8b',
          tag: '8b',
          digest: 'sha256:llm-digest',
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
          digest: 'sha256:embed-digest',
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

  return { llmProvider, embeddingProvider, providerHealthChecker, modelInventoryPort };
}

describe('AI-11.4.6 — Model Lifecycle & Resource Monitoring', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('1. distinguishes installed but not currently loaded models (NOT_LOADED)', async () => {
    const { llmProvider, embeddingProvider, providerHealthChecker, modelInventoryPort } =
      createMockProviders();
    const lifecyclePort: IModelLifecyclePort = {
      inspectLoadedModels: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        loadedModels: [],
        observedAt: new Date().toISOString(),
      }),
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
      providerHealthChecker,
      modelInventoryPort,
      undefined,
      lifecyclePort,
    );

    const report = await service.getHealthReport({ forceRefresh: true });

    expect(report.models.chat.isInstalled).toBe(true);
    expect(report.models.chat.isLoaded).toBe(false);
    expect(report.lifecycleHealth?.llm.state).toBe('NOT_LOADED');
    expect(report.lifecycleHealth?.embedding.state).toBe('NOT_LOADED');
    expect(report.lifecycleHealth?.llm.vramBytes).toBeNull();
  });

  it('2. reports loaded model metadata and VRAM usage from /api/ps (LOADED)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          {
            name: 'llama3.1:8b',
            model: 'llama3.1:8b',
            digest: 'sha256:loaded-llm',
            size: 5_100_000_000,
            size_vram: 4_800_000_000,
            expires_at: '2026-12-09T12:00:00Z',
          },
        ],
      }),
    } as unknown as Response);

    const { llmProvider, embeddingProvider, providerHealthChecker, modelInventoryPort } =
      createMockProviders();
    const lifecycleAdapter = new OllamaModelLifecycleAdapter({
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      healthCheckEnabled: true,
      ollamaBaseUrl: 'http://localhost:11434',
    });

    const resourcePort: IResourceTelemetryPort = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: false,
      },
      {
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 16_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 150_000_000,
        }),
        readTextFile: jest.fn(),
        runNvidiaSmi: jest.fn(),
      },
    );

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
      providerHealthChecker,
      modelInventoryPort,
      undefined,
      lifecycleAdapter,
      resourcePort,
    );

    const report = await service.getHealthReport({ forceRefresh: true });

    expect(report.models.chat.isLoaded).toBe(true);
    expect(report.lifecycleHealth?.llm).toMatchObject({
      role: 'LLM',
      state: 'LOADED',
      runtimeIdentifier: 'llama3.1:8b',
      digest: 'sha256:loaded-llm',
      sizeBytes: 5_100_000_000,
      vramBytes: 4_800_000_000,
      expiresAt: '2026-12-09T12:00:00Z',
    });
    expect(report.lifecycleHealth?.embedding.state).toBe('NOT_LOADED');
    expect(report.resourceHealth?.ollamaVramUsedBytes).toBe(4_800_000_000);
  });

  it('3. marks lifecycle UNKNOWN when /api/ps inspection fails without fabricating states', async () => {
    const { llmProvider, embeddingProvider, providerHealthChecker, modelInventoryPort } =
      createMockProviders();
    const lifecyclePort: IModelLifecyclePort = {
      inspectLoadedModels: jest.fn().mockResolvedValue({
        status: 'UNAVAILABLE',
        loadedModels: [],
        observedAt: new Date().toISOString(),
      }),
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
      providerHealthChecker,
      modelInventoryPort,
      undefined,
      lifecyclePort,
    );

    const report = await service.getHealthReport({ forceRefresh: true });

    expect(report.overallStatus).toBe('OPERATIONAL');
    expect(report.lifecycleHealth?.llm.state).toBe('UNKNOWN');
    expect(report.lifecycleHealth?.embedding.state).toBe('UNKNOWN');
  });

  it('4. captures GPU metrics accurately when nvidia-smi telemetry is available', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi: jest.fn().mockResolvedValue('NVIDIA RTX 4090, 42, 6144, 24576\n'),
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 64_000_000_000,
          freeMemBytes: 32_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 200_000_000,
        }),
      },
    );

    const snap = await adapter.collectResources({ ollamaVramUsedBytes: 4_000_000_000 });

    expect(snap.status).toBe('AVAILABLE');
    expect(snap.gpuStatus).toBe('AVAILABLE');
    expect(snap.gpuReason).toBeNull();
    expect(snap.gpus).toHaveLength(1);
    expect(snap.gpus[0]).toEqual({
      deviceName: 'NVIDIA RTX 4090',
      utilizationPercent: 42,
      memoryUsedBytes: 6144 * 1024 * 1024,
      memoryTotalBytes: 24576 * 1024 * 1024,
      memoryUtilizationPercent: 25,
    });
    expect(snap.ollamaVramUsedBytes).toBe(4_000_000_000);
  });

  it('5. reports GPU telemetry unavailable as DEGRADED resource state without failing AI operational status', async () => {
    const { llmProvider, embeddingProvider, providerHealthChecker, modelInventoryPort } =
      createMockProviders();
    const lifecyclePort: IModelLifecyclePort = {
      inspectLoadedModels: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        loadedModels: [],
        observedAt: new Date().toISOString(),
      }),
    };
    const resourcePort = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi: jest.fn().mockRejectedValue(new Error('Driver communication error')),
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 16_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 150_000_000,
        }),
      },
    );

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
      providerHealthChecker,
      modelInventoryPort,
      undefined,
      lifecyclePort,
      resourcePort,
    );

    const report = await service.getHealthReport({ forceRefresh: true });

    expect(report.overallStatus).toBe('OPERATIONAL');
    expect(report.resourceHealth?.status).toBe('DEGRADED');
    expect(report.resourceHealth?.gpuStatus).toBe('UNAVAILABLE');
    expect(report.resourceHealth?.gpuReason).toBe('GPU_TELEMETRY_ERROR');
  });

  it('6. handles complete resource collector failure gracefully', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi: jest.fn().mockRejectedValue(new Error('SMI crashed')),
        readTextFile: jest.fn(),
        getOsMetrics: () => {
          throw new Error('OS metrics unavailable');
        },
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.status).toBe('UNAVAILABLE');
    expect(snap.system).toBeNull();
    expect(snap.gpuStatus).toBe('UNAVAILABLE');
  });

  it('7. treats missing nvidia-smi binary (ENOENT) as UNSUPPORTED', async () => {
    const err = Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' });
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi: jest.fn().mockRejectedValue(err),
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'linux',
          totalMemBytes: 16_000_000_000,
          freeMemBytes: 8_000_000_000,
          loadAvg1m: 1.25,
          processRssBytes: 120_000_000,
        }),
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.status).toBe('AVAILABLE');
    expect(snap.gpuStatus).toBe('UNSUPPORTED');
    expect(snap.gpuReason).toBe('NVIDIA_SMI_NOT_AVAILABLE');
  });

  it('8. reports container cgroup v2 memory separately from host memory', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: false,
      },
      {
        runNvidiaSmi: jest.fn(),
        readTextFile: jest.fn().mockImplementation(async (filePath: string) => {
          if (filePath === '/sys/fs/cgroup/memory.current') return '536870912\n';
          if (filePath === '/sys/fs/cgroup/memory.max') return '2147483648\n';
          throw new Error('not found');
        }),
        getOsMetrics: () => ({
          platform: 'linux',
          totalMemBytes: 34_359_738_368,
          freeMemBytes: 17_179_869_184,
          loadAvg1m: 0.75,
          processRssBytes: 180_000_000,
        }),
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.system).toMatchObject({
      scope: 'CONTAINER',
      containerMemoryUsedBytes: 536_870_912,
      containerMemoryLimitBytes: 2_147_483_648,
      hostMemoryTotalBytes: 34_359_738_368,
      hostMemoryAvailableBytes: 17_179_869_184,
      hostMemoryUsedBytes: 17_179_869_184,
      cpuLoadAverage1m: 0.75,
    });
  });

  it('9. separates HOST scope cleanly when container cgroups are absent', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: false,
      },
      {
        runNvidiaSmi: jest.fn(),
        readTextFile: jest.fn().mockRejectedValue(new Error('ENOENT')),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 12_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 140_000_000,
        }),
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.system).toMatchObject({
      scope: 'HOST',
      hostMemoryTotalBytes: 32_000_000_000,
      hostMemoryAvailableBytes: 12_000_000_000,
      hostMemoryUsedBytes: 20_000_000_000,
      containerMemoryUsedBytes: null,
      containerMemoryLimitBytes: null,
      processRssBytes: 140_000_000,
      cpuLoadAverage1m: null,
    });
  });

  it('10. classifies GPU command timeout as GPU_TELEMETRY_TIMEOUT', async () => {
    const timeoutErr = Object.assign(new Error('Process killed by timeout'), {
      killed: true,
      code: 'ETIMEDOUT',
    });
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi: jest.fn().mockRejectedValue(timeoutErr),
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 16_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 150_000_000,
        }),
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.gpuStatus).toBe('UNAVAILABLE');
    expect(snap.gpuReason).toBe('GPU_TELEMETRY_TIMEOUT');
  });

  it('11. deduplicates concurrent resource telemetry collection and reuses TTL cache', async () => {
    const runNvidiaSmi = jest.fn().mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve('NVIDIA RTX 4090, 10, 1024, 24576'), 15);
        }),
    );

    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
        healthCacheTtlMs: 30_000,
      },
      {
        runNvidiaSmi,
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 16_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 150_000_000,
        }),
      },
    );

    const [first, second] = await Promise.all([
      adapter.collectResources(),
      adapter.collectResources(),
    ]);

    expect(runNvidiaSmi).toHaveBeenCalledTimes(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(false);

    const third = await adapter.collectResources();
    expect(runNvidiaSmi).toHaveBeenCalledTimes(1);
    expect(third.cached).toBe(true);
  });

  it('12. returns UNKNOWN without probing when resource monitoring is disabled', async () => {
    const runNvidiaSmi = jest.fn();
    const getOsMetrics = jest.fn();
    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: false,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi,
        readTextFile: jest.fn(),
        getOsMetrics,
      },
    );

    const snap = await adapter.collectResources();

    expect(snap.status).toBe('UNKNOWN');
    expect(snap.gpuStatus).toBe('UNKNOWN');
    expect(snap.gpuReason).toBe('RESOURCE_MONITORING_DISABLED');
    expect(snap.system).toBeNull();
    expect(runNvidiaSmi).not.toHaveBeenCalled();
    expect(getOsMetrics).not.toHaveBeenCalled();
  });

  it('13. recovers cleanly after GPU telemetry becomes available on refresh', async () => {
    const runNvidiaSmi = jest
      .fn()
      .mockRejectedValueOnce(new Error('Temporary NVML failure'))
      .mockResolvedValueOnce('NVIDIA RTX 4090, 20, 2048, 24576');

    const adapter = new LocalResourceTelemetryAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        resourceTelemetryEnabled: true,
        gpuTelemetryEnabled: true,
      },
      {
        runNvidiaSmi,
        readTextFile: jest.fn(),
        getOsMetrics: () => ({
          platform: 'win32',
          totalMemBytes: 32_000_000_000,
          freeMemBytes: 16_000_000_000,
          loadAvg1m: 0,
          processRssBytes: 150_000_000,
        }),
      },
    );

    const degraded = await adapter.collectResources({ forceRefresh: true });
    expect(degraded.status).toBe('DEGRADED');
    expect(degraded.gpuStatus).toBe('UNAVAILABLE');

    const recovered = await adapter.collectResources({ forceRefresh: true });
    expect(recovered.status).toBe('AVAILABLE');
    expect(recovered.gpuStatus).toBe('AVAILABLE');
    expect(recovered.gpus[0]?.deviceName).toBe('NVIDIA RTX 4090');
  });
});
