import { AsyncLocalStorage } from 'async_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { IngestionBacklogSummary } from '@kinergy-platform/core';
import { AiMetricsRegistry, AiMetricSnapshot } from './ai-metrics-registry';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  AiMetricLabels,
  AiMetricName,
} from './ai-metrics.types';
import {
  DatabaseInfrastructureSnapshot,
  DockerInfrastructureSnapshot,
  OllamaProcessSnapshot,
  ResourceHealthSnapshot,
} from './resource-health.types';
import { ResourcePressureAssessment } from './resource-pressure.types';

export const AI_METRICS_SERVICE = Symbol('AiMetricsService');
export const AI_METRICS_EXPORTER = Symbol('AiMetricsExporter');

export interface AiMetricsExporterPort {
  onMetricRecorded?(metric: AiMetricName, value: number, labels: AiMetricLabels): void;
  exportSnapshot?(prometheusText: string): Promise<void> | void;
}

export interface AiMetricsServiceOptions {
  readonly enabled?: boolean;
  readonly maxSeriesPerMetric?: number;
  readonly environment?: string;
}

function resolveMetricsEnabledFromEnv(): boolean {
  if (process.env.OBSERVABILITY_ENABLED === 'false') return false;
  if (process.env.METRICS_ENABLED === 'false') return false;
  return true;
}

/**
 * Shared, best-effort AI metrics service for Kynergy.
 *
 * Design guarantees:
 * - Deterministic idempotent registration of all AI-11.2 metrics.
 * - Bounded in-memory Prometheus-compatible registry (zero external runtime DB or blocking export).
 * - Strict privacy & cardinality allowlist enforcement (zero tenant/user/document/prompt labels).
 * - Exporter failures are isolated without breaking AI execution or causing recursive logging.
 */
@Injectable()
export class AiMetricsService {
  private static readonly requestScopeStorage = new AsyncLocalStorage<boolean>();
  private readonly logger = new Logger(AiMetricsService.name);
  private readonly registry: AiMetricsRegistry;
  private readonly enabled: boolean;
  private readonly environment: string;
  private internalErrorCount = 0;
  private hasLoggedExporterWarning = false;

  constructor(
    @Optional()
    @Inject(AI_METRICS_EXPORTER)
    private readonly exporter?: AiMetricsExporterPort,
    @Optional()
    options?: AiMetricsServiceOptions,
  ) {
    this.enabled = options?.enabled ?? resolveMetricsEnabledFromEnv();
    const configuredEnvironment = options?.environment?.trim();
    this.environment =
      configuredEnvironment && configuredEnvironment.length > 0
        ? configuredEnvironment
        : (process.env.NODE_ENV ?? 'development');
    this.registry = new AiMetricsRegistry(options?.maxSeriesPerMetric);
    this.registerDefaultMetrics();
  }

  public registerDefaultMetrics(): void {
    for (const definition of Object.values(AI_METRIC_DEFINITIONS)) {
      this.registry.register(definition);
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isInsideRequestMetricsScope(): boolean {
    return Boolean(AiMetricsService.requestScopeStorage.getStore());
  }

  public runInRequestMetricsScope<T>(fn: () => T): T {
    return AiMetricsService.requestScopeStorage.run(true, fn);
  }

  public getInternalErrorCount(): number {
    return this.internalErrorCount;
  }

  public getRegistry(): AiMetricsRegistry {
    return this.registry;
  }

  public recordRequestStarted(labels: {
    operation: string;
    provider?: string;
    model?: string;
  }): void {
    this.safeExecute(() => {
      this.registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, {
        ...labels,
        status: 'STARTED',
      });
      this.notifyExporter(AI_METRIC_NAMES.REQUESTS_TOTAL, 1, { ...labels, status: 'STARTED' });
    });
  }

  public recordRequestCompleted(labels: {
    operation: string;
    provider?: string;
    model?: string;
    status: string;
    durationMs: number;
    environment?: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        status: labels.status,
        environment: labels.environment ?? this.environment,
      };
      this.registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, metricLabels);
      this.registry.observe(AI_METRIC_NAMES.REQUEST_DURATION_MS, labels.durationMs, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.REQUEST_DURATION_MS, labels.durationMs, metricLabels);
    });
  }

  public recordRequestFailed(labels: {
    operation: string;
    provider?: string;
    model?: string;
    status?: string;
    errorCategory: string;
    errorCode?: string;
    durationMs?: number;
    environment?: string;
  }): void {
    this.safeExecute(() => {
      const env = labels.environment ?? this.environment;
      const terminalStatus = labels.status ?? 'FAILED';
      const requestLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        status: terminalStatus,
        environment: env,
      };
      this.registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, requestLabels);

      const failLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        error_category: labels.errorCategory,
        error_code: labels.errorCode,
        environment: env,
      };
      this.registry.increment(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL, failLabels);

      if (labels.durationMs !== undefined) {
        this.registry.observe(
          AI_METRIC_NAMES.REQUEST_DURATION_MS,
          labels.durationMs,
          requestLabels,
        );
      }
      this.notifyExporter(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL, 1, failLabels);
    });
  }

  public recordRetrievalDuration(labels: {
    stage: string;
    strategy?: string;
    provider?: string;
    status: string;
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        stage: labels.stage,
        strategy: labels.strategy,
        provider: labels.provider,
        status: labels.status,
      };
      this.registry.observe(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS, labels.durationMs, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS, labels.durationMs, metricLabels);
    });
  }

  public recordRetrievedChunks(labels: { stage: string; strategy?: string; count: number }): void {
    this.safeExecute(() => {
      const metricLabels = {
        stage: labels.stage,
        strategy: labels.strategy,
        is_empty: labels.count === 0,
      };
      this.registry.observe(AI_METRIC_NAMES.RETRIEVED_CHUNKS, labels.count, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.RETRIEVED_CHUNKS, labels.count, metricLabels);
    });
  }

  public recordEmbeddingDuration(labels: {
    operation: string;
    provider?: string;
    model?: string;
    status: string;
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        status: labels.status,
      };
      this.registry.observe(AI_METRIC_NAMES.EMBEDDING_DURATION_MS, labels.durationMs, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.EMBEDDING_DURATION_MS, labels.durationMs, metricLabels);
    });
  }

  public recordGenerationDuration(labels: {
    operation: string;
    provider?: string;
    model?: string;
    status: string;
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        status: labels.status,
      };
      this.registry.observe(
        AI_METRIC_NAMES.GENERATION_DURATION_MS,
        labels.durationMs,
        metricLabels,
      );
      this.notifyExporter(AI_METRIC_NAMES.GENERATION_DURATION_MS, labels.durationMs, metricLabels);
    });
  }

  public recordTimeToFirstToken(labels: {
    provider?: string;
    model?: string;
    ttftMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: labels.provider,
        model: labels.model,
      };
      this.registry.observe(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS, labels.ttftMs, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS, labels.ttftMs, metricLabels);
    });
  }

  public recordStreamingDuration(labels: {
    provider?: string;
    model?: string;
    outcome:
      | 'COMPLETED'
      | 'PROVIDER_FAILED'
      | 'CLIENT_CANCELLED'
      | 'APP_CANCELLED'
      | 'INTERRUPTED'
      | 'TIMEOUT';
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: labels.provider,
        model: labels.model,
        outcome: labels.outcome,
      };
      this.registry.observe(AI_METRIC_NAMES.STREAMING_DURATION_MS, labels.durationMs, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.STREAMING_DURATION_MS, labels.durationMs, metricLabels);
    });
  }

  public recordTokenUsage(labels: {
    provider?: string;
    model?: string;
    operation?: string;
    outcome?: string;
    promptTokens?: number;
    completionTokens?: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: labels.provider,
        model: labels.model,
        ...(labels.operation !== undefined ? { operation: labels.operation } : {}),
        ...(labels.outcome !== undefined ? { outcome: labels.outcome } : {}),
      };
      if (
        typeof labels.promptTokens === 'number' &&
        Number.isFinite(labels.promptTokens) &&
        labels.promptTokens > 0
      ) {
        this.registry.increment(AI_METRIC_NAMES.PROMPT_TOKENS, metricLabels, labels.promptTokens);
        this.notifyExporter(AI_METRIC_NAMES.PROMPT_TOKENS, labels.promptTokens, metricLabels);
      }
      if (
        typeof labels.completionTokens === 'number' &&
        Number.isFinite(labels.completionTokens) &&
        labels.completionTokens > 0
      ) {
        this.registry.increment(
          AI_METRIC_NAMES.COMPLETION_TOKENS,
          metricLabels,
          labels.completionTokens,
        );
        this.notifyExporter(
          AI_METRIC_NAMES.COMPLETION_TOKENS,
          labels.completionTokens,
          metricLabels,
        );
      }
    });
  }

  public recordGenerationFailure(labels: {
    operation: string;
    provider?: string;
    model?: string;
    errorCategory: string;
    errorCode?: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        operation: labels.operation,
        provider: labels.provider,
        model: labels.model,
        error_category: labels.errorCategory,
        error_code: labels.errorCode,
      };
      this.registry.increment(AI_METRIC_NAMES.GENERATION_FAILURES, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.GENERATION_FAILURES, 1, metricLabels);
    });
  }

  public recordIngestionFailure(labels: {
    stage: string;
    errorCategory: string;
    errorCode?: string;
    isTerminal: boolean;
    environment?: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        stage: labels.stage,
        error_category: labels.errorCategory,
        error_code: labels.errorCode,
        is_terminal: labels.isTerminal,
        environment: labels.environment ?? this.environment,
      };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_FAILURES, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_FAILURES, 1, metricLabels);
    });
  }

  public recordIngestionValidationRejection(labels: {
    errorCategory: string;
    errorCode?: string;
    environment?: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        error_category: labels.errorCategory,
        error_code: labels.errorCode,
        environment: labels.environment ?? this.environment,
      };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS, 1, metricLabels);
    });
  }

  public recordIngestionJobEvent(
    outcome: 'ACCEPTED' | 'READY' | 'FAILED' | 'CANCELLED',
    durationMs?: number,
  ): void {
    this.safeExecute(() => {
      const labels = { outcome };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL, labels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL, 1, labels);

      if (durationMs !== undefined && outcome !== 'ACCEPTED') {
        this.registry.observe(AI_METRIC_NAMES.INGESTION_DURATION_MS, durationMs, labels);
        this.notifyExporter(AI_METRIC_NAMES.INGESTION_DURATION_MS, durationMs, labels);
      }
    });
  }

  public recordIngestionQueueWait(
    dispatchMode: 'IMMEDIATE' | 'RECOVERY_POLL',
    waitMs: number,
  ): void {
    this.safeExecute(() => {
      const labels = { dispatch_mode: dispatchMode };
      this.registry.observe(AI_METRIC_NAMES.INGESTION_QUEUE_WAIT_DURATION_MS, waitMs, labels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_QUEUE_WAIT_DURATION_MS, waitMs, labels);
    });
  }

  public recordDocumentIndexed(outcome: 'READY'): void {
    this.safeExecute(() => {
      const labels = { outcome };
      this.registry.increment(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL, labels);
      this.notifyExporter(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL, 1, labels);
    });
  }

  public recordIngestionStageDuration(params: {
    stage: string;
    outcome: 'SUCCESS' | 'FAILED' | 'EMPTY' | 'CANCELLED';
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const labels = { stage: params.stage, outcome: params.outcome };
      this.registry.observe(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS, params.durationMs, labels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS, params.durationMs, labels);
    });
  }

  public recordChunksPersisted(params: { format: string; count: number }): void {
    if (params.count <= 0) return;
    this.safeExecute(() => {
      const labels = { format: params.format };
      this.registry.increment(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL, labels, params.count);
      this.notifyExporter(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL, params.count, labels);
    });
  }

  public recordEmbeddingFailure(params: { provider: string; errorCategory: string }): void {
    this.safeExecute(() => {
      const labels = { provider: params.provider, error_category: params.errorCategory };
      this.registry.increment(AI_METRIC_NAMES.EMBEDDING_FAILURES, labels);
      this.notifyExporter(AI_METRIC_NAMES.EMBEDDING_FAILURES, 1, labels);
    });
  }

  public recordVectorsPersisted(params: { provider: string; count: number }): void {
    if (params.count <= 0) return;
    this.safeExecute(() => {
      const labels = { provider: params.provider };
      this.registry.increment(AI_METRIC_NAMES.VECTORS_PERSISTED_TOTAL, labels, params.count);
      this.notifyExporter(AI_METRIC_NAMES.VECTORS_PERSISTED_TOTAL, params.count, labels);
    });
  }

  public recordIngestionRetry(params: { stage: string; errorCategory: string }): void {
    this.safeExecute(() => {
      const labels = { stage: params.stage, error_category: params.errorCategory };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL, labels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL, 1, labels);
    });
  }

  public recordIngestionStageFailure(params: { stage: string; errorCategory: string }): void {
    this.safeExecute(() => {
      const labels = { stage: params.stage, error_category: params.errorCategory };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_STAGE_FAILURES_TOTAL, labels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_STAGE_FAILURES_TOTAL, 1, labels);
    });
  }

  /**
   * Reconciles point-in-time queue depth, job state gauges, oldest pending age,
   * and trailing-window completion count from authoritative backend state.
   */
  public recordIngestionBacklog(summary: IngestionBacklogSummary): void {
    this.safeExecute(() => {
      this.registry.setGauge(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH, summary.pendingUploaded, {
        status: 'UPLOADED',
      });
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH, summary.pendingUploaded, {
        status: 'UPLOADED',
      });

      this.registry.setGauge(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH, summary.retryPending, {
        status: 'RETRY_PENDING',
      });
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH, summary.retryPending, {
        status: 'RETRY_PENDING',
      });

      this.registry.setGauge(
        AI_METRIC_NAMES.INGESTION_OLDEST_PENDING_AGE_MS,
        Math.max(0, summary.oldestPendingAgeMs),
      );
      this.notifyExporter(
        AI_METRIC_NAMES.INGESTION_OLDEST_PENDING_AGE_MS,
        Math.max(0, summary.oldestPendingAgeMs),
        {},
      );

      const states: Array<[string, number]> = [
        ['PENDING', summary.pendingUploaded],
        ['RETRY_PENDING', summary.retryPending],
        ['RUNNING', summary.running],
        ['COMPLETED', summary.completed],
        ['FAILED', summary.terminalFailed],
        ['CANCELLED', summary.cancelled],
      ];
      for (const [state, count] of states) {
        this.registry.setGauge(AI_METRIC_NAMES.INGESTION_JOBS_STATE, count, { state });
        this.notifyExporter(AI_METRIC_NAMES.INGESTION_JOBS_STATE, count, { state });
      }

      this.registry.setGauge(AI_METRIC_NAMES.INGESTION_COMPLETED_WINDOW, summary.completedInWindow);
      this.notifyExporter(
        AI_METRIC_NAMES.INGESTION_COMPLETED_WINDOW,
        summary.completedInWindow,
        {},
      );
    });
  }

  public setProviderAvailability(labels: {
    provider: string;
    model?: string;
    role?: 'chat' | 'embedding' | 'reranker';
    available: boolean;
  }): void {
    this.safeExecute(() => {
      const value = labels.available ? 1 : 0;
      const metricLabels = {
        provider: labels.provider,
        model: labels.model,
        role: labels.role,
      };
      this.registry.setGauge(AI_METRIC_NAMES.PROVIDER_AVAILABILITY, value, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.PROVIDER_AVAILABILITY, value, metricLabels);
    });
  }

  public recordProviderHealthCheck(params: {
    provider: string;
    status: string;
    durationMs: number;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: params.provider,
        status: params.status,
      };
      this.registry.observe(
        AI_METRIC_NAMES.PROVIDER_HEALTH_CHECK_DURATION_MS,
        params.durationMs,
        metricLabels,
      );
      this.notifyExporter(
        AI_METRIC_NAMES.PROVIDER_HEALTH_CHECK_DURATION_MS,
        params.durationMs,
        metricLabels,
      );
    });
  }

  public recordProviderError(params: {
    provider: string;
    role: string;
    operation: string;
    errorCategory: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: params.provider,
        role: params.role,
        operation: params.operation,
        error_category: params.errorCategory,
      };
      this.registry.increment(AI_METRIC_NAMES.PROVIDER_ERRORS_TOTAL, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.PROVIDER_ERRORS_TOTAL, 1, metricLabels);
    });
  }

  public recordProviderTimeout(params: {
    provider: string;
    role: string;
    operation: string;
  }): void {
    this.safeExecute(() => {
      const metricLabels = {
        provider: params.provider,
        role: params.role,
        operation: params.operation,
      };
      this.registry.increment(AI_METRIC_NAMES.PROVIDER_TIMEOUTS_TOTAL, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.PROVIDER_TIMEOUTS_TOTAL, 1, metricLabels);
    });
  }

  public recordResourceTelemetry(snapshot: ResourceHealthSnapshot): void {
    this.safeExecute(() => {
      if (snapshot.system) {
        const scope = snapshot.system.scope;
        const usedBytes =
          scope === 'CONTAINER' && snapshot.system.containerMemoryUsedBytes !== null
            ? snapshot.system.containerMemoryUsedBytes
            : snapshot.system.hostMemoryUsedBytes;
        if (usedBytes !== null) {
          const labels = { scope };
          this.registry.setGauge(
            AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_USED_BYTES,
            usedBytes,
            labels,
          );
          this.notifyExporter(AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_USED_BYTES, usedBytes, labels);
        }
        if (snapshot.system.hostMemoryAvailableBytes !== null) {
          const labels = { scope };
          this.registry.setGauge(
            AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_AVAILABLE_BYTES,
            snapshot.system.hostMemoryAvailableBytes,
            labels,
          );
          this.notifyExporter(
            AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_AVAILABLE_BYTES,
            snapshot.system.hostMemoryAvailableBytes,
            labels,
          );
        }
      }

      if (snapshot.cpu?.status === 'AVAILABLE' && snapshot.cpu.utilizationPercent !== null) {
        const labels = { scope: snapshot.cpu.scope };
        this.registry.setGauge(
          AI_METRIC_NAMES.RESOURCE_CPU_UTILIZATION_PERCENT,
          snapshot.cpu.utilizationPercent,
          labels,
        );
        this.notifyExporter(
          AI_METRIC_NAMES.RESOURCE_CPU_UTILIZATION_PERCENT,
          snapshot.cpu.utilizationPercent,
          labels,
        );
      }

      if (snapshot.disks) {
        for (const disk of snapshot.disks) {
          if (disk.status !== 'AVAILABLE') continue;
          const labels = { mount_scope: disk.mountScope };
          if (disk.usedBytes !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_DISK_USED_BYTES,
              disk.usedBytes,
              labels,
            );
            this.notifyExporter(AI_METRIC_NAMES.RESOURCE_DISK_USED_BYTES, disk.usedBytes, labels);
          }
          if (disk.availableBytes !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_DISK_AVAILABLE_BYTES,
              disk.availableBytes,
              labels,
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_DISK_AVAILABLE_BYTES,
              disk.availableBytes,
              labels,
            );
          }
          if (disk.utilizationPercent !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_DISK_UTILIZATION_PERCENT,
              disk.utilizationPercent,
              labels,
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_DISK_UTILIZATION_PERCENT,
              disk.utilizationPercent,
              labels,
            );
          }
        }
      }

      if (snapshot.gpuStatus === 'AVAILABLE') {
        for (const gpu of snapshot.gpus) {
          const device = gpu.deviceName;
          if (gpu.utilizationPercent !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION,
              gpu.utilizationPercent,
              {
                device,
              },
            );
            this.notifyExporter(AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION, gpu.utilizationPercent, {
              device,
            });
          }
          if (gpu.memoryUsedBytes !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_USED_BYTES,
              gpu.memoryUsedBytes,
              { device },
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_USED_BYTES,
              gpu.memoryUsedBytes,
              { device },
            );
          }
          if (gpu.memoryTotalBytes !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_TOTAL_BYTES,
              gpu.memoryTotalBytes,
              { device },
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_TOTAL_BYTES,
              gpu.memoryTotalBytes,
              { device },
            );
          }
          if (gpu.memoryFreeBytes !== undefined && gpu.memoryFreeBytes !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_FREE_BYTES,
              gpu.memoryFreeBytes,
              { device },
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_FREE_BYTES,
              gpu.memoryFreeBytes,
              { device },
            );
          }
          if (gpu.temperatureCelsius !== undefined && gpu.temperatureCelsius !== null) {
            this.registry.setGauge(
              AI_METRIC_NAMES.RESOURCE_GPU_TEMPERATURE_CELSIUS,
              gpu.temperatureCelsius,
              { device },
            );
            this.notifyExporter(
              AI_METRIC_NAMES.RESOURCE_GPU_TEMPERATURE_CELSIUS,
              gpu.temperatureCelsius,
              { device },
            );
          }
        }
      }
    });
  }

  public recordOllamaProcessTelemetry(snapshot: OllamaProcessSnapshot): void {
    this.safeExecute(() => {
      if (snapshot.status === 'RUNNING' || snapshot.status === 'STOPPED') {
        const available = snapshot.status === 'RUNNING' ? 1 : 0;
        this.registry.setGauge(AI_METRIC_NAMES.OLLAMA_PROCESS_AVAILABLE, available);
        this.notifyExporter(AI_METRIC_NAMES.OLLAMA_PROCESS_AVAILABLE, available, {});
      }
      if (snapshot.status === 'RUNNING' && snapshot.memoryBytes !== null) {
        this.registry.setGauge(AI_METRIC_NAMES.OLLAMA_PROCESS_MEMORY_BYTES, snapshot.memoryBytes);
        this.notifyExporter(AI_METRIC_NAMES.OLLAMA_PROCESS_MEMORY_BYTES, snapshot.memoryBytes, {});
      }
    });
  }

  public recordInferenceResourcePressure(params: {
    pressureType: 'GPU_MEMORY' | 'SYSTEM_MEMORY';
    active: boolean;
  }): void {
    this.safeExecute(() => {
      const value = params.active ? 1 : 0;
      const labels = { pressure_type: params.pressureType };
      this.registry.setGauge(AI_METRIC_NAMES.INFERENCE_RESOURCE_PRESSURE, value, labels);
      this.notifyExporter(AI_METRIC_NAMES.INFERENCE_RESOURCE_PRESSURE, value, labels);
    });
  }

  public recordInferenceResourceFailure(params: { role: string; errorCategory: string }): void {
    this.safeExecute(() => {
      const labels = { role: params.role, error_category: params.errorCategory };
      this.registry.increment(AI_METRIC_NAMES.INFERENCE_RESOURCE_FAILURES_TOTAL, labels);
      this.notifyExporter(AI_METRIC_NAMES.INFERENCE_RESOURCE_FAILURES_TOTAL, 1, labels);
    });
  }

  public recordContextConstruction(params: {
    status: 'SUCCESS' | 'EMPTY' | 'TRUNCATED' | 'FAILED';
    tokenizerKind: 'bpe_adapter' | 'heuristic_estimate';
    durationMs: number;
    totalContextTokens?: number;
    characterCount?: number;
    includedChunkCount?: number;
    omittedChunkCount?: number;
  }): void {
    this.safeExecute(() => {
      this.registry.observe(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS, params.durationMs, {
        status: params.status,
        tokenizer_kind: params.tokenizerKind,
      });
      this.notifyExporter(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS, params.durationMs, {
        status: params.status,
        tokenizer_kind: params.tokenizerKind,
      });

      if (params.totalContextTokens !== undefined) {
        this.registry.observe(AI_METRIC_NAMES.CONTEXT_TOKENS, params.totalContextTokens, {
          status: params.status,
          tokenizer_kind: params.tokenizerKind,
        });
      }
      if (params.characterCount !== undefined) {
        this.registry.observe(AI_METRIC_NAMES.CONTEXT_CHARACTERS, params.characterCount, {
          status: params.status,
        });
      }
      if (params.includedChunkCount !== undefined) {
        this.registry.observe(AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS, params.includedChunkCount, {
          status: params.status,
        });
      }
      if (params.omittedChunkCount !== undefined) {
        this.registry.observe(AI_METRIC_NAMES.CONTEXT_OMITTED_CHUNKS, params.omittedChunkCount, {
          status: params.status,
        });
      }
    });
  }

  public recordDatabaseInfrastructureHealth(snapshot: DatabaseInfrastructureSnapshot): void {
    this.safeExecute(() => {
      const pg = snapshot.postgres;
      this.registry.setGauge(AI_METRIC_NAMES.DB_CONNECTIVITY, pg.reachable ? 1 : 0, {
        component: 'postgres',
      });

      if (pg.latencyMs !== null) {
        this.registry.observe(AI_METRIC_NAMES.DB_QUERY_DURATION_MS, pg.latencyMs, {
          probe: 'ping',
          status: pg.reachable ? 'SUCCESS' : 'FAILED',
        });
      }

      if (pg.activeConnections !== null) {
        this.registry.setGauge(AI_METRIC_NAMES.DB_CONNECTIONS_ACTIVE, pg.activeConnections, {
          state: 'active',
        });
      }
      if (pg.idleConnections !== null) {
        this.registry.setGauge(AI_METRIC_NAMES.DB_CONNECTIONS_ACTIVE, pg.idleConnections, {
          state: 'idle',
        });
      }
      if (pg.databaseSizeBytes !== null) {
        this.registry.setGauge(AI_METRIC_NAMES.DB_SIZE_BYTES, pg.databaseSizeBytes, {});
      }

      const vec = snapshot.pgvector;
      if (vec.status !== 'UNSUPPORTED' && vec.status !== 'UNKNOWN') {
        this.registry.setGauge(
          AI_METRIC_NAMES.PGVECTOR_AVAILABLE,
          vec.status === 'AVAILABLE' ? 1 : 0,
          {},
        );
      }
      if (vec.vectorQueryLatencyMs !== null) {
        this.registry.observe(AI_METRIC_NAMES.DB_QUERY_DURATION_MS, vec.vectorQueryLatencyMs, {
          probe: 'pgvector',
          status: vec.vectorQueryHealthy ? 'SUCCESS' : 'FAILED',
        });
      }
    });
  }

  public recordDockerInfrastructureHealth(snapshot: DockerInfrastructureSnapshot): void {
    this.safeExecute(() => {
      if (snapshot.status !== 'AVAILABLE') {
        return;
      }
      for (const svc of snapshot.services) {
        const isHealthy =
          svc.runningState === 'RUNNING' &&
          (svc.healthState === 'HEALTHY' || svc.healthState === 'NONE');
        this.registry.setGauge(AI_METRIC_NAMES.DOCKER_SERVICE_HEALTHY, isHealthy ? 1 : 0, {
          service: svc.service,
        });
      }
    });
  }

  public recordResourcePressureAssessment(assessment: ResourcePressureAssessment): void {
    this.safeExecute(() => {
      const levelMap: Record<string, number> = {
        UNKNOWN: -1,
        NORMAL: 0,
        ELEVATED: 1,
        CRITICAL: 2,
      };
      for (const dim of Object.values(assessment.dimensions)) {
        this.registry.setGauge(AI_METRIC_NAMES.RESOURCE_PRESSURE_LEVEL, levelMap[dim.level] ?? -1, {
          dimension: dim.dimension,
        });
      }
      for (const finding of assessment.bottlenecks) {
        this.registry.setGauge(AI_METRIC_NAMES.BOTTLENECK_FINDINGS, 1, {
          category: finding.category,
          confidence: finding.confidence,
        });
      }
    });
  }

  public getMetricSnapshot(name: AiMetricName): AiMetricSnapshot | undefined {
    return this.registry.getMetricSnapshot(name);
  }

  public renderPrometheusMetrics(): string {
    try {
      return this.registry.renderPrometheusText();
    } catch (err: unknown) {
      this.recordInternalError(err);
      return '';
    }
  }

  public reset(): void {
    this.registry.resetValues();
  }

  public recordSchedulingGraphExecution(params: {
    readonly graphId: string;
    readonly disposition: string;
    readonly status: string;
    readonly durationMs: number;
  }): void {
    this.safeExecute(() => {
      const labels: AiMetricLabels = {
        graph_id: params.graphId,
        disposition: params.disposition,
        status: params.status,
      };
      this.registry.increment(AI_METRIC_NAMES.SCHEDULING_GRAPH_EXECUTIONS_TOTAL, labels, 1);
      this.registry.observe(
        AI_METRIC_NAMES.SCHEDULING_GRAPH_DURATION_MS,
        Math.max(0, params.durationMs),
        labels,
      );
    });
  }

  public recordSchedulingIntentExtraction(params: {
    readonly intent: string;
    readonly outcome: string;
  }): void {
    this.safeExecute(() => {
      this.registry.increment(
        AI_METRIC_NAMES.SCHEDULING_INTENT_EXTRACTIONS_TOTAL,
        {
          intent: params.intent,
          outcome: params.outcome,
        },
        1,
      );
    });
  }

  public recordSchedulingClarification(params: { readonly reason: string }): void {
    this.safeExecute(() => {
      this.registry.increment(
        AI_METRIC_NAMES.SCHEDULING_CLARIFICATIONS_TOTAL,
        { reason: params.reason },
        1,
      );
    });
  }

  public recordSchedulingToolCall(params: {
    readonly toolName: string;
    readonly accessMode: 'READ_ONLY' | 'MUTATING';
    readonly outcome: string;
    readonly durationMs: number;
    readonly retries?: number;
  }): void {
    this.safeExecute(() => {
      const labels: AiMetricLabels = {
        tool_name: params.toolName,
        access_mode: params.accessMode,
        outcome: params.outcome,
      };
      this.registry.increment(AI_METRIC_NAMES.SCHEDULING_TOOL_CALLS_TOTAL, labels, 1);
      this.registry.observe(
        AI_METRIC_NAMES.SCHEDULING_TOOL_DURATION_MS,
        Math.max(0, params.durationMs),
        labels,
      );
      if (params.retries && params.retries > 0) {
        this.registry.increment(
          AI_METRIC_NAMES.SCHEDULING_TOOL_RETRIES_TOTAL,
          { tool_name: params.toolName },
          params.retries,
        );
      }
    });
  }

  public recordSchedulingOperation(params: {
    readonly operationType: 'BOOK' | 'RESCHEDULE' | 'CANCEL';
    readonly outcome: string;
    readonly durationMs: number;
  }): void {
    this.safeExecute(() => {
      const labels: AiMetricLabels = {
        operation_type: params.operationType,
        outcome: params.outcome,
      };
      this.registry.increment(AI_METRIC_NAMES.SCHEDULING_OPERATIONS_TOTAL, labels, 1);
      this.registry.observe(
        AI_METRIC_NAMES.SCHEDULING_OPERATION_DURATION_MS,
        Math.max(0, params.durationMs),
        labels,
      );
    });
  }

  public recordSchedulingSecurityEvent(params: {
    readonly boundary: string;
    readonly reasonCode: string;
  }): void {
    this.safeExecute(() => {
      this.registry.increment(
        AI_METRIC_NAMES.SCHEDULING_SECURITY_EVENTS_TOTAL,
        {
          boundary: params.boundary,
          reason_code: params.reasonCode,
        },
        1,
      );
    });
  }

  public recordLangSmithQueueState(params: {
    readonly depth: number;
    readonly queuedBytes: number;
  }): void {
    this.safeExecute(() => {
      this.registry.setGauge(AI_METRIC_NAMES.LANGSMITH_QUEUE_DEPTH, Math.max(0, params.depth), {});
      this.registry.setGauge(
        AI_METRIC_NAMES.LANGSMITH_QUEUE_BYTES,
        Math.max(0, params.queuedBytes),
        {},
      );
    });
  }

  public recordLangSmithDroppedEvent(
    reason:
      | 'QUEUE_FULL'
      | 'QUEUE_BYTES_FULL'
      | 'SHUTTING_DOWN'
      | 'SERIALIZATION_ERROR'
      | 'OVERSIZED_OR_INVALID',
  ): void {
    this.safeExecute(() => {
      this.registry.increment(AI_METRIC_NAMES.LANGSMITH_DROPPED_EVENTS_TOTAL, { reason }, 1);
    });
  }

  public recordLangSmithDelivery(outcome: 'SUCCESS' | 'FAILED'): void {
    this.safeExecute(() => {
      this.registry.increment(AI_METRIC_NAMES.LANGSMITH_DELIVERIES_TOTAL, { outcome }, 1);
    });
  }

  public recordLangSmithRetry(): void {
    this.safeExecute(() => {
      this.registry.increment(AI_METRIC_NAMES.LANGSMITH_RETRIES_TOTAL, {}, 1);
    });
  }

  private safeExecute(fn: () => void): void {
    if (!this.enabled) return;
    try {
      fn();
    } catch (err: unknown) {
      this.recordInternalError(err);
    }
  }

  private notifyExporter(metric: AiMetricName, value: number, labels: AiMetricLabels): void {
    if (!this.exporter?.onMetricRecorded) return;
    try {
      this.exporter.onMetricRecorded(metric, value, labels);
    } catch (err: unknown) {
      this.recordInternalError(err);
    }
  }

  private recordInternalError(err: unknown): void {
    this.internalErrorCount += 1;
    if (!this.hasLoggedExporterWarning) {
      this.hasLoggedExporterWarning = true;
      const safeReason = err instanceof Error ? err.name : 'UnknownMetricsError';
      this.logger.warn(`Metrics instrumentation degraded safely (${safeReason}).`);
    }
  }
}
