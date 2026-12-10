import { randomUUID } from 'crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  AI_ALERT_REPOSITORY_PORT,
  AiAlertInstanceRecord,
  IAiAlertRepositoryPort,
  IIngestionJobRepositoryPort,
  IngestionBacklogSummary,
} from '@kinergy-platform/core';
import { INGESTION_JOB_REPOSITORY } from '../ai.tokens';
import { AiOperationalHealthReport } from '../observability/operational-health.types';
import { PressureDimensionName } from '../observability/resource-pressure.types';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../observability/structured-ai-logger.service';
import { AiHealthService } from '../services/ai-health.service';
import {
  computeNextAlertLifecycle,
  evaluateComparison,
  isValidAlertTransition,
  TelemetryProbeOutcome,
} from './ai-alert-lifecycle';
import { AiAlertRuleRegistryService } from './ai-alert-rule-registry.service';
import { AiAlertRuleDefinition } from './ai-alert-rule.types';
import { AiAlertNotificationRouterService } from './ai-alert-notification-router.service';
import { AiAlertLifecycleService } from './ai-alert-lifecycle.service';
import { AiMetricWindowSamplerService } from './ai-metric-window-sampler.service';

export const AI_ALERT_EVALUATOR_OPTIONS = Symbol('AiAlertEvaluatorOptions');

export interface AiAlertEvaluatorOptions {
  readonly enabled?: boolean;
  readonly evaluationIntervalMs?: number;
  readonly leaseTtlMs?: number;
  readonly instanceId?: string;
}

export interface AlertEvaluationCycleSummary {
  readonly executed: boolean;
  readonly skippedReason?: 'DISABLED' | 'IN_FLIGHT' | 'LEASE_NOT_ACQUIRED';
  readonly evaluatedRules: number;
  readonly transitionsRecorded: number;
  readonly evaluationErrors: number;
}

interface RuleProbeResult {
  readonly outcome: TelemetryProbeOutcome;
  readonly observedValue: string | null;
  readonly summary: string;
}

const DEFAULT_EVALUATION_INTERVAL_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 25_000;
const EVALUATOR_LEASE_KEY = 'ai-alert-evaluator';

@Injectable()
export class AiAlertEvaluatorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiAlertEvaluatorService.name);
  private readonly enabled: boolean;
  private readonly evaluationIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly instanceId: string;
  private timer: NodeJS.Timeout | null = null;
  private isEvaluating = false;
  private lastRuleEvalAtMs = new Map<string, number>();

  constructor(
    private readonly ruleRegistry: AiAlertRuleRegistryService,
    private readonly metricSampler: AiMetricWindowSamplerService,
    @Optional()
    @Inject(AI_ALERT_REPOSITORY_PORT)
    private readonly alertRepo?: IAiAlertRepositoryPort,
    @Optional()
    private readonly healthService?: AiHealthService,
    @Optional()
    @Inject(INGESTION_JOB_REPOSITORY)
    private readonly ingestionJobRepo?: IIngestionJobRepositoryPort,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    private readonly structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_ALERT_EVALUATOR_OPTIONS)
    options?: AiAlertEvaluatorOptions,
    @Optional()
    private readonly notificationRouter?: AiAlertNotificationRouterService,
    @Optional()
    private readonly lifecycleService?: AiAlertLifecycleService,
  ) {
    const envEnabled =
      process.env.AI_ALERT_EVALUATOR_ENABLED !== 'false' && process.env.NODE_ENV !== 'test';
    this.enabled = options?.enabled ?? envEnabled;
    this.evaluationIntervalMs = options?.evaluationIntervalMs ?? DEFAULT_EVALUATION_INTERVAL_MS;
    this.leaseTtlMs = options?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.instanceId = options?.instanceId ?? `api-${randomUUID()}`;
  }

  public onModuleInit(): void {
    if (!this.enabled) {
      return;
    }
    this.logger.log(
      `AiAlertEvaluatorService initialized (interval=${this.evaluationIntervalMs}ms, instance=${this.instanceId}).`,
    );
    this.timer = setInterval(() => {
      this.evaluateCycle().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unknown evaluator error';
        this.logger.warn(`Alert evaluation cycle failed safely: ${msg}`);
      });
    }, this.evaluationIntervalMs);
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  public onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async evaluateCycle(now = new Date()): Promise<AlertEvaluationCycleSummary> {
    if (this.isEvaluating) {
      return {
        executed: false,
        skippedReason: 'IN_FLIGHT',
        evaluatedRules: 0,
        transitionsRecorded: 0,
        evaluationErrors: 0,
      };
    }

    if (!this.alertRepo) {
      return {
        executed: false,
        skippedReason: 'DISABLED',
        evaluatedRules: 0,
        transitionsRecorded: 0,
        evaluationErrors: 0,
      };
    }

    this.isEvaluating = true;
    const nowMs = now.getTime();
    let leaseAcquired = false;

    try {
      leaseAcquired = await this.alertRepo.tryAcquireEvaluatorLease(
        EVALUATOR_LEASE_KEY,
        this.instanceId,
        this.leaseTtlMs,
        now,
      );
      if (!leaseAcquired) {
        return {
          executed: false,
          skippedReason: 'LEASE_NOT_ACQUIRED',
          evaluatedRules: 0,
          transitionsRecorded: 0,
          evaluationErrors: 0,
        };
      }

      this.metricSampler.captureSample(nowMs);
      const enabledRules = this.ruleRegistry.getEnabledRules();

      const dueRules = enabledRules.filter((rule) => {
        const lastEval = this.lastRuleEvalAtMs.get(rule.id) ?? 0;
        return nowMs - lastEval >= rule.evaluationIntervalMs || lastEval === 0;
      });

      if (dueRules.length === 0) {
        return {
          executed: true,
          evaluatedRules: 0,
          transitionsRecorded: 0,
          evaluationErrors: 0,
        };
      }

      const needsHealth = dueRules.some(
        (r) => r.signalSource === 'HEALTH_REPORT' || r.signalSource === 'RESOURCE_PRESSURE',
      );
      const needsIngestion = dueRules.some((r) => r.signalSource === 'INGESTION_REPORT');

      const [healthReport, ingestionBacklog] = await Promise.all([
        needsHealth && this.healthService
          ? this.healthService.getOperationalHealthReport({ nowMs }).catch(() => null)
          : Promise.resolve(null),
        needsIngestion && this.ingestionJobRepo?.getBacklogSummary
          ? this.ingestionJobRepo.getBacklogSummary(15).catch(() => null)
          : Promise.resolve(null),
      ]);

      let evaluatedRules = 0;
      let transitionsRecorded = 0;
      let evaluationErrors = 0;

      for (const rule of dueRules) {
        try {
          this.lastRuleEvalAtMs.set(rule.id, nowMs);
          const transitioned = await this.evaluateSingleRule(
            rule,
            healthReport,
            ingestionBacklog,
            now,
          );
          evaluatedRules += 1;
          if (transitioned) {
            transitionsRecorded += 1;
          }
        } catch (err: unknown) {
          evaluationErrors += 1;
          const msg = err instanceof Error ? err.message : 'Rule evaluation error';
          this.logger.warn(`Rule '${rule.id}' evaluation failed safely: ${msg}`);
        }
      }

      return {
        executed: true,
        evaluatedRules,
        transitionsRecorded,
        evaluationErrors,
      };
    } finally {
      if (leaseAcquired && this.lifecycleService) {
        await this.lifecycleService.evaluateEscalations(now).catch(() => {
          // Best-effort escalation evaluation; never blocks evaluation
        });
      }
      if (leaseAcquired && this.notificationRouter) {
        await this.notificationRouter.processPendingRetries(now).catch(() => {
          // Best-effort notification retry processing; never blocks evaluation
        });
      }
      if (leaseAcquired && this.alertRepo) {
        await this.alertRepo
          .releaseEvaluatorLease(EVALUATOR_LEASE_KEY, this.instanceId)
          .catch(() => {
            // Best-effort lease release; TTL handles recovery on error
          });
      }
      this.isEvaluating = false;
    }
  }

  private async evaluateSingleRule(
    rule: AiAlertRuleDefinition,
    healthReport: AiOperationalHealthReport | null,
    ingestionBacklog: IngestionBacklogSummary | null,
    now: Date,
  ): Promise<boolean> {
    if (!this.alertRepo) return false;

    const fingerprint = this.resolveFingerprint(rule, healthReport);
    const active = await this.alertRepo.findActiveByFingerprint(fingerprint);
    const latest = active ?? (await this.alertRepo.findLatestByFingerprint(fingerprint));

    const probe = this.probeRuleSignal(rule, healthReport, ingestionBacklog, now.getTime(), latest);

    const currentState = latest?.state ?? 'INACTIVE';
    const decision = computeNextAlertLifecycle({
      rule,
      currentState,
      currentBreaches: latest?.consecutiveBreaches ?? 0,
      currentHealthy: latest?.consecutiveHealthy ?? 0,
      currentReopenCount: latest?.reopenCount ?? 0,
      currentFiredAt: latest?.firedAt ?? null,
      currentAcknowledgedAt: latest?.acknowledgedAt ?? null,
      currentAcknowledgedBy: latest?.acknowledgedBy ?? null,
      currentResolvedAt: latest?.resolvedAt ?? null,
      outcome: probe.outcome,
      now,
    });

    if (!isValidAlertTransition(decision.fromState, decision.toState)) {
      throw new Error(
        `Invalid alert transition '${decision.fromState}' -> '${decision.toState}' for rule '${rule.id}'.`,
      );
    }

    // Avoid creating empty INACTIVE rows when rule has never triggered
    if (!latest && decision.toState === 'INACTIVE') {
      return false;
    }

    const updateExisting = active !== null;
    const savedInstance = await this.alertRepo.saveEvaluationOutcome({
      existingId: updateExisting ? active.id : undefined,
      expectedVersion: updateExisting ? active.version : undefined,
      ruleId: rule.id,
      fingerprint,
      fromState: decision.fromState,
      toState: decision.toState,
      severity: rule.severity,
      consecutiveBreaches: decision.consecutiveBreaches,
      consecutiveHealthy: decision.consecutiveHealthy,
      reopenCount: decision.reopenCount,
      summary: probe.summary,
      lastObservedValue: probe.observedValue,
      lastEvaluationStatus: probe.outcome,
      evaluatedAt: now,
      firedAt: decision.firedAt,
      acknowledgedAt: decision.acknowledgedAt,
      acknowledgedBy: decision.acknowledgedBy,
      resolvedAt: decision.resolvedAt,
      lastNotifiedAt: latest?.lastNotifiedAt ?? null,
      reasonCode: decision.reasonCode,
      notifyEligible: decision.notifyEligible,
    });

    if (decision.fromState !== decision.toState) {
      if (decision.notifyEligible && this.notificationRouter) {
        try {
          const latestTransitions = await this.alertRepo.listTransitions(fingerprint, 1);
          const transition = latestTransitions[0];
          if (transition) {
            await this.notificationRouter.dispatchForTransition({
              rule,
              instance: savedInstance,
              transition,
              now,
            });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Notification router error';
          this.logger.warn(`Alert notification routing failed safely: ${msg}`);
        }
      }
      const logPayload = {
        event: 'ai.alert.state_transition' as const,
        service: 'kinergy-api' as const,
        component: 'AiAlertEvaluatorService',
        operation: 'alert.evaluate',
        status: decision.toState === 'FIRING' ? ('FAILED' as const) : ('SUCCESS' as const),
        stage: rule.id,
        message: `${rule.id} (${fingerprint}): ${decision.fromState} -> ${decision.toState} [${decision.reasonCode}]`,
      };
      if (decision.toState === 'FIRING') {
        this.structuredLogger?.warn(logPayload);
      } else {
        this.structuredLogger?.info(logPayload);
      }
      return true;
    }

    return false;
  }

  private probeRuleSignal(
    rule: AiAlertRuleDefinition,
    healthReport: AiOperationalHealthReport | null,
    ingestionBacklog: IngestionBacklogSummary | null,
    nowMs: number,
    latest: AiAlertInstanceRecord | null,
  ): RuleProbeResult {
    if (rule.signalSource === 'HEALTH_REPORT') {
      if (!healthReport) {
        return {
          outcome: 'SOURCE_ERROR',
          observedValue: null,
          summary: `${rule.name}: operational health report unavailable.`,
        };
      }
      if (healthReport.freshness.isStale && rule.signalKey !== 'freshness.isStale') {
        return {
          outcome: 'STALE',
          observedValue: String(healthReport.freshness.ageMs ?? 'stale'),
          summary: `${rule.name}: health observations are stale.`,
        };
      }

      const rawValue = this.extractHealthValue(rule.signalKey, healthReport);
      if (rawValue === undefined || rawValue === 'UNKNOWN') {
        return {
          outcome: 'MISSING',
          observedValue: rawValue === undefined ? null : String(rawValue),
          summary: `${rule.name}: telemetry signal '${rule.signalKey}' is UNKNOWN.`,
        };
      }

      return this.evaluateObservedValue(rule, rawValue, latest);
    }

    if (rule.signalSource === 'RESOURCE_PRESSURE') {
      if (!healthReport || !healthReport.infrastructure?.pressure) {
        return {
          outcome: 'MISSING',
          observedValue: null,
          summary: `${rule.name}: resource pressure telemetry unavailable.`,
        };
      }

      const dimension =
        healthReport.infrastructure.pressure.dimensions[rule.signalKey as PressureDimensionName];
      if (!dimension || dimension.level === 'UNKNOWN' || dimension.utilizationPercent === null) {
        const isUnsupported =
          (rule.signalKey === 'gpuMemory' &&
            healthReport.infrastructure.compute.gpuStatus === 'UNSUPPORTED') ||
          !dimension;
        return {
          outcome: isUnsupported ? 'UNSUPPORTED' : 'MISSING',
          observedValue: null,
          summary: `${rule.name}: resource dimension '${rule.signalKey}' is ${isUnsupported ? 'UNSUPPORTED' : 'UNKNOWN'}.`,
        };
      }

      return this.evaluateObservedValue(rule, dimension.utilizationPercent, latest);
    }

    if (rule.signalSource === 'INGESTION_REPORT') {
      if (!ingestionBacklog) {
        return {
          outcome: 'SOURCE_ERROR',
          observedValue: null,
          summary: `${rule.name}: ingestion backlog query unavailable.`,
        };
      }

      if (rule.signalKey === 'pendingJobs') {
        const totalPending = ingestionBacklog.pendingUploaded + ingestionBacklog.retryPending;
        return this.evaluateObservedValue(rule, totalPending, latest);
      }
      if (rule.signalKey === 'oldestPendingAgeMs') {
        return this.evaluateObservedValue(rule, ingestionBacklog.oldestPendingAgeMs, latest);
      }
      if (rule.signalKey === 'failureRatePercent') {
        const totalInWindow = ingestionBacklog.completedInWindow + ingestionBacklog.terminalFailed;
        if (totalInWindow < rule.minObservations) {
          return {
            outcome: 'INSUFFICIENT_DATA',
            observedValue: String(totalInWindow),
            summary: `${rule.name}: only ${totalInWindow} ingestion jobs observed (min ${rule.minObservations}).`,
          };
        }
        const rate = Number(((ingestionBacklog.terminalFailed / totalInWindow) * 100).toFixed(2));
        return this.evaluateObservedValue(rule, rate, latest);
      }
      return {
        outcome: 'MISSING',
        observedValue: null,
        summary: `${rule.name}: unsupported ingestion signal '${rule.signalKey}'.`,
      };
    }

    if (rule.signalSource === 'METRIC_WINDOW') {
      const metricName = rule.metricName;
      if (!metricName) {
        return {
          outcome: 'MISSING',
          observedValue: null,
          summary: `${rule.name}: missing metric reference.`,
        };
      }
      const evaluation = this.metricSampler.evaluateWindowMetric(
        metricName,
        rule.observationWindowMs,
        rule.minObservations,
        nowMs,
      );
      if (evaluation.status === 'UNAVAILABLE') {
        return {
          outcome: 'MISSING',
          observedValue: null,
          summary: `${rule.name}: metrics service unavailable.`,
        };
      }
      if (evaluation.status === 'INSUFFICIENT_DATA' || evaluation.value === null) {
        return {
          outcome: 'INSUFFICIENT_DATA',
          observedValue: String(evaluation.sampleCount),
          summary: `${rule.name}: insufficient samples (${evaluation.sampleCount}/${rule.minObservations}).`,
        };
      }
      return this.evaluateObservedValue(rule, evaluation.value, latest);
    }

    return {
      outcome: 'MISSING',
      observedValue: null,
      summary: `${rule.name}: unknown signal source.`,
    };
  }

  private evaluateObservedValue(
    rule: AiAlertRuleDefinition,
    observed: number | string | boolean,
    latest: AiAlertInstanceRecord | null,
  ): RuleProbeResult {
    const isBreach = evaluateComparison(
      observed,
      rule.condition.operator,
      rule.condition.threshold,
    );
    if (isBreach) {
      return {
        outcome: 'BREACH',
        observedValue: String(observed),
        summary: `${rule.name}: observed ${String(observed)} breached threshold.`,
      };
    }

    const isRecoveryBand = evaluateComparison(
      observed,
      rule.recovery.operator,
      rule.recovery.threshold,
    );
    const inActiveAlert = latest?.state === 'FIRING' || latest?.state === 'ACKNOWLEDGED';
    if (inActiveAlert && !isRecoveryBand) {
      // Inside hysteresis deadband: neither breach nor recovered
      return {
        outcome: 'INSUFFICIENT_DATA',
        observedValue: String(observed),
        summary: `${rule.name}: observed ${String(observed)} within hysteresis deadband.`,
      };
    }

    return {
      outcome: 'HEALTHY',
      observedValue: String(observed),
      summary: `${rule.name}: observed ${String(observed)} healthy.`,
    };
  }

  private extractHealthValue(
    signalKey: string,
    report: AiOperationalHealthReport,
  ): string | boolean | undefined {
    switch (signalKey) {
      case 'provider.connectivityStatus':
        return report.provider.connectivity;
      case 'models.llm.availability':
        return report.models.llm.availability;
      case 'models.embedding.availability':
        return report.models.embedding.availability;
      case 'freshness.isStale':
        return report.freshness.isStale;
      case 'infrastructure.database.reachable':
        return report.infrastructure?.database.reachable ?? undefined;
      case 'infrastructure.database.pgvectorAvailable':
        return report.infrastructure?.database.pgvectorStatus === 'AVAILABLE';
      default:
        return undefined;
    }
  }

  private resolveFingerprint(
    rule: AiAlertRuleDefinition,
    healthReport: AiOperationalHealthReport | null,
  ): string {
    const provider = healthReport?.provider.providerId ?? 'default';
    const model =
      rule.signalKey === 'models.embedding.availability'
        ? (healthReport?.models.embedding.configuredIdentifier ?? 'embedding')
        : (healthReport?.models.llm.configuredIdentifier ?? 'llm');
    const env = process.env.NODE_ENV ?? 'development';

    return rule.deduplicationKeyTemplate
      .replace('{provider}', provider)
      .replace('{model}', model)
      .replace('{env}', env);
  }
}
