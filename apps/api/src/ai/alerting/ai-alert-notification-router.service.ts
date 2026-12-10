import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AI_ALERT_REPOSITORY_PORT,
  AiAlertInstanceRecord,
  AiAlertTransitionRecord,
  IAiAlertRepositoryPort,
} from '@kinergy-platform/core';
import {
  AI_ALERT_NOTIFICATION_CHANNELS_PORT,
  AiAlertNotificationPayload,
  IAiAlertNotificationChannelPort,
  sanitizeNotificationText,
} from './ai-alert-notification.types';
import { AiAlertRuleRegistryService } from './ai-alert-rule-registry.service';
import { AiAlertNotificationChannel, AiAlertRuleDefinition } from './ai-alert-rule.types';

const MAX_NOTIFICATION_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 60_000;

@Injectable()
export class AiAlertNotificationRouterService {
  private readonly logger = new Logger(AiAlertNotificationRouterService.name);
  private readonly channelMap: ReadonlyMap<
    AiAlertNotificationChannel,
    IAiAlertNotificationChannelPort
  >;

  constructor(
    private readonly ruleRegistry: AiAlertRuleRegistryService,
    @Optional()
    @Inject(AI_ALERT_REPOSITORY_PORT)
    private readonly alertRepo?: IAiAlertRepositoryPort,
    @Optional()
    @Inject(AI_ALERT_NOTIFICATION_CHANNELS_PORT)
    channels?: readonly IAiAlertNotificationChannelPort[],
  ) {
    this.channelMap = new Map((channels ?? []).map((adapter) => [adapter.channel, adapter]));
  }

  public async dispatchForTransition(params: {
    readonly rule: AiAlertRuleDefinition;
    readonly instance: AiAlertInstanceRecord;
    readonly transition: AiAlertTransitionRecord;
    readonly now?: Date;
  }): Promise<void> {
    if (!this.alertRepo || !params.transition.notifyEligible) {
      return;
    }

    const now = params.now ?? new Date();
    const { rule, instance, transition } = params;

    if (transition.toState === 'RESOLVED' && !rule.routing.notifyOnResolve) {
      return;
    }

    const isFiringCooldownActive =
      transition.toState === 'FIRING' &&
      instance.lastNotifiedAt !== null &&
      now.getTime() - instance.lastNotifiedAt.getTime() < rule.routing.cooldownMs;

    const payload = this.buildPayload(rule, instance, transition, now);
    let anySent = false;

    for (const channel of rule.routing.channels) {
      try {
        if (rule.routing.observeOnly && channel !== 'IN_APP_FEED') {
          continue;
        }

        const existing = await this.alertRepo.findNotificationAttempt(transition.id, channel);
        if (existing) {
          // Idempotent: never re-dispatch the same transition+channel
          continue;
        }

        if (isFiringCooldownActive) {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: transition.id,
            alertInstanceId: instance.id,
            ruleId: rule.id,
            channel,
            status: 'SUPPRESSED',
            attemptCount: 0,
            maxAttempts: MAX_NOTIFICATION_ATTEMPTS,
            errorCategory: 'COOLDOWN_ACTIVE',
            nextRetryAt: null,
            sentAt: null,
          });
          continue;
        }

        const adapter = this.channelMap.get(channel);
        if (!adapter || !adapter.isConfigured()) {
          continue;
        }

        const result = await adapter.deliver(payload);
        if (result.status === 'SENT') {
          anySent = true;
          await this.alertRepo.recordNotificationAttempt({
            transitionId: transition.id,
            alertInstanceId: instance.id,
            ruleId: rule.id,
            channel,
            status: 'SENT',
            attemptCount: 1,
            maxAttempts: MAX_NOTIFICATION_ATTEMPTS,
            errorCategory: null,
            nextRetryAt: null,
            sentAt: now,
          });
        } else if (result.status === 'RETRYABLE_FAILED') {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: transition.id,
            alertInstanceId: instance.id,
            ruleId: rule.id,
            channel,
            status: 'RETRYABLE_FAILED',
            attemptCount: 1,
            maxAttempts: MAX_NOTIFICATION_ATTEMPTS,
            errorCategory: result.errorCategory,
            nextRetryAt: new Date(now.getTime() + BASE_RETRY_DELAY_MS),
            sentAt: null,
          });
        } else {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: transition.id,
            alertInstanceId: instance.id,
            ruleId: rule.id,
            channel,
            status: 'TERMINAL_FAILED',
            attemptCount: 1,
            maxAttempts: MAX_NOTIFICATION_ATTEMPTS,
            errorCategory: result.errorCategory,
            nextRetryAt: null,
            sentAt: null,
          });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Notification dispatch error';
        this.logger.warn(
          `Alert notification dispatch failed safely for rule '${rule.id}' channel '${channel}': ${sanitizeNotificationText(msg, 128)}`,
        );
      }
    }

    if (anySent) {
      await this.alertRepo.markInstanceNotified(instance.id, now).catch(() => {
        // Best-effort timestamp update
      });
    }
  }

  public async processPendingRetries(now = new Date()): Promise<number> {
    if (!this.alertRepo) {
      return 0;
    }

    let processed = 0;
    const due = await this.alertRepo.findPendingNotificationRetries(now, 20).catch(() => []);

    for (const attempt of due) {
      try {
        const adapter = this.channelMap.get(attempt.channel as AiAlertNotificationChannel);
        const rule = this.ruleRegistry.getRuleById(attempt.ruleId);
        if (!adapter || !adapter.isConfigured() || !rule) {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: attempt.transitionId,
            alertInstanceId: attempt.alertInstanceId,
            ruleId: attempt.ruleId,
            channel: attempt.channel,
            status: 'TERMINAL_FAILED',
            attemptCount: attempt.attemptCount,
            maxAttempts: attempt.maxAttempts,
            errorCategory: 'CHANNEL_OR_RULE_UNAVAILABLE',
            nextRetryAt: null,
            sentAt: null,
          });
          processed += 1;
          continue;
        }

        const active = await this.alertRepo.findActiveByFingerprint(rule.deduplicationKeyTemplate);
        const transitions = active
          ? await this.alertRepo.listTransitions(active.fingerprint, 1)
          : [];
        const transition = transitions[0];

        const payload = this.buildPayload(
          rule,
          active ?? {
            id: attempt.alertInstanceId,
            ruleId: rule.id,
            fingerprint: rule.deduplicationKeyTemplate,
            state: 'FIRING',
            severity: rule.severity,
            consecutiveBreaches: rule.persistenceCount,
            consecutiveHealthy: 0,
            reopenCount: 0,
            summary: rule.description,
            lastObservedValue: null,
            lastEvaluationStatus: 'BREACH',
            lastEvaluatedAt: now,
            firedAt: now,
            acknowledgedAt: null,
            acknowledgedBy: null,
            resolvedAt: null,
            lastNotifiedAt: null,
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
          transition ?? {
            id: attempt.transitionId,
            alertInstanceId: attempt.alertInstanceId,
            ruleId: rule.id,
            fingerprint: rule.deduplicationKeyTemplate,
            fromState: 'PENDING',
            toState: 'FIRING',
            severity: rule.severity,
            reasonCode: 'RETRY_DELIVERY',
            summary: rule.description,
            notifyEligible: true,
            createdAt: now,
          },
          now,
        );

        const nextAttempt = attempt.attemptCount + 1;
        const result = await adapter.deliver(payload);

        if (result.status === 'SENT') {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: attempt.transitionId,
            alertInstanceId: attempt.alertInstanceId,
            ruleId: attempt.ruleId,
            channel: attempt.channel,
            status: 'SENT',
            attemptCount: nextAttempt,
            maxAttempts: attempt.maxAttempts,
            errorCategory: null,
            nextRetryAt: null,
            sentAt: now,
          });
          await this.alertRepo.markInstanceNotified(attempt.alertInstanceId, now).catch(() => {});
        } else if (result.status === 'RETRYABLE_FAILED' && nextAttempt < attempt.maxAttempts) {
          const backoffMs = BASE_RETRY_DELAY_MS * Math.pow(2, nextAttempt - 1);
          await this.alertRepo.recordNotificationAttempt({
            transitionId: attempt.transitionId,
            alertInstanceId: attempt.alertInstanceId,
            ruleId: attempt.ruleId,
            channel: attempt.channel,
            status: 'RETRYABLE_FAILED',
            attemptCount: nextAttempt,
            maxAttempts: attempt.maxAttempts,
            errorCategory: result.errorCategory,
            nextRetryAt: new Date(now.getTime() + backoffMs),
            sentAt: null,
          });
        } else {
          await this.alertRepo.recordNotificationAttempt({
            transitionId: attempt.transitionId,
            alertInstanceId: attempt.alertInstanceId,
            ruleId: attempt.ruleId,
            channel: attempt.channel,
            status: 'TERMINAL_FAILED',
            attemptCount: nextAttempt,
            maxAttempts: attempt.maxAttempts,
            errorCategory:
              result.status === 'RETRYABLE_FAILED' ? 'RETRY_EXHAUSTED' : result.errorCategory,
            nextRetryAt: null,
            sentAt: null,
          });
        }

        processed += 1;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Retry processing error';
        this.logger.warn(
          `Pending alert retry failed safely: ${sanitizeNotificationText(msg, 128)}`,
        );
      }
    }

    return processed;
  }

  public buildPayload(
    rule: AiAlertRuleDefinition,
    instance: AiAlertInstanceRecord,
    transition: AiAlertTransitionRecord,
    now = new Date(),
  ): AiAlertNotificationPayload {
    const thresholdText = Array.isArray(rule.condition.threshold)
      ? rule.condition.threshold.join(', ')
      : `${String(rule.condition.threshold)} ${rule.condition.unit}`.trim();

    return {
      notificationId: randomUUID(),
      transitionId: transition.id,
      alertInstanceId: instance.id,
      fingerprint: instance.fingerprint,
      ruleId: rule.id,
      alertName: sanitizeNotificationText(rule.name, 128),
      severity: rule.severity,
      affectedComponent: rule.category,
      alertState: transition.toState,
      observedCondition: sanitizeNotificationText(
        instance.lastObservedValue
          ? `${rule.signalKey}=${instance.lastObservedValue} (${instance.summary})`
          : instance.summary,
        256,
      ),
      threshold: sanitizeNotificationText(thresholdText, 64),
      firstObservedAt: (instance.firedAt ?? instance.createdAt).toISOString(),
      lastObservedAt: (instance.lastEvaluatedAt ?? now).toISOString(),
      currentStatus: transition.toState,
      recoveryInfo:
        transition.toState === 'RESOLVED'
          ? `Recovered at ${(instance.resolvedAt ?? now).toISOString()} (${transition.reasonCode})`
          : null,
      dashboardPath: process.env.AI_ALERT_DASHBOARD_PATH || '/admin/ai-operations',
      environment: process.env.NODE_ENV ?? 'development',
      correlationRef: transition.id,
      occurredAt: now.toISOString(),
    };
  }
}
