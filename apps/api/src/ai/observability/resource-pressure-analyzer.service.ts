import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_METRICS_SERVICE, AiMetricsService } from './ai-metrics.service';
import {
  BottleneckFinding,
  DimensionPressureState,
  PressureDimensionName,
  PressureLevel,
  ResourcePressureAssessment,
  ResourcePressureInput,
  ResourcePressureThresholds,
  ThresholdPair,
} from './resource-pressure.types';
import { STRUCTURED_AI_LOGGER, StructuredAiLoggerService } from './structured-ai-logger.service';

export const RESOURCE_PRESSURE_THRESHOLDS = Symbol('ResourcePressureThresholds');

function envNumber(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function resolveDefaultPressureThresholds(): ResourcePressureThresholds {
  return {
    gpuMemory: {
      elevatedPercent: envNumber('AI_PRESSURE_GPU_MEM_ELEVATED_PCT', 80),
      criticalPercent: envNumber('AI_PRESSURE_GPU_MEM_CRITICAL_PCT', 92),
    },
    gpuUtilization: {
      elevatedPercent: envNumber('AI_PRESSURE_GPU_UTIL_ELEVATED_PCT', 85),
      criticalPercent: envNumber('AI_PRESSURE_GPU_UTIL_CRITICAL_PCT', 95),
    },
    systemMemory: {
      elevatedPercent: envNumber('AI_PRESSURE_SYS_MEM_ELEVATED_PCT', 80),
      criticalPercent: envNumber('AI_PRESSURE_SYS_MEM_CRITICAL_PCT', 90),
    },
    containerMemory: {
      elevatedPercent: envNumber('AI_PRESSURE_CONTAINER_MEM_ELEVATED_PCT', 80),
      criticalPercent: envNumber('AI_PRESSURE_CONTAINER_MEM_CRITICAL_PCT', 90),
    },
    cpu: {
      elevatedPercent: envNumber('AI_PRESSURE_CPU_ELEVATED_PCT', 80),
      criticalPercent: envNumber('AI_PRESSURE_CPU_CRITICAL_PCT', 92),
    },
    disk: {
      elevatedPercent: envNumber('AI_PRESSURE_DISK_ELEVATED_PCT', 80),
      criticalPercent: envNumber('AI_PRESSURE_DISK_CRITICAL_PCT', 90),
    },
    databasePool: {
      elevatedPercent: envNumber('AI_PRESSURE_DB_POOL_ELEVATED_PCT', 75),
      criticalPercent: envNumber('AI_PRESSURE_DB_POOL_CRITICAL_PCT', 90),
    },
    hysteresisPercent: envNumber('AI_PRESSURE_HYSTERESIS_PCT', 5),
    minGpuFreeBytesCritical: envNumber('AI_PRESSURE_GPU_MIN_FREE_BYTES', 512 * 1024 * 1024),
    slowInferenceMs: envNumber('AI_BOTTLENECK_SLOW_INFERENCE_MS', 5_000),
    slowTtftMs: envNumber('AI_BOTTLENECK_SLOW_TTFT_MS', 1_500),
    slowEmbeddingMs: envNumber('AI_BOTTLENECK_SLOW_EMBEDDING_MS', 1_500),
    slowDatabasePingMs: envNumber('AI_BOTTLENECK_SLOW_DB_PING_MS', 250),
    slowVectorQueryMs: envNumber('AI_BOTTLENECK_SLOW_VECTOR_MS', 500),
    slowIngestionQueueWaitMs: envNumber('AI_BOTTLENECK_SLOW_INGESTION_QUEUE_MS', 30_000),
    slowIngestionStageMs: envNumber('AI_BOTTLENECK_SLOW_INGESTION_STAGE_MS', 10_000),
  };
}

@Injectable()
export class ResourcePressureAnalyzerService {
  private readonly thresholds: ResourcePressureThresholds;
  private readonly previousDimensions = new Map<PressureDimensionName, PressureLevel>();
  private previousOverallPressure: PressureLevel = 'UNKNOWN';

  constructor(
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    private readonly structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
    @Optional()
    @Inject(RESOURCE_PRESSURE_THRESHOLDS)
    thresholdsOverride?: Partial<ResourcePressureThresholds>,
  ) {
    const defaults = resolveDefaultPressureThresholds();
    this.thresholds = {
      ...defaults,
      ...thresholdsOverride,
      gpuMemory: { ...defaults.gpuMemory, ...thresholdsOverride?.gpuMemory },
      gpuUtilization: { ...defaults.gpuUtilization, ...thresholdsOverride?.gpuUtilization },
      systemMemory: { ...defaults.systemMemory, ...thresholdsOverride?.systemMemory },
      containerMemory: { ...defaults.containerMemory, ...thresholdsOverride?.containerMemory },
      cpu: { ...defaults.cpu, ...thresholdsOverride?.cpu },
      disk: { ...defaults.disk, ...thresholdsOverride?.disk },
      databasePool: { ...defaults.databasePool, ...thresholdsOverride?.databasePool },
    };
  }

  public getThresholds(): ResourcePressureThresholds {
    return this.thresholds;
  }

  public analyze(input: ResourcePressureInput): ResourcePressureAssessment {
    const assessedAt = new Date().toISOString();

    const dimensions: Record<PressureDimensionName, DimensionPressureState> = {
      gpuMemory: this.evaluateGpuMemory(input),
      gpuUtilization: this.evaluateGpuUtilization(input),
      systemMemory: this.evaluateSystemMemory(input),
      containerMemory: this.evaluateContainerMemory(input),
      cpu: this.evaluateCpu(input),
      disk: this.evaluateDisk(input),
      databasePool: this.evaluateDatabasePool(input),
    };

    const overallPressure = this.computeOverallPressure(dimensions);
    const bottlenecks = this.detectBottlenecks(input, dimensions);

    const assessment: ResourcePressureAssessment = {
      overallPressure,
      dimensions,
      bottlenecks,
      assessedAt,
    };

    this.emitTransitionEventsIfChanged(assessment);
    this.metricsService?.recordResourcePressureAssessment(assessment);

    return assessment;
  }

  private evaluateGpuMemory(input: ResourcePressureInput): DimensionPressureState {
    const rh = input.resourceHealth;
    if (!rh || rh.gpuStatus !== 'AVAILABLE' || rh.gpus.length === 0) {
      return this.applyHysteresis(
        'gpuMemory',
        null,
        this.thresholds.gpuMemory,
        rh?.gpuReason ?? 'GPU_TELEMETRY_UNAVAILABLE',
      );
    }

    const maxMemPct = Math.max(...rh.gpus.map((g) => g.memoryUtilizationPercent ?? -1));
    const minFreeBytes = Math.min(
      ...rh.gpus.map((g) => g.memoryFreeBytes ?? Number.MAX_SAFE_INTEGER),
    );
    const pct = maxMemPct >= 0 ? maxMemPct : null;

    if (
      pct !== null &&
      minFreeBytes !== Number.MAX_SAFE_INTEGER &&
      minFreeBytes <= this.thresholds.minGpuFreeBytesCritical &&
      pct >= this.thresholds.gpuMemory.elevatedPercent
    ) {
      const prev = this.previousDimensions.get('gpuMemory') ?? 'UNKNOWN';
      this.previousDimensions.set('gpuMemory', 'CRITICAL');
      return {
        dimension: 'gpuMemory',
        level: 'CRITICAL',
        utilizationPercent: pct,
        reason: prev === 'CRITICAL' ? 'LOW_GPU_FREE_MEMORY' : 'LOW_GPU_FREE_MEMORY',
      };
    }

    return this.applyHysteresis('gpuMemory', pct, this.thresholds.gpuMemory, null);
  }

  private evaluateGpuUtilization(input: ResourcePressureInput): DimensionPressureState {
    const rh = input.resourceHealth;
    if (!rh || rh.gpuStatus !== 'AVAILABLE' || rh.gpus.length === 0) {
      return this.applyHysteresis(
        'gpuUtilization',
        null,
        this.thresholds.gpuUtilization,
        rh?.gpuReason ?? 'GPU_TELEMETRY_UNAVAILABLE',
      );
    }
    const maxUtil = Math.max(...rh.gpus.map((g) => g.utilizationPercent ?? -1));
    return this.applyHysteresis(
      'gpuUtilization',
      maxUtil >= 0 ? maxUtil : null,
      this.thresholds.gpuUtilization,
      null,
    );
  }

  private evaluateSystemMemory(input: ResourcePressureInput): DimensionPressureState {
    const sys = input.resourceHealth?.system;
    if (!sys) {
      return this.applyHysteresis(
        'systemMemory',
        null,
        this.thresholds.systemMemory,
        'SYSTEM_TELEMETRY_UNAVAILABLE',
      );
    }
    const pct = sys.hostMemoryUtilizationPercent ?? null;
    return this.applyHysteresis(
      'systemMemory',
      pct,
      this.thresholds.systemMemory,
      pct === null ? 'MEMORY_TELEMETRY_UNAVAILABLE' : null,
    );
  }

  private evaluateContainerMemory(input: ResourcePressureInput): DimensionPressureState {
    const cgroupPct = input.resourceHealth?.system?.containerMemoryUtilizationPercent ?? null;
    if (cgroupPct !== null) {
      return this.applyHysteresis(
        'containerMemory',
        cgroupPct,
        this.thresholds.containerMemory,
        null,
      );
    }

    const dockerServices = input.dockerHealth?.services ?? [];
    const dockerPcts = dockerServices
      .filter(
        (s) => s.memoryUsedBytes !== null && s.memoryLimitBytes !== null && s.memoryLimitBytes > 0,
      )
      .map((s) =>
        Number((((s.memoryUsedBytes as number) / (s.memoryLimitBytes as number)) * 100).toFixed(2)),
      );

    if (dockerPcts.length > 0) {
      return this.applyHysteresis(
        'containerMemory',
        Math.max(...dockerPcts),
        this.thresholds.containerMemory,
        null,
      );
    }

    return this.applyHysteresis(
      'containerMemory',
      null,
      this.thresholds.containerMemory,
      'CONTAINER_MEMORY_UNSUPPORTED',
    );
  }

  private evaluateCpu(input: ResourcePressureInput): DimensionPressureState {
    const pct = input.resourceHealth?.cpu?.utilizationPercent ?? null;
    return this.applyHysteresis(
      'cpu',
      pct,
      this.thresholds.cpu,
      pct === null ? (input.resourceHealth?.cpu?.reason ?? 'CPU_TELEMETRY_UNAVAILABLE') : null,
    );
  }

  private evaluateDisk(input: ResourcePressureInput): DimensionPressureState {
    const disks = input.resourceHealth?.disks ?? [];
    const pcts = disks
      .map((d) => d.utilizationPercent)
      .filter((v): v is number => typeof v === 'number');
    const maxDisk = pcts.length > 0 ? Math.max(...pcts) : null;
    return this.applyHysteresis(
      'disk',
      maxDisk,
      this.thresholds.disk,
      maxDisk === null ? 'DISK_TELEMETRY_UNAVAILABLE' : null,
    );
  }

  private evaluateDatabasePool(input: ResourcePressureInput): DimensionPressureState {
    const pg = input.databaseHealth?.postgres;
    if (!pg || !pg.reachable) {
      return this.applyHysteresis(
        'databasePool',
        null,
        this.thresholds.databasePool,
        pg?.reason ?? 'DATABASE_TELEMETRY_UNAVAILABLE',
      );
    }
    if (pg.poolExhausted) {
      this.previousDimensions.set('databasePool', 'CRITICAL');
      return {
        dimension: 'databasePool',
        level: 'CRITICAL',
        utilizationPercent: 100,
        reason: 'POOL_EXHAUSTION',
      };
    }
    const effectiveLimit = pg.configuredPoolLimit ?? pg.maxConnections;
    if (pg.activeConnections === null || effectiveLimit === null || effectiveLimit <= 0) {
      return this.applyHysteresis(
        'databasePool',
        null,
        this.thresholds.databasePool,
        pg.reason ?? 'POOL_METRICS_UNAVAILABLE',
      );
    }
    const pct = Number(((pg.activeConnections / effectiveLimit) * 100).toFixed(2));
    return this.applyHysteresis('databasePool', pct, this.thresholds.databasePool, null);
  }

  private applyHysteresis(
    dimension: PressureDimensionName,
    value: number | null,
    pair: ThresholdPair,
    missingReason: string | null,
  ): DimensionPressureState {
    if (value === null) {
      this.previousDimensions.set(dimension, 'UNKNOWN');
      return {
        dimension,
        level: 'UNKNOWN',
        utilizationPercent: null,
        reason: missingReason ?? 'TELEMETRY_UNAVAILABLE',
      };
    }

    const prev = this.previousDimensions.get(dimension) ?? 'UNKNOWN';
    const h = this.thresholds.hysteresisPercent;
    let next: PressureLevel;

    if (value >= pair.criticalPercent) {
      next = 'CRITICAL';
    } else if (prev === 'CRITICAL' && value > pair.criticalPercent - h) {
      next = 'CRITICAL';
    } else if (value >= pair.elevatedPercent) {
      next = 'ELEVATED';
    } else if (prev === 'ELEVATED' && value > pair.elevatedPercent - h) {
      next = 'ELEVATED';
    } else {
      next = 'NORMAL';
    }

    this.previousDimensions.set(dimension, next);
    return {
      dimension,
      level: next,
      utilizationPercent: value,
      reason: next === 'NORMAL' ? null : `${dimension.toUpperCase()}_${next}`,
    };
  }

  private computeOverallPressure(
    dimensions: Readonly<Record<PressureDimensionName, DimensionPressureState>>,
  ): PressureLevel {
    const levels = Object.values(dimensions).map((d) => d.level);
    if (levels.includes('CRITICAL')) return 'CRITICAL';
    if (levels.includes('ELEVATED')) return 'ELEVATED';
    if (levels.includes('NORMAL')) return 'NORMAL';
    return 'UNKNOWN';
  }

  private detectBottlenecks(
    input: ResourcePressureInput,
    dimensions: Readonly<Record<PressureDimensionName, DimensionPressureState>>,
  ): BottleneckFinding[] {
    const findings: BottleneckFinding[] = [];
    const llmInf = input.inference?.llm;
    const embedInf = input.inference?.embedding;
    const lastTtftMs = input.inference?.lastTtftMs ?? null;

    const slowLlm =
      (llmInf?.lastDurationMs !== null &&
        llmInf?.lastDurationMs !== undefined &&
        llmInf.lastDurationMs >= this.thresholds.slowInferenceMs) ||
      (lastTtftMs !== null && lastTtftMs >= this.thresholds.slowTtftMs);
    const slowEmbed =
      embedInf?.lastDurationMs !== null &&
      embedInf?.lastDurationMs !== undefined &&
      embedInf.lastDurationMs >= this.thresholds.slowEmbeddingMs;
    const slowInference = slowLlm || slowEmbed;

    // 1. Provider connectivity (CONFIRMED)
    if (input.providerConnectivity === 'UNAVAILABLE') {
      findings.push({
        category: 'PROVIDER_CONNECTIVITY',
        confidence: 'CONFIRMED',
        scope: 'INFERENCE',
        summary: 'AI provider connectivity is unavailable.',
        evidence: ['providerConnectivity=UNAVAILABLE'],
      });
    }

    // 2. Explicit GPU memory exhaustion (CONFIRMED) vs GPU memory pressure (OBSERVED/SUSPECTED)
    const explicitOom =
      llmInf?.lastErrorCategory === 'RESOURCE_EXHAUSTION' ||
      embedInf?.lastErrorCategory === 'RESOURCE_EXHAUSTION';
    if (explicitOom) {
      findings.push({
        category: 'GPU_MEMORY_EXHAUSTION',
        confidence: 'CONFIRMED',
        scope: 'INFERENCE',
        summary: 'Explicit provider resource exhaustion / out-of-memory error observed.',
        evidence: [
          ...(llmInf?.lastErrorCategory === 'RESOURCE_EXHAUSTION'
            ? ['llm.errorCategory=RESOURCE_EXHAUSTION']
            : []),
          ...(embedInf?.lastErrorCategory === 'RESOURCE_EXHAUSTION'
            ? ['embedding.errorCategory=RESOURCE_EXHAUSTION']
            : []),
          ...(dimensions.gpuMemory.utilizationPercent !== null
            ? [`gpuMemory=${dimensions.gpuMemory.utilizationPercent}%`]
            : []),
        ],
      });
    } else if (
      dimensions.gpuMemory.level === 'ELEVATED' ||
      dimensions.gpuMemory.level === 'CRITICAL'
    ) {
      findings.push({
        category: 'GPU_MEMORY_PRESSURE',
        confidence: slowInference ? 'SUSPECTED' : 'OBSERVED',
        scope: 'INFERENCE',
        summary: 'GPU memory utilization is elevated without explicit OOM failure.',
        evidence: [
          `gpuMemory=${dimensions.gpuMemory.utilizationPercent}%`,
          ...(slowInference ? ['slowInference=true'] : []),
        ],
      });
    }

    // 3. Model loading bottleneck (CONFIRMED on MODEL_LOAD_FAILURE, SUSPECTED on cold load + slow TTFT)
    const modelLoadFailed =
      llmInf?.lastErrorCategory === 'MODEL_LOAD_FAILURE' ||
      embedInf?.lastErrorCategory === 'MODEL_LOAD_FAILURE';
    if (modelLoadFailed) {
      findings.push({
        category: 'MODEL_LOADING',
        confidence: 'CONFIRMED',
        scope: 'INFERENCE',
        summary: 'Model loading failure reported by provider.',
        evidence: ['errorCategory=MODEL_LOAD_FAILURE'],
      });
    } else if (
      slowLlm &&
      (input.lifecycle?.llm?.state === 'NOT_LOADED' ||
        (llmInf?.lastLoadDurationMs !== null &&
          llmInf?.lastLoadDurationMs !== undefined &&
          llmInf.lastLoadDurationMs >= this.thresholds.slowTtftMs))
    ) {
      findings.push({
        category: 'MODEL_LOADING',
        confidence: 'SUSPECTED',
        scope: 'INFERENCE',
        summary: 'Slow generation coincides with cold or lengthy model load.',
        evidence: [
          ...(input.lifecycle?.llm?.state ? [`llm.state=${input.lifecycle.llm.state}`] : []),
          ...(llmInf?.lastLoadDurationMs !== null && llmInf?.lastLoadDurationMs !== undefined
            ? [`loadDurationMs=${llmInf.lastLoadDurationMs}`]
            : []),
        ],
      });
    }

    // 4. High GPU compute utilization without memory exhaustion -> OBSERVED (never memory exhaustion)
    if (
      (dimensions.gpuUtilization.level === 'ELEVATED' ||
        dimensions.gpuUtilization.level === 'CRITICAL') &&
      dimensions.gpuMemory.level !== 'CRITICAL' &&
      !explicitOom
    ) {
      findings.push({
        category: 'RESOURCE_CONTENTION',
        confidence: slowInference ? 'SUSPECTED' : 'OBSERVED',
        scope: 'INFERENCE',
        summary: 'High GPU compute utilization observed without GPU memory exhaustion.',
        evidence: [`gpuUtilization=${dimensions.gpuUtilization.utilizationPercent}%`],
      });
    }

    // 5. System or container memory pressure
    if (
      dimensions.systemMemory.level === 'ELEVATED' ||
      dimensions.systemMemory.level === 'CRITICAL' ||
      dimensions.containerMemory.level === 'ELEVATED' ||
      dimensions.containerMemory.level === 'CRITICAL'
    ) {
      findings.push({
        category: 'SYSTEM_MEMORY_PRESSURE',
        confidence: slowInference ? 'SUSPECTED' : 'OBSERVED',
        scope: 'INFRASTRUCTURE',
        summary: 'Host or container memory utilization is elevated.',
        evidence: [
          ...(dimensions.systemMemory.utilizationPercent !== null
            ? [`systemMemory=${dimensions.systemMemory.utilizationPercent}%`]
            : []),
          ...(dimensions.containerMemory.utilizationPercent !== null
            ? [`containerMemory=${dimensions.containerMemory.utilizationPercent}%`]
            : []),
        ],
      });
    }

    // 6. CPU-bound inference / CPU saturation
    if (dimensions.cpu.level === 'ELEVATED' || dimensions.cpu.level === 'CRITICAL') {
      findings.push({
        category: 'CPU_BOUND_INFERENCE',
        confidence: slowInference ? 'SUSPECTED' : 'OBSERVED',
        scope: slowInference ? 'INFERENCE' : 'INFRASTRUCTURE',
        summary: slowInference
          ? 'CPU saturation coincides with elevated inference duration.'
          : 'CPU utilization is elevated.',
        evidence: [
          `cpu=${dimensions.cpu.utilizationPercent}%`,
          ...(slowInference ? ['slowInference=true'] : []),
        ],
      });
    }

    // 7. Disk capacity pressure
    if (dimensions.disk.level === 'ELEVATED' || dimensions.disk.level === 'CRITICAL') {
      findings.push({
        category: 'DISK_CAPACITY_PRESSURE',
        confidence: 'OBSERVED',
        scope: 'INFRASTRUCTURE',
        summary: 'Monitored storage volume utilization is elevated.',
        evidence: [`disk=${dimensions.disk.utilizationPercent}%`],
      });
    }

    // 8. Database & Vector bottlenecks
    const pg = input.databaseHealth?.postgres;
    const vec = input.databaseHealth?.pgvector;
    if (pg && !pg.reachable) {
      findings.push({
        category: 'DATABASE_UNAVAILABLE',
        confidence: 'CONFIRMED',
        scope: 'DATABASE',
        summary: 'PostgreSQL health probe failed.',
        evidence: [`failureCategory=${pg.failureCategory ?? 'DATABASE_UNAVAILABLE'}`],
      });
    } else if (pg?.poolExhausted || dimensions.databasePool.level === 'CRITICAL') {
      findings.push({
        category: 'DATABASE_POOL_SATURATION',
        confidence: pg?.poolExhausted ? 'CONFIRMED' : 'SUSPECTED',
        scope: 'DATABASE',
        summary: 'Database connection pool is saturated or exhausted.',
        evidence: [
          ...(pg?.poolExhausted ? ['poolExhausted=true'] : []),
          ...(dimensions.databasePool.utilizationPercent !== null
            ? [`poolUtilization=${dimensions.databasePool.utilizationPercent}%`]
            : []),
        ],
      });
    } else if (dimensions.databasePool.level === 'ELEVATED') {
      findings.push({
        category: 'DATABASE_POOL_SATURATION',
        confidence: 'OBSERVED',
        scope: 'DATABASE',
        summary: 'Database connection pool utilization is elevated.',
        evidence: [`poolUtilization=${dimensions.databasePool.utilizationPercent}%`],
      });
    }

    if (
      (vec?.vectorQueryLatencyMs !== null &&
        vec?.vectorQueryLatencyMs !== undefined &&
        vec.vectorQueryLatencyMs >= this.thresholds.slowVectorQueryMs) ||
      (pg?.latencyMs !== null &&
        pg?.latencyMs !== undefined &&
        pg.latencyMs >= this.thresholds.slowDatabasePingMs)
    ) {
      findings.push({
        category: 'VECTOR_LATENCY',
        confidence: 'OBSERVED',
        scope: 'DATABASE',
        summary: 'Database or pgvector probe latency exceeded configured threshold.',
        evidence: [
          ...(pg?.latencyMs !== null && pg?.latencyMs !== undefined
            ? [`dbPingMs=${pg.latencyMs}`]
            : []),
          ...(vec?.vectorQueryLatencyMs !== null && vec?.vectorQueryLatencyMs !== undefined
            ? [`vectorProbeMs=${vec.vectorQueryLatencyMs}`]
            : []),
        ],
      });
    }

    // 9. Ingestion bottlenecks (AI-11.5 correlation)
    const ing = input.ingestion;
    if (ing) {
      if (
        ing.queueWaitMs !== null &&
        ing.queueWaitMs !== undefined &&
        ing.queueWaitMs >= this.thresholds.slowIngestionQueueWaitMs
      ) {
        findings.push({
          category: 'INGESTION_QUEUE_BACKLOG',
          confidence: 'OBSERVED',
          scope: 'INGESTION',
          summary: 'Ingestion queue wait duration exceeded threshold.',
          evidence: [`queueWaitMs=${ing.queueWaitMs}`],
        });
      }
      if (
        ing.embeddingMs !== null &&
        ing.embeddingMs !== undefined &&
        ing.embeddingMs >= this.thresholds.slowIngestionStageMs
      ) {
        findings.push({
          category: 'INGESTION_EMBEDDING_BOTTLENECK',
          confidence:
            dimensions.gpuMemory.level !== 'NORMAL' || dimensions.cpu.level !== 'NORMAL'
              ? 'SUSPECTED'
              : 'OBSERVED',
          scope: 'INGESTION',
          summary: 'Ingestion embedding stage duration exceeded threshold.',
          evidence: [`embeddingMs=${ing.embeddingMs}`],
        });
      }
      if (
        ing.vectorPersistenceMs !== null &&
        ing.vectorPersistenceMs !== undefined &&
        ing.vectorPersistenceMs >= this.thresholds.slowIngestionStageMs
      ) {
        findings.push({
          category: 'INGESTION_PERSISTENCE_BOTTLENECK',
          confidence:
            dimensions.databasePool.level === 'ELEVATED' ||
            dimensions.databasePool.level === 'CRITICAL' ||
            (vec?.vectorQueryLatencyMs ?? 0) >= this.thresholds.slowVectorQueryMs
              ? 'SUSPECTED'
              : 'OBSERVED',
          scope: 'INGESTION',
          summary: 'Ingestion vector persistence stage duration exceeded threshold.',
          evidence: [`vectorPersistenceMs=${ing.vectorPersistenceMs}`],
        });
      }
    }

    // 10. Slow inference with no corroborating infrastructure cause -> UNEXPLAINED_SLOW_INFERENCE
    if (slowInference && findings.filter((f) => f.scope === 'INFERENCE').length === 0) {
      findings.push({
        category: 'UNEXPLAINED_SLOW_INFERENCE',
        confidence: 'SUSPECTED',
        scope: 'INFERENCE',
        summary: 'Slow inference observed without corroborating infrastructure pressure.',
        evidence: [
          ...(llmInf?.lastDurationMs !== null && llmInf?.lastDurationMs !== undefined
            ? [`llmDurationMs=${llmInf.lastDurationMs}`]
            : []),
          ...(embedInf?.lastDurationMs !== null && embedInf?.lastDurationMs !== undefined
            ? [`embeddingDurationMs=${embedInf.lastDurationMs}`]
            : []),
        ],
      });
    }

    return findings;
  }

  private emitTransitionEventsIfChanged(assessment: ResourcePressureAssessment): void {
    if (!this.structuredLogger) {
      this.previousOverallPressure = assessment.overallPressure;
      return;
    }

    if (this.previousOverallPressure !== assessment.overallPressure) {
      this.structuredLogger.emit({
        level: assessment.overallPressure === 'CRITICAL' ? 'WARN' : 'INFO',
        event: 'ai.resource.pressure_transition',
        component: ResourcePressureAnalyzerService.name,
        operation: 'health.pressure_transition',
        status: assessment.overallPressure === 'CRITICAL' ? 'FAILED' : 'SUCCESS',
        message: `${this.previousOverallPressure}->${assessment.overallPressure}`,
      });
      this.previousOverallPressure = assessment.overallPressure;
    }
  }
}
