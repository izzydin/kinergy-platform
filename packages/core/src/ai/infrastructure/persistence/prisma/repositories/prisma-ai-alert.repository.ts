import {
  PrismaClient,
  AiAlertInstance,
  AiAlertTransition,
  AiAlertNotificationAttempt,
} from '@prisma/client';
import {
  AcknowledgeAlertInput,
  AcknowledgeAlertResult,
  AiAlertInstanceRecord,
  AiAlertNotificationAttemptRecord,
  AiAlertTransitionRecord,
  IAiAlertRepositoryPort,
  RecordNotificationAttemptInput,
  RecordTransitionInput,
  SaveAlertEvaluationInput,
} from '../../../../ports/outbound/ai-alert-repository.port';

export class PrismaAiAlertRepository implements IAiAlertRepositoryPort {
  constructor(private readonly prisma: PrismaClient) {}

  public async tryAcquireEvaluatorLease(
    leaseKey: string,
    ownerId: string,
    ttlMs: number,
    now = new Date(),
  ): Promise<boolean> {
    const expiresAt = new Date(now.getTime() + ttlMs);
    const rows = await this.prisma.$queryRaw<Array<{ lease_key: string }>>`
      INSERT INTO "ai_alert_evaluator_leases" ("lease_key", "owner_id", "acquired_at", "expires_at")
      VALUES (${leaseKey}, ${ownerId}, ${now}, ${expiresAt})
      ON CONFLICT ("lease_key") DO UPDATE
      SET "owner_id" = EXCLUDED."owner_id",
          "acquired_at" = EXCLUDED."acquired_at",
          "expires_at" = EXCLUDED."expires_at"
      WHERE "ai_alert_evaluator_leases"."expires_at" <= ${now}
         OR "ai_alert_evaluator_leases"."owner_id" = EXCLUDED."owner_id"
      RETURNING "lease_key"
    `;
    return rows.length > 0;
  }

  public async releaseEvaluatorLease(leaseKey: string, ownerId: string): Promise<void> {
    await this.prisma.aiAlertEvaluatorLease.deleteMany({
      where: {
        leaseKey,
        ownerId,
      },
    });
  }

  public async findById(id: string): Promise<AiAlertInstanceRecord | null> {
    const row = await this.prisma.aiAlertInstance.findUnique({ where: { id } });
    return row ? this.mapInstance(row) : null;
  }

  public async findActiveByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null> {
    const row = await this.prisma.aiAlertInstance.findFirst({
      where: {
        fingerprint,
        state: { in: ['PENDING', 'FIRING', 'ACKNOWLEDGED'] },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? this.mapInstance(row) : null;
  }

  public async findLatestByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null> {
    const row = await this.prisma.aiAlertInstance.findFirst({
      where: { fingerprint },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? this.mapInstance(row) : null;
  }

  public async listActive(): Promise<AiAlertInstanceRecord[]> {
    const rows = await this.prisma.aiAlertInstance.findMany({
      where: {
        state: { in: ['PENDING', 'FIRING', 'ACKNOWLEDGED'] },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => this.mapInstance(row));
  }

  public async listHistory(limit = 50): Promise<AiAlertInstanceRecord[]> {
    const rows = await this.prisma.aiAlertInstance.findMany({
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => this.mapInstance(row));
  }

  public async listNotificationAttempts(
    alertInstanceId: string,
  ): Promise<AiAlertNotificationAttemptRecord[]> {
    const rows = await this.prisma.aiAlertNotificationAttempt.findMany({
      where: { alertInstanceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.mapNotificationAttempt(row));
  }

  public async listTransitions(
    fingerprint: string,
    limit = 50,
  ): Promise<AiAlertTransitionRecord[]> {
    const rows = await this.prisma.aiAlertTransition.findMany({
      where: { fingerprint },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => this.mapTransition(row));
  }

  public async saveEvaluationOutcome(
    input: SaveAlertEvaluationInput,
  ): Promise<AiAlertInstanceRecord> {
    return this.prisma.$transaction(async (tx) => {
      let saved: AiAlertInstance;

      if (input.existingId !== undefined && input.expectedVersion !== undefined) {
        const updated = await tx.aiAlertInstance.updateMany({
          where: {
            id: input.existingId,
            version: input.expectedVersion,
          },
          data: {
            state: input.toState,
            severity: input.severity,
            consecutiveBreaches: input.consecutiveBreaches,
            consecutiveHealthy: input.consecutiveHealthy,
            reopenCount: input.reopenCount,
            summary: input.summary.slice(0, 512),
            lastObservedValue: input.lastObservedValue?.slice(0, 128) ?? null,
            lastEvaluationStatus: input.lastEvaluationStatus.slice(0, 48),
            lastEvaluatedAt: input.evaluatedAt,
            firedAt: input.firedAt,
            acknowledgedAt: input.acknowledgedAt,
            acknowledgedBy: input.acknowledgedBy,
            resolvedAt: input.resolvedAt,
            lastNotifiedAt: input.lastNotifiedAt,
            version: { increment: 1 },
          },
        });

        if (updated.count === 0) {
          throw new Error(
            `Optimistic concurrency conflict updating alert instance '${input.existingId}'.`,
          );
        }

        const refreshed = await tx.aiAlertInstance.findUniqueOrThrow({
          where: { id: input.existingId },
        });
        saved = refreshed;
      } else {
        saved = await tx.aiAlertInstance.create({
          data: {
            ruleId: input.ruleId,
            fingerprint: input.fingerprint,
            state: input.toState,
            severity: input.severity,
            consecutiveBreaches: input.consecutiveBreaches,
            consecutiveHealthy: input.consecutiveHealthy,
            reopenCount: input.reopenCount,
            summary: input.summary.slice(0, 512),
            lastObservedValue: input.lastObservedValue?.slice(0, 128) ?? null,
            lastEvaluationStatus: input.lastEvaluationStatus.slice(0, 48),
            lastEvaluatedAt: input.evaluatedAt,
            firedAt: input.firedAt,
            acknowledgedAt: input.acknowledgedAt,
            acknowledgedBy: input.acknowledgedBy,
            resolvedAt: input.resolvedAt,
            lastNotifiedAt: input.lastNotifiedAt,
          },
        });
      }

      if (input.fromState !== input.toState) {
        await tx.aiAlertTransition.create({
          data: {
            alertInstanceId: saved.id,
            ruleId: input.ruleId,
            fingerprint: input.fingerprint,
            fromState: input.fromState,
            toState: input.toState,
            severity: input.severity,
            reasonCode: input.reasonCode.slice(0, 64),
            summary: input.summary.slice(0, 512),
            notifyEligible: input.notifyEligible,
          },
        });
      }

      return this.mapInstance(saved);
    });
  }

  public async acknowledgeAlert(input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.aiAlertInstance.findUnique({
        where: { id: input.alertId },
      });
      if (!existing) {
        throw new Error(`Alert instance '${input.alertId}' not found.`);
      }
      if (existing.state === 'ACKNOWLEDGED') {
        return {
          instance: this.mapInstance(existing),
          transition: null,
          alreadyAcknowledged: true,
        };
      }
      if (existing.state !== 'FIRING') {
        throw new Error(
          `Cannot acknowledge alert '${input.alertId}' in state '${existing.state}'.`,
        );
      }

      const updated = await tx.aiAlertInstance.updateMany({
        where: { id: existing.id, version: existing.version, state: 'FIRING' },
        data: {
          state: 'ACKNOWLEDGED',
          acknowledgedAt: input.acknowledgedAt,
          acknowledgedBy: input.actorId,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new Error(`Optimistic concurrency conflict acknowledging alert '${input.alertId}'.`);
      }

      const refreshed = await tx.aiAlertInstance.findUniqueOrThrow({
        where: { id: existing.id },
      });
      const transition = await tx.aiAlertTransition.create({
        data: {
          alertInstanceId: refreshed.id,
          ruleId: refreshed.ruleId,
          fingerprint: refreshed.fingerprint,
          fromState: 'FIRING',
          toState: 'ACKNOWLEDGED',
          severity: refreshed.severity,
          reasonCode: 'OPERATOR_ACKNOWLEDGED',
          summary: input.summary.slice(0, 512),
          notifyEligible: false,
        },
      });

      return {
        instance: this.mapInstance(refreshed),
        transition: this.mapTransition(transition),
        alreadyAcknowledged: false,
      };
    });
  }

  public async recordTransition(input: RecordTransitionInput): Promise<AiAlertTransitionRecord> {
    const row = await this.prisma.aiAlertTransition.create({
      data: {
        alertInstanceId: input.alertInstanceId,
        ruleId: input.ruleId,
        fingerprint: input.fingerprint,
        fromState: input.fromState,
        toState: input.toState,
        severity: input.severity,
        reasonCode: input.reasonCode.slice(0, 64),
        summary: input.summary.slice(0, 512),
        notifyEligible: input.notifyEligible,
      },
    });
    return this.mapTransition(row);
  }

  public async findNotificationAttempt(
    transitionId: string,
    channel: string,
  ): Promise<AiAlertNotificationAttemptRecord | null> {
    const row = await this.prisma.aiAlertNotificationAttempt.findUnique({
      where: {
        uq_ai_alert_notif_transition_channel: { transitionId, channel },
      },
    });
    return row ? this.mapNotificationAttempt(row) : null;
  }

  public async recordNotificationAttempt(
    input: RecordNotificationAttemptInput,
  ): Promise<AiAlertNotificationAttemptRecord> {
    const row = await this.prisma.aiAlertNotificationAttempt.upsert({
      where: {
        uq_ai_alert_notif_transition_channel: {
          transitionId: input.transitionId,
          channel: input.channel,
        },
      },
      create: {
        transitionId: input.transitionId,
        alertInstanceId: input.alertInstanceId,
        ruleId: input.ruleId,
        channel: input.channel,
        status: input.status,
        attemptCount: input.attemptCount,
        maxAttempts: input.maxAttempts,
        errorCategory: input.errorCategory?.slice(0, 64) ?? null,
        nextRetryAt: input.nextRetryAt,
        sentAt: input.sentAt,
      },
      update: {
        status: input.status,
        attemptCount: input.attemptCount,
        errorCategory: input.errorCategory?.slice(0, 64) ?? null,
        nextRetryAt: input.nextRetryAt,
        sentAt: input.sentAt,
      },
    });
    return this.mapNotificationAttempt(row);
  }

  public async findPendingNotificationRetries(
    now: Date,
    limit = 20,
  ): Promise<AiAlertNotificationAttemptRecord[]> {
    const rows = await this.prisma.aiAlertNotificationAttempt.findMany({
      where: {
        status: 'RETRYABLE_FAILED',
        nextRetryAt: { lte: now },
      },
      orderBy: { nextRetryAt: 'asc' },
      take: limit,
    });
    return rows.map((row) => this.mapNotificationAttempt(row));
  }

  public async markInstanceNotified(alertInstanceId: string, notifiedAt: Date): Promise<void> {
    await this.prisma.aiAlertInstance.updateMany({
      where: { id: alertInstanceId },
      data: { lastNotifiedAt: notifiedAt },
    });
  }

  private mapNotificationAttempt(
    row: AiAlertNotificationAttempt,
  ): AiAlertNotificationAttemptRecord {
    return {
      id: row.id,
      transitionId: row.transitionId,
      alertInstanceId: row.alertInstanceId,
      ruleId: row.ruleId,
      channel: row.channel,
      status: row.status,
      attemptCount: row.attemptCount,
      maxAttempts: row.maxAttempts,
      errorCategory: row.errorCategory,
      nextRetryAt: row.nextRetryAt,
      sentAt: row.sentAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapInstance(row: AiAlertInstance): AiAlertInstanceRecord {
    return {
      id: row.id,
      ruleId: row.ruleId,
      fingerprint: row.fingerprint,
      state: row.state,
      severity: row.severity,
      consecutiveBreaches: row.consecutiveBreaches,
      consecutiveHealthy: row.consecutiveHealthy,
      reopenCount: row.reopenCount,
      summary: row.summary,
      lastObservedValue: row.lastObservedValue,
      lastEvaluationStatus: row.lastEvaluationStatus,
      lastEvaluatedAt: row.lastEvaluatedAt,
      firedAt: row.firedAt,
      acknowledgedAt: row.acknowledgedAt,
      acknowledgedBy: row.acknowledgedBy,
      resolvedAt: row.resolvedAt,
      lastNotifiedAt: row.lastNotifiedAt,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapTransition(row: AiAlertTransition): AiAlertTransitionRecord {
    return {
      id: row.id,
      alertInstanceId: row.alertInstanceId,
      ruleId: row.ruleId,
      fingerprint: row.fingerprint,
      fromState: row.fromState,
      toState: row.toState,
      severity: row.severity,
      reasonCode: row.reasonCode,
      summary: row.summary,
      notifyEligible: row.notifyEligible,
      createdAt: row.createdAt,
    };
  }
}
