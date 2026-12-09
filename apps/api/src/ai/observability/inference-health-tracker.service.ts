import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_METRICS_SERVICE, AiMetricsService } from './ai-metrics.service';
import {
  InferenceErrorCategory,
  InferenceExecutionRecord,
  InferenceHealthSnapshot,
  InferenceRole,
} from './inference-health.types';
import { ResourceHealthSnapshot } from './resource-health.types';

/**
 * Tracks passive inference execution outcomes for LLM and embedding roles
 * without conflating inference failures with provider API reachability.
 */
@Injectable()
export class InferenceHealthTrackerService {
  private readonly snapshots = new Map<InferenceRole, InferenceHealthSnapshot>();

  constructor(
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public recordExecution(record: InferenceExecutionRecord): void {
    const prev = this.snapshots.get(record.role);
    const totalExecutions = (prev?.totalExecutions ?? 0) + 1;

    if (record.outcome === 'CANCELLED') {
      this.snapshots.set(record.role, {
        role: record.role,
        provider: record.provider,
        model: record.model,
        status: prev?.status ?? 'UNKNOWN',
        lastErrorCategory: 'CANCELLED',
        lastDurationMs: record.durationMs,
        lastLoadDurationMs: record.loadDurationMs ?? prev?.lastLoadDurationMs ?? null,
        lastOutcomeAt: record.endedAt,
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        totalExecutions,
        totalFailures: prev?.totalFailures ?? 0,
      });
      return;
    }

    if (record.outcome === 'SUCCESS') {
      this.snapshots.set(record.role, {
        role: record.role,
        provider: record.provider,
        model: record.model,
        status: 'SUCCESS',
        lastErrorCategory: null,
        lastDurationMs: record.durationMs,
        lastLoadDurationMs: record.loadDurationMs ?? prev?.lastLoadDurationMs ?? null,
        lastOutcomeAt: record.endedAt,
        consecutiveFailures: 0,
        totalExecutions,
        totalFailures: prev?.totalFailures ?? 0,
      });
      return;
    }

    const nextFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const totalFailures = (prev?.totalFailures ?? 0) + 1;
    this.snapshots.set(record.role, {
      role: record.role,
      provider: record.provider,
      model: record.model,
      status: record.outcome === 'TIMEOUT' ? 'TIMEOUT' : 'FAILURE',
      lastErrorCategory: record.errorCategory ?? 'UNKNOWN_PROVIDER_ERROR',
      lastDurationMs: record.durationMs,
      lastLoadDurationMs: record.loadDurationMs ?? prev?.lastLoadDurationMs ?? null,
      lastOutcomeAt: record.endedAt,
      consecutiveFailures: nextFailures,
      totalExecutions,
      totalFailures,
    });

    this.metricsService?.recordProviderError({
      provider: record.provider,
      role: record.role,
      operation: record.operation,
      errorCategory: record.errorCategory ?? 'UNKNOWN_PROVIDER_ERROR',
    });
    if (record.outcome === 'TIMEOUT') {
      this.metricsService?.recordProviderTimeout({
        provider: record.provider,
        role: record.role,
        operation: record.operation,
      });
    }
    if (
      record.errorCategory === 'RESOURCE_EXHAUSTION' ||
      record.errorCategory === 'MODEL_LOAD_FAILURE'
    ) {
      this.metricsService?.recordInferenceResourceFailure({
        role: record.role,
        errorCategory: record.errorCategory,
      });
    }
  }

  /**
   * Evaluates GPU and system/container memory pressure from a resource snapshot
   * without inferring memory exhaustion solely from slow inference latency.
   */
  public assessResourcePressure(resourceHealth?: ResourceHealthSnapshot | null): {
    readonly gpuMemoryPressure: boolean;
    readonly systemMemoryPressure: boolean;
  } {
    if (!resourceHealth) {
      return { gpuMemoryPressure: false, systemMemoryPressure: false };
    }

    const gpuMemoryPressure =
      resourceHealth.gpuStatus === 'AVAILABLE' &&
      resourceHealth.gpus.some(
        (g) => g.memoryUtilizationPercent !== null && g.memoryUtilizationPercent >= 90,
      );

    const sys = resourceHealth.system;
    const memPct =
      sys?.scope === 'CONTAINER'
        ? (sys.containerMemoryUtilizationPercent ?? null)
        : (sys?.hostMemoryUtilizationPercent ?? null);
    const systemMemoryPressure = memPct !== null && memPct >= 90;

    this.metricsService?.recordInferenceResourcePressure({
      pressureType: 'GPU_MEMORY',
      active: gpuMemoryPressure,
    });
    this.metricsService?.recordInferenceResourcePressure({
      pressureType: 'SYSTEM_MEMORY',
      active: systemMemoryPressure,
    });

    return { gpuMemoryPressure, systemMemoryPressure };
  }

  public getSnapshot(
    role: InferenceRole,
    provider: string,
    model: string,
  ): InferenceHealthSnapshot {
    const existing = this.snapshots.get(role);
    if (existing) {
      return existing;
    }
    return {
      role,
      provider,
      model,
      status: 'UNKNOWN',
      lastErrorCategory: null,
      lastDurationMs: null,
      lastLoadDurationMs: null,
      lastOutcomeAt: null,
      consecutiveFailures: 0,
      totalExecutions: 0,
      totalFailures: 0,
    };
  }
}

export function classifyOllamaInferenceError(params: {
  readonly httpStatus?: number;
  readonly bodyText?: string;
  readonly error?: unknown;
  readonly isCancelled?: boolean;
}): InferenceErrorCategory {
  if (params.isCancelled) {
    return 'CANCELLED';
  }

  const body = (params.bodyText ?? '').toLowerCase();
  if (
    body.includes('model') &&
    (body.includes('not found') || body.includes('pull') || body.includes('does not exist'))
  ) {
    return 'MODEL_NOT_FOUND';
  }
  if (
    body.includes('load') &&
    (body.includes('failed') || body.includes('unable') || body.includes('cannot'))
  ) {
    return 'MODEL_LOAD_FAILURE';
  }
  if (
    params.httpStatus === 429 ||
    params.httpStatus === 507 ||
    body.includes('out of memory') ||
    body.includes('insufficient memory') ||
    body.includes('vram')
  ) {
    return 'RESOURCE_EXHAUSTION';
  }
  if (params.httpStatus === 404) {
    return 'MODEL_NOT_FOUND';
  }
  if (params.httpStatus !== undefined && params.httpStatus >= 400) {
    return 'INFERENCE_EXECUTION_FAILURE';
  }

  const errObj = params.error as {
    name?: string;
    code?: string;
    message?: string;
    cause?: { code?: string; message?: string };
  };
  const code = (errObj?.cause?.code ?? errObj?.code ?? '').toUpperCase();
  const name = (errObj?.name ?? '').toUpperCase();
  const msg = `${errObj?.message ?? ''} ${errObj?.cause?.message ?? ''}`.toLowerCase();

  if (name === 'GENERATIONCANCELLEDEXCEPTION' || msg.includes('cancelled')) {
    return 'CANCELLED';
  }
  if (name === 'MODELNOTFOUNDEXCEPTION') {
    return 'MODEL_NOT_FOUND';
  }
  if (name === 'RESOURCEEXHAUSTEDEXCEPTION') {
    return 'RESOURCE_EXHAUSTION';
  }
  if (
    name === 'EMBEDDINGDIMENSIONMISMATCHEXCEPTION' ||
    msg.includes('invalid vector') ||
    msg.includes('malformed')
  ) {
    return 'INVALID_PROVIDER_RESPONSE';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    msg.includes('econnrefused') ||
    msg.includes('fetch failed')
  ) {
    return 'CONNECTION_FAILURE';
  }
  if (
    name === 'PROVIDERTIMEOUTEXCEPTION' ||
    name === 'TIMEOUTERROR' ||
    name === 'ABORTERROR' ||
    code === 'ETIMEDOUT' ||
    msg.includes('timed out')
  ) {
    return 'INFERENCE_TIMEOUT';
  }
  if (name.includes('UNAVAILABLE')) {
    return 'PROVIDER_UNAVAILABLE';
  }
  if (name.includes('GENERATION') || name.includes('EMBEDDING')) {
    return 'INFERENCE_EXECUTION_FAILURE';
  }
  return 'UNKNOWN_PROVIDER_ERROR';
}
