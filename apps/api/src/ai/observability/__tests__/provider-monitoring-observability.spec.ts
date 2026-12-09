import { MockEmbeddingAdapter } from '../../adapters/mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../adapters/mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { AiMetricsService } from '../ai-metrics.service';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  PROHIBITED_METRIC_LABELS,
} from '../ai-metrics.types';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import { InferenceHealthTrackerService } from '../inference-health-tracker.service';
import { IModelInventoryPort } from '../model-health.types';
import { IProviderHealthCheckerPort } from '../provider-health.types';
import { IModelLifecyclePort, IResourceTelemetryPort } from '../resource-health.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { TraceContext } from '../trace-context';

function createDeps() {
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
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OPERATIONAL',
    }),
  };

  const modelInventoryPort: jest.Mocked<IModelInventoryPort> = {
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

  const lifecyclePort: IModelLifecyclePort = {
    inspectLoadedModels: jest.fn().mockResolvedValue({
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
    }),
  };

  const resourcePort: IResourceTelemetryPort = {
    collectResources: jest.fn().mockResolvedValue({
      status: 'AVAILABLE',
      gpuStatus: 'AVAILABLE',
      gpuReason: null,
      gpus: [
        {
          deviceName: 'NVIDIA RTX 4090',
          utilizationPercent: 35,
          memoryUsedBytes: 4_000_000_000,
          memoryTotalBytes: 24_000_000_000,
          memoryUtilizationPercent: 16.67,
        },
      ],
      ollamaVramUsedBytes: 4_200_000_000,
      system: {
        scope: 'CONTAINER',
        hostMemoryTotalBytes: 32_000_000_000,
        hostMemoryAvailableBytes: 16_000_000_000,
        hostMemoryUsedBytes: 16_000_000_000,
        containerMemoryUsedBytes: 512_000_000,
        containerMemoryLimitBytes: 8_000_000_000,
        processRssBytes: 140_000_000,
        cpuLoadAverage1m: 0.4,
        collectedAt: new Date().toISOString(),
      },
      collectedAt: new Date().toISOString(),
      cached: false,
    }),
  };

  return {
    llmProvider,
    embeddingProvider,
    providerHealthChecker,
    modelInventoryPort,
    lifecyclePort,
    resourcePort,
  };
}

describe('AI-11.4.8 — Provider Monitoring Observability Integration', () => {
  it('1. updates ai_provider_availability gauges accurately for healthy and offline states', async () => {
    const deps = createDeps();
    const metrics = new AiMetricsService();
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      metrics,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });
    const snapUp = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snapUp?.scalarSeries.every((s) => s.value === 1)).toBe(true);

    deps.providerHealthChecker.checkConnectivity.mockResolvedValueOnce({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      connectivity: 'UNAVAILABLE',
      providerVersion: null,
      lastSuccessfulCheckAt: null,
      lastFailedCheckAt: new Date().toISOString(),
      errorCategory: 'PROVIDER_UNAVAILABLE',
      errorCode: 'PROVIDER_CONNECTION_REFUSED',
      failureReason: 'CONNECTION_REFUSED',
      checkDurationMs: 5,
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OFFLINE',
    });

    await service.getHealthReport({ forceRefresh: true });
    const snapDown = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snapDown?.scalarSeries.every((s) => s.value === 0)).toBe(true);
  });

  it('2 & 3. increments ai_provider_errors_total and ai_provider_timeouts_total on failures and timeouts', async () => {
    const deps = createDeps();
    const metrics = new AiMetricsService();
    const tracker = new InferenceHealthTrackerService(metrics);

    tracker.recordExecution({
      provider: 'ollama',
      model: 'llama3.1:8b',
      role: 'LLM',
      operation: 'llm.generate',
      startedAt: new Date(Date.now() - 200).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 200,
      outcome: 'TIMEOUT',
      errorCategory: 'INFERENCE_TIMEOUT',
    });

    deps.providerHealthChecker.checkConnectivity.mockResolvedValueOnce({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      connectivity: 'UNAVAILABLE',
      providerVersion: null,
      lastSuccessfulCheckAt: null,
      lastFailedCheckAt: new Date().toISOString(),
      errorCategory: 'PROVIDER_REQUEST_TIMEOUT',
      errorCode: 'PROVIDER_TIMEOUT',
      failureReason: 'REQUEST_TIMEOUT',
      checkDurationMs: 3000,
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OFFLINE',
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      metrics,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      tracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });

    const errorSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_ERRORS_TOTAL);
    const timeoutSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_TIMEOUTS_TOTAL);

    expect(errorSnap?.scalarSeries.reduce((sum, s) => sum + s.value, 0)).toBe(2);
    expect(timeoutSnap?.scalarSeries.reduce((sum, s) => sum + s.value, 0)).toBe(2);
  });

  it('4. distinguishes chat/LLM and embedding roles across availability metrics and transition logs', async () => {
    const deps = createDeps();
    const metrics = new AiMetricsService();
    const logger = new StructuredAiLoggerService();
    const emitSpy = jest.spyOn(logger, 'emit');

    // Embedding model missing while LLM model is installed
    deps.modelInventoryPort.discoverInstalledModels.mockResolvedValueOnce({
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
      ],
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      logger,
      metrics,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });

    const avail = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    const chatSeries = avail?.scalarSeries.find((s) => s.labels.role === 'chat');
    const embedSeries = avail?.scalarSeries.find((s) => s.labels.role === 'embedding');
    expect(chatSeries?.value).toBe(1);
    expect(embedSeries?.value).toBe(0);

    const modelTransitions = emitSpy.mock.calls
      .map((c) => c[0])
      .filter((e) => e.event === 'ai.model.availability_transition');
    expect(modelTransitions).toHaveLength(2);
  });

  it('5 & 6. records resource metrics in bytes/percent and omits fake GPU gauges when UNSUPPORTED', async () => {
    const deps = createDeps();
    const metrics = new AiMetricsService();

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      metrics,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });

    const gpuUtil = metrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION);
    const gpuMemUsed = metrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_USED_BYTES);
    const sysMemUsed = metrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_USED_BYTES);

    expect(gpuUtil?.scalarSeries[0]?.value).toBe(35);
    expect(gpuMemUsed?.scalarSeries[0]?.value).toBe(4_000_000_000);
    expect(sysMemUsed?.scalarSeries[0]?.labels.scope).toBe('CONTAINER');
    expect(sysMemUsed?.scalarSeries[0]?.value).toBe(512_000_000);

    // Unsupported GPU telemetry should not emit new GPU series on a fresh registry
    const freshMetrics = new AiMetricsService();
    freshMetrics.recordResourceTelemetry({
      status: 'AVAILABLE',
      gpuStatus: 'UNSUPPORTED',
      gpuReason: 'NVIDIA_SMI_NOT_AVAILABLE',
      gpus: [],
      ollamaVramUsedBytes: null,
      system: null,
      collectedAt: new Date().toISOString(),
      cached: false,
    });
    expect(
      freshMetrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION)?.scalarSeries,
    ).toHaveLength(0);
  });

  it('7. enforces bounded label cardinality and rejects prohibited labels', () => {
    for (const def of Object.values(AI_METRIC_DEFINITIONS)) {
      for (const label of def.allowedLabels) {
        expect(PROHIBITED_METRIC_LABELS.has(label)).toBe(false);
      }
    }

    const metrics = new AiMetricsService();
    metrics.getRegistry().increment(AI_METRIC_NAMES.PROVIDER_ERRORS_TOTAL, {
      provider: 'ollama',
      role: 'LLM',
      operation: 'llm.generate',
      error_category: 'INFERENCE_TIMEOUT',
      userId: 'usr-123',
      correlationId: 'corr-123',
      rawError: 'secret stack',
    });

    const snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_ERRORS_TOTAL);
    expect(snap?.scalarSeries[0]?.labels).toEqual({
      provider: 'ollama',
      role: 'LLM',
      operation: 'llm.generate',
      error_category: 'INFERENCE_TIMEOUT',
    });
  });

  it('8. emits health transition logs only when state changes, avoiding repetitive polling noise', async () => {
    const deps = createDeps();
    const logger = new StructuredAiLoggerService();
    const emitSpy = jest.spyOn(logger, 'emit');

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      logger,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });
    await service.getHealthReport({ forceRefresh: true });
    await service.getHealthReport({ forceRefresh: true });

    const healthTransitions = emitSpy.mock.calls
      .map((c) => c[0])
      .filter((e) => e.event === 'ai.provider.health_transition');
    expect(healthTransitions).toHaveLength(1);
  });

  it('9. creates model_inventory and resource_telemetry spans and isolates background context', async () => {
    const deps = createDeps();
    const capturedSpans: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          capturedSpans.push(span);
        },
      },
      { enabled: true },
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
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      tracing,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });

    const spanNames = capturedSpans.map((s) => s.name);
    expect(spanNames).toContain('ai.provider.availability_check');
    expect(spanNames).toContain('ai.provider.model_inventory');
    expect(spanNames).toContain('ai.provider.resource_telemetry');

    // Background execution without HTTP request context creates a standalone trace (no parentSpanId)
    expect(TraceContext.current()).toBeNull();
    const rootSpan = capturedSpans.find((s) => s.name === 'ai.provider.availability_check');
    expect(rootSpan?.parentSpanId).toBeUndefined();
  });

  it('10. isolates metrics and tracing exporter failures without breaking health checks or inference tracking', async () => {
    const deps = createDeps();
    const failingMetrics = new AiMetricsService({
      onMetricRecorded: () => {
        throw new Error('Prometheus push failed');
      },
    });
    const failingTracing = new AiTracingService(
      {
        exportSpan: () => {
          throw new Error('OTLP exporter down');
        },
      },
      { enabled: true },
    );
    const tracker = new InferenceHealthTrackerService(failingMetrics);

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      failingMetrics,
      failingTracing,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      tracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const report = await service.getHealthReport({ forceRefresh: true });
    expect(report.overallStatus).toBe('OPERATIONAL');
    expect(failingMetrics.getInternalErrorCount()).toBeGreaterThan(0);

    expect(() =>
      tracker.recordExecution({
        provider: 'ollama',
        model: 'llama3.1:8b',
        role: 'LLM',
        operation: 'llm.generate',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: 10,
        outcome: 'FAILURE',
        errorCategory: 'INFERENCE_EXECUTION_FAILURE',
      }),
    ).not.toThrow();
  });

  it('11. never leaks sensitive URLs, credentials, or prompts into metrics, logs, or spans', async () => {
    const deps = createDeps();
    const metrics = new AiMetricsService();
    const capturedSpans: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          capturedSpans.push(span);
        },
      },
      { enabled: true },
    );
    const logger = new StructuredAiLoggerService();
    const emitSpy = jest.spyOn(logger, 'emit');

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        ollamaBaseUrl: 'http://secret-token-host:11434',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      logger,
      metrics,
      tracing,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      undefined,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    await service.getHealthReport({ forceRefresh: true });

    const serializedLogs = JSON.stringify(emitSpy.mock.calls);
    const serializedSpans = JSON.stringify(capturedSpans);
    const prometheusText = metrics.renderPrometheusMetrics();

    expect(serializedLogs).not.toContain('secret-token-host');
    expect(serializedSpans).not.toContain('secret-token-host');
    expect(prometheusText).not.toContain('secret-token-host');
  });

  it('12. registers unique metric names with zero duplication against AI-11.2', () => {
    const names = Object.values(AI_METRIC_NAMES);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n === 'ai_provider_availability')).toHaveLength(1);
  });
});
