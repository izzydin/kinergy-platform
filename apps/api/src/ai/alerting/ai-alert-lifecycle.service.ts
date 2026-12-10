import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AI_ALERT_REPOSITORY_PORT,
  AiAlertInstanceRecord,
  AiAlertNotificationAttemptRecord,
  AiAlertTransitionRecord,
  IAiAlertRepositoryPort,
} from '@kinergy-platform/core';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../platform/audit';
import { AiAlertNotificationRouterService } from './ai-alert-notification-router.service';
import { sanitizeNotificationText } from './ai-alert-notification.types';
import { AiAlertRuleRegistryService } from './ai-alert-rule-registry.service';
import { AiAlertCategory, AiAlertRuleDefinition } from './ai-alert-rule.types';

export interface AcknowledgeAiAlertInput {
  readonly alertId: string;
  readonly actorId: string;
  readonly actorRoles?: readonly string[];
  readonly tenantId?: string | null;
  readonly note?: string;
  readonly now?: Date;
}

export interface AcknowledgeAiAlertResponse {
  readonly alert: AiAlertInstanceRecord;
  readonly previousState: string;
  readonly newState: string;
  readonly alreadyAcknowledged: boolean;
}

export interface AiAlertViewDto {
  readonly id: string;
  readonly ruleId: string;
  readonly alertName: string;
  readonly description: string;
  readonly category: AiAlertCategory | 'UNKNOWN';
  readonly fingerprint: string;
  readonly state: AiAlertInstanceRecord['state'];
  readonly severity: AiAlertInstanceRecord['severity'];
  readonly triggeringCondition: string;
  readonly configuredThreshold: string;
  readonly observationWindowMs: number | null;
  readonly summary: string;
  readonly lastObservedValue: string | null;
  readonly lastEvaluationStatus: string;
  readonly firstObservedAt: string;
  readonly lastEvaluatedAt: string | null;
  readonly firedAt: string | null;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: string | null;
  readonly lastNotifiedAt: string | null;
  readonly reopenCount: number;
  readonly dashboardSectionHref: string;
  readonly runbookSection: string;
  readonly notificationSummary: {
    readonly sentCount: number;
    readonly failedCount: number;
    readonly suppressedCount: number;
    readonly pendingRetryCount: number;
  };
}

export interface AiAlertsSummaryDto {
  readonly activeCount: number;
  readonly criticalCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly acknowledgedCount: number;
  readonly recentlyResolvedCount: number;
}

export interface AiAlertsOverviewDto {
  readonly evaluatorStatus: 'AVAILABLE' | 'UNAVAILABLE';
  readonly generatedAt: string;
  readonly windowStartAt: string;
  readonly windowEndAt: string;
  readonly summary: AiAlertsSummaryDto;
  readonly activeAlerts: readonly AiAlertViewDto[];
  readonly historicalAlerts: readonly AiAlertViewDto[];
}

export interface AiAlertDetailDto {
  readonly alert: AiAlertViewDto;
  readonly transitions: readonly AiAlertTransitionRecord[];
  readonly notificationAttempts: readonly AiAlertNotificationAttemptRecord[];
}

@Injectable()
export class AiAlertLifecycleService {
  private readonly logger = new Logger(AiAlertLifecycleService.name);

  constructor(
    private readonly ruleRegistry: AiAlertRuleRegistryService,
    @Optional()
    @Inject(AI_ALERT_REPOSITORY_PORT)
    private readonly alertRepo?: IAiAlertRepositoryPort,
    @Optional()
    private readonly notificationRouter?: AiAlertNotificationRouterService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly securityAudit?: SecurityAuditService,
  ) {}

  public async listAlerts(options?: {
    readonly includeResolved?: boolean;
    readonly limit?: number;
  }): Promise<readonly AiAlertInstanceRecord[]> {
    if (!this.alertRepo) {
      return [];
    }
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 200);
    if (options?.includeResolved) {
      return this.alertRepo.listHistory(limit);
    }
    return this.alertRepo.listActive();
  }

  public async getAlertTransitions(
    fingerprint: string,
    limit = 50,
  ): Promise<readonly AiAlertTransitionRecord[]> {
    if (!this.alertRepo) {
      return [];
    }
    return this.alertRepo.listTransitions(fingerprint, limit);
  }

  public async getAlertsOverview(options?: {
    readonly startAt?: string;
    readonly endAt?: string;
    readonly limit?: number;
  }): Promise<AiAlertsOverviewDto> {
    const now = new Date();
    const endMs =
      options?.endAt && Number.isFinite(Date.parse(options.endAt))
        ? Date.parse(options.endAt)
        : now.getTime();
    const startMs =
      options?.startAt && Number.isFinite(Date.parse(options.startAt))
        ? Date.parse(options.startAt)
        : endMs - 60 * 60 * 1000;

    if (!this.alertRepo) {
      return {
        evaluatorStatus: 'UNAVAILABLE',
        generatedAt: now.toISOString(),
        windowStartAt: new Date(startMs).toISOString(),
        windowEndAt: new Date(endMs).toISOString(),
        summary: {
          activeCount: 0,
          criticalCount: 0,
          errorCount: 0,
          warningCount: 0,
          acknowledgedCount: 0,
          recentlyResolvedCount: 0,
        },
        activeAlerts: [],
        historicalAlerts: [],
      };
    }

    const limit = Math.min(Math.max(1, options?.limit ?? 100), 200);
    const [activeRows, historyRows] = await Promise.all([
      this.alertRepo.listActive(),
      this.alertRepo.listHistory(limit),
    ]);

    const activeAlerts = await Promise.all(activeRows.map((row) => this.toAlertViewDto(row)));

    const resolvedInWindow = historyRows.filter((row) => {
      if (row.state !== 'RESOLVED') return false;
      const ts = (row.resolvedAt ?? row.updatedAt).getTime();
      return ts >= startMs && ts <= endMs;
    });
    const historicalAlerts = await Promise.all(
      resolvedInWindow.map((row) => this.toAlertViewDto(row)),
    );

    const summary: AiAlertsSummaryDto = {
      activeCount: activeRows.length,
      criticalCount: activeRows.filter((a) => a.severity === 'CRITICAL').length,
      errorCount: activeRows.filter((a) => a.severity === 'ERROR').length,
      warningCount: activeRows.filter((a) => a.severity === 'WARNING').length,
      acknowledgedCount: activeRows.filter((a) => a.state === 'ACKNOWLEDGED').length,
      recentlyResolvedCount: resolvedInWindow.length,
    };

    return {
      evaluatorStatus: 'AVAILABLE',
      generatedAt: now.toISOString(),
      windowStartAt: new Date(startMs).toISOString(),
      windowEndAt: new Date(endMs).toISOString(),
      summary,
      activeAlerts,
      historicalAlerts,
    };
  }

  public async getAlertDetail(alertId: string): Promise<AiAlertDetailDto> {
    if (!this.alertRepo) {
      throw new NotFoundException('Alert repository is not configured.');
    }
    const instance = await this.alertRepo.findById(alertId);
    if (!instance) {
      throw new NotFoundException(`Alert '${alertId}' not found.`);
    }
    const [alert, transitions, notificationAttempts] = await Promise.all([
      this.toAlertViewDto(instance),
      this.alertRepo.listTransitions(instance.fingerprint, 50),
      this.alertRepo.listNotificationAttempts(instance.id),
    ]);
    return {
      alert,
      transitions,
      notificationAttempts,
    };
  }

  private async toAlertViewDto(instance: AiAlertInstanceRecord): Promise<AiAlertViewDto> {
    const rule = this.ruleRegistry.getRuleById(instance.ruleId);
    const attempts = this.alertRepo
      ? await this.alertRepo.listNotificationAttempts(instance.id).catch(() => [])
      : [];

    return {
      id: instance.id,
      ruleId: instance.ruleId,
      alertName: rule?.name ?? instance.ruleId,
      description: rule?.description ?? instance.summary,
      category: rule?.category ?? 'UNKNOWN',
      fingerprint: instance.fingerprint,
      state: instance.state,
      severity: instance.severity,
      triggeringCondition: rule ? `${rule.signalKey} ${rule.condition.operator}` : instance.ruleId,
      configuredThreshold: this.formatRuleThreshold(rule),
      observationWindowMs: rule?.observationWindowMs ?? null,
      summary: instance.summary,
      lastObservedValue: instance.lastObservedValue,
      lastEvaluationStatus: instance.lastEvaluationStatus,
      firstObservedAt: instance.createdAt.toISOString(),
      lastEvaluatedAt: instance.lastEvaluatedAt?.toISOString() ?? null,
      firedAt: instance.firedAt?.toISOString() ?? null,
      acknowledgedAt: instance.acknowledgedAt?.toISOString() ?? null,
      acknowledgedBy: instance.acknowledgedBy,
      resolvedAt: instance.resolvedAt?.toISOString() ?? null,
      lastNotifiedAt: instance.lastNotifiedAt?.toISOString() ?? null,
      reopenCount: instance.reopenCount,
      dashboardSectionHref: this.mapCategoryToDashboardHref(rule?.category),
      runbookSection: this.mapRuleToRunbook(rule?.category, instance.ruleId),
      notificationSummary: {
        sentCount: attempts.filter((a) => a.status === 'SENT').length,
        failedCount: attempts.filter((a) => a.status === 'TERMINAL_FAILED').length,
        suppressedCount: attempts.filter((a) => a.status === 'SUPPRESSED').length,
        pendingRetryCount: attempts.filter((a) => a.status === 'RETRYABLE_FAILED').length,
      },
    };
  }

  private formatRuleThreshold(rule?: AiAlertRuleDefinition): string {
    if (!rule) return 'N/A';
    const raw = Array.isArray(rule.condition.threshold)
      ? rule.condition.threshold.join(', ')
      : String(rule.condition.threshold);
    return `${raw} ${rule.condition.unit}`.trim();
  }

  private mapCategoryToDashboardHref(category?: AiAlertCategory): string {
    switch (category) {
      case 'PROVIDER_AVAILABILITY':
        return '#provider-model-health';
      case 'AI_REQUEST_PERFORMANCE':
        return '#ai-request-performance';
      case 'INGESTION':
        return '#ingestion-pipeline';
      case 'INFRASTRUCTURE':
        return '#infrastructure-gpu-health';
      default:
        return '#ai-operational-alerts';
    }
  }

  private mapRuleToRunbook(category?: AiAlertCategory, ruleId?: string): string {
    if (ruleId === 'ALT-ING-03' || ruleId === 'ALT-ING-04' || ruleId === 'ALT-ING-05') {
      return '2.4 Prolonged Processing (AI-11.8-ALERT-RUNBOOKS.md)';
    }
    if (ruleId === 'ALT-INF-02') {
      return '2.5 GPU Memory Pressure (AI-11.8-ALERT-RUNBOOKS.md)';
    }
    switch (category) {
      case 'PROVIDER_AVAILABILITY':
        return '2.1 Provider Unavailable (AI-11.8-ALERT-RUNBOOKS.md)';
      case 'AI_REQUEST_PERFORMANCE':
        return '2.2 Generation Failure Spike (AI-11.8-ALERT-RUNBOOKS.md)';
      case 'INGESTION':
        return '2.3 Ingestion Failures (AI-11.8-ALERT-RUNBOOKS.md)';
      case 'INFRASTRUCTURE':
        return '2.6 Infrastructure Degradation (AI-11.8-ALERT-RUNBOOKS.md)';
      default:
        return 'AI-11.8-ALERT-RUNBOOKS.md';
    }
  }

  public async acknowledgeAlert(
    input: AcknowledgeAiAlertInput,
  ): Promise<AcknowledgeAiAlertResponse> {
    if (!this.alertRepo) {
      throw new NotFoundException('Alert repository is not configured.');
    }

    const existing = await this.alertRepo.findById(input.alertId);
    if (!existing) {
      throw new NotFoundException(`Alert '${input.alertId}' not found.`);
    }

    if (existing.state !== 'FIRING' && existing.state !== 'ACKNOWLEDGED') {
      throw new BadRequestException(
        `Alert '${input.alertId}' cannot be acknowledged in state '${existing.state}'.`,
      );
    }

    const now = input.now ?? new Date();
    const safeNote = input.note ? sanitizeNotificationText(input.note, 200) : '';
    const summary = safeNote
      ? `Acknowledged by operator: ${safeNote}`
      : 'Acknowledged by authorized operator.';

    const result = await this.alertRepo.acknowledgeAlert({
      alertId: input.alertId,
      actorId: input.actorId,
      acknowledgedAt: now,
      summary,
    });

    if (this.securityAudit) {
      try {
        await this.securityAudit.record({
          eventType: 'AI_ALERT_ACKNOWLEDGED',
          category: 'ADMIN_PROCESSING',
          resourceType: 'AI_ALERT_INSTANCE',
          resourceId: existing.id,
          outcome: 'SUCCESS',
          reasonCode: result.alreadyAcknowledged
            ? 'ALERT_ALREADY_ACKNOWLEDGED'
            : 'ALERT_ACKNOWLEDGED',
          actor: {
            actorType: 'ADMIN',
            actorId: input.actorId,
            actorRoles: input.actorRoles ? [...input.actorRoles] : [],
            tenantId: input.tenantId ?? null,
          },
          tenantId: input.tenantId ?? null,
          metadata: {
            ruleId: existing.ruleId,
            previousState: existing.state,
            newState: result.instance.state,
            alreadyAcknowledged: result.alreadyAcknowledged,
          },
        });
      } catch {
        // Best-effort audit recording must not fail acknowledgement persistence
      }
    }

    return {
      alert: result.instance,
      previousState: existing.state,
      newState: result.instance.state,
      alreadyAcknowledged: result.alreadyAcknowledged,
    };
  }

  public async evaluateEscalations(now = new Date()): Promise<number> {
    if (!this.alertRepo) {
      return 0;
    }

    const active = await this.alertRepo.listActive();
    let escalatedCount = 0;

    for (const instance of active) {
      if (instance.state !== 'FIRING') {
        // Escalation stops automatically once ACKNOWLEDGED or RESOLVED
        continue;
      }

      const rule = this.ruleRegistry.getRuleById(instance.ruleId);
      const escalateAfterMs = rule?.routing.escalateAfterMs;
      if (!rule || !escalateAfterMs || escalateAfterMs <= 0) {
        continue;
      }

      const firedBaseMs = (instance.firedAt ?? instance.createdAt).getTime();
      if (now.getTime() - firedBaseMs < escalateAfterMs) {
        continue;
      }

      const recentTransitions = await this.alertRepo.listTransitions(instance.fingerprint, 20);
      const lastEscalation = recentTransitions.find(
        (t) => t.alertInstanceId === instance.id && t.reasonCode === 'ESCALATION_UNACKNOWLEDGED',
      );
      if (
        lastEscalation &&
        now.getTime() - lastEscalation.createdAt.getTime() < rule.routing.cooldownMs
      ) {
        continue;
      }

      try {
        const escalationTransition = await this.alertRepo.recordTransition({
          alertInstanceId: instance.id,
          ruleId: rule.id,
          fingerprint: instance.fingerprint,
          fromState: 'FIRING',
          toState: 'FIRING',
          severity: rule.severity,
          reasonCode: 'ESCALATION_UNACKNOWLEDGED',
          summary: `Escalated after ${Math.round(escalateAfterMs / 1000)}s without acknowledgement.`,
          notifyEligible: true,
        });

        if (this.notificationRouter) {
          await this.notificationRouter.dispatchForTransition({
            rule,
            instance,
            transition: escalationTransition,
            now,
          });
        }
        escalatedCount += 1;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Escalation error';
        this.logger.warn(
          `Alert escalation failed safely for '${instance.id}': ${sanitizeNotificationText(msg, 128)}`,
        );
      }
    }

    return escalatedCount;
  }
}
