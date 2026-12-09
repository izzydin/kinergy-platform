import { AsyncLocalStorage } from 'async_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AiMetricsRegistry, AiMetricSnapshot } from './ai-metrics-registry';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  AiMetricLabels,
  AiMetricName,
} from './ai-metrics.types';

export const AI_METRICS_SERVICE = Symbol('AiMetricsService');
export const AI_METRICS_EXPORTER = Symbol('AiMetricsExporter');

export interface AiMetricsExporterPort {
  onMetricRecorded?(metric: AiMetricName, value: number, labels: AiMetricLabels): void;
  exportSnapshot?(prometheusText: string): Promise<void> | void;
}

export interface AiMetricsServiceOptions {
  readonly enabled?: boolean;
  readonly maxSeriesPerMetric?: number;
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
        environment: labels.environment ?? process.env.NODE_ENV ?? 'development',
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
      const env = labels.environment ?? process.env.NODE_ENV ?? 'development';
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
        environment: labels.environment ?? process.env.NODE_ENV ?? 'development',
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
        environment: labels.environment ?? process.env.NODE_ENV ?? 'development',
      };
      this.registry.increment(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS, metricLabels);
      this.notifyExporter(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS, 1, metricLabels);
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
