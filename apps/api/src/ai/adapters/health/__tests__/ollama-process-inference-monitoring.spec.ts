import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AI_METRIC_NAMES, PROHIBITED_METRIC_LABELS } from '../../../observability/ai-metrics.types';
import { InferenceHealthTrackerService } from '../../../observability/inference-health-tracker.service';
import { ResourceHealthSnapshot } from '../../../observability/resource-health.types';
import { AiHealthService } from '../../../services/ai-health.service';
import { OllamaModelLifecycleAdapter } from '../ollama-model-lifecycle.adapter';
import { OllamaProcessMonitorAdapter } from '../ollama-process-monitor.adapter';

describe('AI-11.6.5 — Ollama Process and Inference Resource Monitoring', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. detects running local Ollama process, memory, CPU, and restart transitions', async () => {
    const queryLocalOllamaProcesses = jest
      .fn()
      .mockResolvedValueOnce([{ pid: 1001, memoryBytes: 512 * 1024 * 1024, cpuPercent: 12.5 }])
      .mockResolvedValueOnce([{ pid: 2042, memoryBytes: 600 * 1024 * 1024, cpuPercent: 18.0 }]);

    const adapter = new OllamaProcessMonitorAdapter(
      { enabled: true, healthCheckEnabled: true, ollamaBaseUrl: 'http://127.0.0.1:11434' },
      { queryLocalOllamaProcesses },
    );

    const first = await adapter.inspectOllamaProcess();
    expect(first).toMatchObject({
      status: 'RUNNING',
      reason: 'PROCESS_RUNNING',
      processCount: 1,
      memoryBytes: 512 * 1024 * 1024,
      cpuPercent: 12.5,
      restarted: false,
    });

    const second = await adapter.inspectOllamaProcess();
    expect(second.status).toBe('RUNNING');
    expect(second.restarted).toBe(true);
  });

  it('2. reports STOPPED when local Ollama process is not found', async () => {
    const adapter = new OllamaProcessMonitorAdapter(
      { enabled: true, healthCheckEnabled: true, ollamaBaseUrl: 'http://localhost:11434' },
      { queryLocalOllamaProcesses: jest.fn().mockResolvedValue([]) },
    );

    const snap = await adapter.inspectOllamaProcess();
    expect(snap).toMatchObject({
      status: 'STOPPED',
      reason: 'PROCESS_NOT_FOUND',
      processCount: 0,
      memoryBytes: null,
    });
  });

  it('3. reports UNSUPPORTED when Ollama runs in another container or remote host', async () => {
    const queryLocalOllamaProcesses = jest.fn();
    const adapter = new OllamaProcessMonitorAdapter(
      { enabled: true, healthCheckEnabled: true, ollamaBaseUrl: 'http://ollama:11434' },
      { queryLocalOllamaProcesses },
    );

    const snap = await adapter.inspectOllamaProcess();
    expect(snap).toMatchObject({
      status: 'UNSUPPORTED',
      reason: 'REMOTE_OR_CONTAINER_ISOLATED',
      processCount: null,
    });
    expect(queryLocalOllamaProcesses).not.toHaveBeenCalled();
  });

  it('4, 5, 12. keeps process health independent from API health and model availability in AiHealthService', async () => {
    const processAdapter = new OllamaProcessMonitorAdapter(
      { enabled: true, healthCheckEnabled: true, ollamaBaseUrl: 'http://127.0.0.1:11434' },
      {
        queryLocalOllamaProcesses: jest
          .fn()
          .mockResolvedValue([{ pid: 1001, memoryBytes: 256 * 1024 * 1024, cpuPercent: 5 }]),
      },
    );

    // Case A: Process RUNNING while API is unavailable
    const offlineHealthService = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        chatModel: 'qwen3:4b',
        embeddingModel: 'bge-m3:latest',
        healthCheckEnabled: true,
        healthCacheTtlMs: 0,
      },
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      {
        checkConnectivity: jest.fn().mockResolvedValue({
          providerId: 'ollama',
          providerType: 'ollama',
          connectivity: 'UNAVAILABLE',
          operationalStatus: 'OFFLINE',
          version: null,
          checkedAt: new Date().toISOString(),
          lastSuccessfulCheckAt: null,
          lastFailedCheckAt: new Date().toISOString(),
          failureReason: 'CONNECTION_REFUSED',
          errorCategory: 'PROVIDER_UNAVAILABLE',
          durationMs: 4,
        }),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      processAdapter,
    );

    const offlineReport = await offlineHealthService.getHealthReport({ forceRefresh: true });
    expect(offlineReport.ollamaProcess?.status).toBe('RUNNING');
    expect(offlineReport.runtimeReachable).toBe(false);
    expect(offlineReport.overallStatus).toBe('OFFLINE');

    // Case B: API available while required model is missing
    const degradedHealthService = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        chatModel: 'qwen3:4b',
        embeddingModel: 'bge-m3:latest',
        healthCheckEnabled: true,
        healthCacheTtlMs: 0,
      },
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      {
        checkConnectivity: jest.fn().mockResolvedValue({
          providerId: 'ollama',
          providerType: 'ollama',
          connectivity: 'AVAILABLE',
          operationalStatus: 'OPERATIONAL',
          version: '0.5.7',
          checkedAt: new Date().toISOString(),
          lastSuccessfulCheckAt: new Date().toISOString(),
          lastFailedCheckAt: null,
          failureReason: null,
          errorCategory: null,
          durationMs: 6,
        }),
      },
      {
        discoverInstalledModels: jest.fn().mockResolvedValue({
          providerId: 'ollama',
          providerType: 'ollama',
          status: 'SUCCESS',
          models: [
            {
              name: 'bge-m3:latest',
              modelIdentifier: 'bge-m3:latest',
              tag: 'latest',
              digest: 'sha256:embed123',
              sizeBytes: 1_200_000_000,
              format: 'gguf',
              family: 'bert',
              parameterSize: '568M',
              quantizationLevel: 'F16',
              installed: true,
            },
          ],
          verifiedAt: new Date().toISOString(),
          errorCategory: null,
          errorCode: null,
          cached: false,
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
      undefined,
      processAdapter,
    );

    const missingModelReport = await degradedHealthService.getHealthReport({ forceRefresh: true });
    expect(missingModelReport.runtimeReachable).toBe(true);
    expect(missingModelReport.models.chat.isInstalled).toBe(false);
    expect(missingModelReport.overallStatus).toBe('DEGRADED');
  });

  it('6, 7, 8, 9, 10, 11, 13. classifies GPU OOM/model load pressure separately from timeout and keeps process vs device-wide metrics distinct', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const tracker = new InferenceHealthTrackerService(metrics);

    // 7. Loaded model GPU vs CPU vs HYBRID placement from /api/ps
    jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3:4b', model: 'qwen3:4b', size: 2000, size_vram: 2000 },
          { name: 'bge-m3:latest', model: 'bge-m3:latest', size: 1000, size_vram: 0 },
          { name: 'llama3.1:8b', model: 'llama3.1:8b', size: 4000, size_vram: 2000 },
        ],
      }),
    } as Response);
    const lifecycle = new OllamaModelLifecycleAdapter({
      enabled: true,
      healthCheckEnabled: true,
      ollamaBaseUrl: 'http://127.0.0.1:11434',
    });
    const inv = await lifecycle.inspectLoadedModels();
    expect(inv.loadedModels.map((m) => m.placement)).toEqual(['GPU', 'CPU', 'HYBRID']);

    // 6, 8. Model available but inference fails due to RESOURCE_EXHAUSTION (GPU OOM)
    tracker.recordExecution({
      role: 'LLM',
      provider: 'ollama',
      model: 'qwen3:4b',
      operation: 'generation',
      outcome: 'FAILURE',
      durationMs: 120,
      errorCategory: 'RESOURCE_EXHAUSTION',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    });

    // 9. Inference timeout does NOT increment ai_inference_resource_failures_total
    tracker.recordExecution({
      role: 'LLM',
      provider: 'ollama',
      model: 'qwen3:4b',
      operation: 'generation',
      outcome: 'TIMEOUT',
      durationMs: 30_000,
      errorCategory: 'INFERENCE_TIMEOUT',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    });

    const resFailures = metrics.getMetricSnapshot(
      AI_METRIC_NAMES.INFERENCE_RESOURCE_FAILURES_TOTAL,
    );
    expect(resFailures?.scalarSeries.reduce((s, p) => s + p.value, 0)).toBe(1);

    // 7. Memory pressure assessment
    const highPressureSnapshot: ResourceHealthSnapshot = {
      status: 'AVAILABLE',
      gpuStatus: 'AVAILABLE',
      gpuReason: null,
      gpus: [
        {
          deviceName: 'NVIDIA RTX 3060 Ti',
          utilizationPercent: 85,
          memoryUsedBytes: 7800 * 1024 * 1024,
          memoryTotalBytes: 8192 * 1024 * 1024,
          memoryUtilizationPercent: 95.21,
        },
      ],
      ollamaVramUsedBytes: 7500 * 1024 * 1024,
      system: {
        scope: 'HOST',
        hostMemoryTotalBytes: 16 * 1024 ** 3,
        hostMemoryAvailableBytes: 1 * 1024 ** 3,
        hostMemoryUsedBytes: 15 * 1024 ** 3,
        hostMemoryUtilizationPercent: 93.75,
        containerMemoryUsedBytes: null,
        containerMemoryLimitBytes: null,
        processRssBytes: 300 * 1024 ** 2,
        cpuLoadAverage1m: null,
        collectedAt: new Date().toISOString(),
      },
      collectedAt: new Date().toISOString(),
      cached: false,
    };
    const pressure = tracker.assessResourcePressure(highPressureSnapshot);
    expect(pressure).toEqual({ gpuMemoryPressure: true, systemMemoryPressure: true });

    // 10. Missing resource telemetry safely yields false
    expect(tracker.assessResourcePressure(null)).toEqual({
      gpuMemoryPressure: false,
      systemMemoryPressure: false,
    });

    // 11. Process metrics vs device-wide metrics remain distinct & bounded
    metrics.recordOllamaProcessTelemetry({
      status: 'RUNNING',
      reason: 'PROCESS_RUNNING',
      processCount: 1,
      memoryBytes: 500 * 1024 * 1024,
      cpuPercent: 10,
      restarted: false,
      collectedAt: new Date().toISOString(),
    });
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.OLLAMA_PROCESS_AVAILABLE)?.scalarSeries[0]?.value,
    ).toBe(1);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.OLLAMA_PROCESS_MEMORY_BYTES)?.scalarSeries[0]
        ?.value,
    ).toBe(500 * 1024 * 1024);

    // 13. AI-11.2 / AI-11.4 bounded label check
    for (const name of [
      AI_METRIC_NAMES.OLLAMA_PROCESS_AVAILABLE,
      AI_METRIC_NAMES.OLLAMA_PROCESS_MEMORY_BYTES,
      AI_METRIC_NAMES.INFERENCE_RESOURCE_PRESSURE,
      AI_METRIC_NAMES.INFERENCE_RESOURCE_FAILURES_TOTAL,
    ]) {
      const snap = metrics.getMetricSnapshot(name);
      for (const point of snap?.scalarSeries ?? []) {
        for (const key of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(key);
        }
      }
    }
  });
});
