import { BadRequestException, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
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
} from '@kinergy-platform/core';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../../platform/audit';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { InAppAlertFeedChannelAdapter } from '../../adapters/alerting/in-app-alert-feed.adapter';
import { AiAlertingController } from '../../controllers/ai-alerting.controller';
import {
  AiAlertLifecycleService,
  AiAlertNotificationRouterService,
  AiAlertRuleRegistryService,
  DEFAULT_AI_ALERT_RULES,
} from '../index';

class InMemoryLifecycleAlertRepo implements IAiAlertRepositoryPort {
  public instances: AiAlertInstanceRecord[] = [];
  public transitions: AiAlertTransitionRecord[] = [];
  public attempts = new Map<string, AiAlertNotificationAttemptRecord>();
  private seq = 1;

  public async tryAcquireEvaluatorLease(): Promise<boolean> {
    return true;
  }
  public async releaseEvaluatorLease(): Promise<void> {}

  public async findById(id: string): Promise<AiAlertInstanceRecord | null> {
    return this.instances.find((i) => i.id === id) ?? null;
  }

  public async findActiveByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null> {
    return (
      this.instances.find(
        (i) =>
          i.fingerprint === fingerprint &&
          (i.state === 'PENDING' || i.state === 'FIRING' || i.state === 'ACKNOWLEDGED'),
      ) ?? null
    );
  }

  public async findLatestByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null> {
    const matches = this.instances.filter((i) => i.fingerprint === fingerprint);
    return matches.length > 0 ? matches[matches.length - 1]! : null;
  }

  public async listActive(): Promise<AiAlertInstanceRecord[]> {
    return this.instances.filter(
      (i) => i.state === 'PENDING' || i.state === 'FIRING' || i.state === 'ACKNOWLEDGED',
    );
  }

  public async listHistory(limit = 50): Promise<AiAlertInstanceRecord[]> {
    return this.instances.slice(-limit).reverse();
  }

  public async listTransitions(
    fingerprint: string,
    limit = 50,
  ): Promise<AiAlertTransitionRecord[]> {
    return this.transitions
      .filter((t) => t.fingerprint === fingerprint)
      .slice(-limit)
      .reverse();
  }

  public async listNotificationAttempts(
    alertInstanceId: string,
  ): Promise<AiAlertNotificationAttemptRecord[]> {
    return Array.from(this.attempts.values()).filter((a) => a.alertInstanceId === alertInstanceId);
  }

  public async saveEvaluationOutcome(
    input: SaveAlertEvaluationInput,
  ): Promise<AiAlertInstanceRecord> {
    const idx = this.instances.findIndex((i) => i.id === input.existingId);
    const saved: AiAlertInstanceRecord = {
      id: input.existingId ?? `11111111-1111-4111-8111-${String(this.seq++).padStart(12, '0')}`,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      state: input.toState,
      severity: input.severity,
      consecutiveBreaches: input.consecutiveBreaches,
      consecutiveHealthy: input.consecutiveHealthy,
      reopenCount: input.reopenCount,
      summary: input.summary,
      lastObservedValue: input.lastObservedValue,
      lastEvaluationStatus: input.lastEvaluationStatus,
      lastEvaluatedAt: input.evaluatedAt,
      firedAt: input.firedAt,
      acknowledgedAt: input.acknowledgedAt,
      acknowledgedBy: input.acknowledgedBy,
      resolvedAt: input.resolvedAt,
      lastNotifiedAt: input.lastNotifiedAt,
      version: (idx >= 0 ? this.instances[idx]!.version : 0) + 1,
      createdAt: idx >= 0 ? this.instances[idx]!.createdAt : input.evaluatedAt,
      updatedAt: input.evaluatedAt,
    };
    if (idx >= 0) {
      this.instances[idx] = saved;
    } else {
      this.instances.push(saved);
    }
    if (input.fromState !== input.toState) {
      await this.recordTransition({
        alertInstanceId: saved.id,
        ruleId: input.ruleId,
        fingerprint: input.fingerprint,
        fromState: input.fromState,
        toState: input.toState,
        severity: input.severity,
        reasonCode: input.reasonCode,
        summary: input.summary,
        notifyEligible: input.notifyEligible,
        createdAt: input.evaluatedAt,
      } as RecordTransitionInput & { createdAt?: Date });
    }
    return saved;
  }

  public async acknowledgeAlert(input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult> {
    const idx = this.instances.findIndex((i) => i.id === input.alertId);
    if (idx === -1) {
      throw new Error('Not found');
    }
    const existing = this.instances[idx]!;
    if (existing.state === 'ACKNOWLEDGED') {
      return { instance: existing, transition: null, alreadyAcknowledged: true };
    }
    const updated: AiAlertInstanceRecord = {
      ...existing,
      state: 'ACKNOWLEDGED',
      acknowledgedAt: input.acknowledgedAt,
      acknowledgedBy: input.actorId,
      version: existing.version + 1,
      updatedAt: input.acknowledgedAt,
    };
    this.instances[idx] = updated;
    const transition = await this.recordTransition({
      alertInstanceId: updated.id,
      ruleId: updated.ruleId,
      fingerprint: updated.fingerprint,
      fromState: 'FIRING',
      toState: 'ACKNOWLEDGED',
      severity: updated.severity,
      reasonCode: 'OPERATOR_ACKNOWLEDGED',
      summary: input.summary,
      notifyEligible: false,
    });
    return { instance: updated, transition, alreadyAcknowledged: false };
  }

  public async recordTransition(
    input: RecordTransitionInput & { createdAt?: Date },
  ): Promise<AiAlertTransitionRecord> {
    const rec: AiAlertTransitionRecord = {
      id: `trans-${this.seq++}`,
      alertInstanceId: input.alertInstanceId,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      fromState: input.fromState,
      toState: input.toState,
      severity: input.severity,
      reasonCode: input.reasonCode,
      summary: input.summary,
      notifyEligible: input.notifyEligible,
      createdAt: input.createdAt ?? new Date(),
    };
    this.transitions.push(rec);
    return rec;
  }

  public async findNotificationAttempt(
    transitionId: string,
    channel: string,
  ): Promise<AiAlertNotificationAttemptRecord | null> {
    return this.attempts.get(`${transitionId}:${channel}`) ?? null;
  }

  public async recordNotificationAttempt(
    input: RecordNotificationAttemptInput,
  ): Promise<AiAlertNotificationAttemptRecord> {
    const now = new Date();
    const rec: AiAlertNotificationAttemptRecord = {
      id: `notif-${this.seq++}`,
      transitionId: input.transitionId,
      alertInstanceId: input.alertInstanceId,
      ruleId: input.ruleId,
      channel: input.channel,
      status: input.status,
      attemptCount: input.attemptCount,
      maxAttempts: input.maxAttempts,
      errorCategory: input.errorCategory,
      nextRetryAt: input.nextRetryAt,
      sentAt: input.sentAt,
      createdAt: now,
      updatedAt: now,
    };
    this.attempts.set(`${input.transitionId}:${input.channel}`, rec);
    return rec;
  }

  public async findPendingNotificationRetries(): Promise<AiAlertNotificationAttemptRecord[]> {
    return [];
  }

  public async markInstanceNotified(alertInstanceId: string, notifiedAt: Date): Promise<void> {
    const idx = this.instances.findIndex((i) => i.id === alertInstanceId);
    if (idx >= 0) {
      this.instances[idx] = { ...this.instances[idx]!, lastNotifiedAt: notifiedAt };
    }
  }
}

describe('AI-11.8.7 — Alert Lifecycle Management and Escalation Procedures', () => {
  const alertUuid = '11111111-1111-4111-8111-000000000001';
  const rule = DEFAULT_AI_ALERT_RULES.find((r) => r.id === 'ALT-PROV-01')!;
  const registry = new AiAlertRuleRegistryService({ baseRules: [rule], disabledRuleIds: [] });

  function seedFiringAlert(repo: InMemoryLifecycleAlertRepo, firedAt: Date): void {
    repo.instances.push({
      id: alertUuid,
      ruleId: 'ALT-PROV-01',
      fingerprint: 'ai:provider:unreachable:ollama',
      state: 'FIRING',
      severity: 'CRITICAL',
      consecutiveBreaches: 3,
      consecutiveHealthy: 0,
      reopenCount: 0,
      summary: 'Ollama unreachable',
      lastObservedValue: 'UNAVAILABLE',
      lastEvaluationStatus: 'BREACH',
      lastEvaluatedAt: firedAt,
      firedAt,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      lastNotifiedAt: firedAt,
      version: 2,
      createdAt: firedAt,
      updatedAt: firedAt,
    });
  }

  it('acknowledges FIRING alerts idempotently, records security audit, and rejects RESOLVED alerts', async () => {
    const repo = new InMemoryLifecycleAlertRepo();
    const t0 = new Date('2026-12-09T12:00:00.000Z');
    seedFiringAlert(repo, t0);

    const auditRecords: Array<Record<string, unknown>> = [];
    const mockAudit = {
      record: async (event: Record<string, unknown>) => {
        auditRecords.push(event);
      },
    } as unknown as SecurityAuditService;

    const router = new AiAlertNotificationRouterService(registry, repo, [
      new InAppAlertFeedChannelAdapter(),
    ]);
    const lifecycle = new AiAlertLifecycleService(registry, repo, router, mockAudit);

    // First acknowledgement
    const res1 = await lifecycle.acknowledgeAlert({
      alertId: alertUuid,
      actorId: 'admin-1',
      actorRoles: ['OWNER'],
      tenantId: 'tenant-1',
      note: 'Investigating Bearer secret123 ollama daemon',
      now: new Date(t0.getTime() + 60_000),
    });

    expect(res1.previousState).toBe('FIRING');
    expect(res1.newState).toBe('ACKNOWLEDGED');
    expect(res1.alreadyAcknowledged).toBe(false);
    expect(res1.alert.acknowledgedBy).toBe('admin-1');
    expect(auditRecords).toHaveLength(1);
    expect(auditRecords[0]?.eventType).toBe('AI_ALERT_ACKNOWLEDGED');

    const transitions = await repo.listTransitions('ai:provider:unreachable:ollama');
    expect(transitions[0]?.summary).not.toContain('secret123');

    // Repeated acknowledgement -> idempotent, no duplicate state transition
    const res2 = await lifecycle.acknowledgeAlert({
      alertId: alertUuid,
      actorId: 'admin-2',
    });
    expect(res2.alreadyAcknowledged).toBe(true);
    expect(res2.newState).toBe('ACKNOWLEDGED');
    expect(await repo.listTransitions('ai:provider:unreachable:ollama')).toHaveLength(1);

    // Resolution preserves history and rejects subsequent ACK
    await repo.saveEvaluationOutcome({
      existingId: alertUuid,
      expectedVersion: res2.alert.version,
      ruleId: 'ALT-PROV-01',
      fingerprint: 'ai:provider:unreachable:ollama',
      fromState: 'ACKNOWLEDGED',
      toState: 'RESOLVED',
      severity: 'CRITICAL',
      consecutiveBreaches: 0,
      consecutiveHealthy: 2,
      reopenCount: 0,
      summary: 'Recovered',
      lastObservedValue: 'AVAILABLE',
      lastEvaluationStatus: 'HEALTHY',
      evaluatedAt: new Date(t0.getTime() + 180_000),
      firedAt: t0,
      acknowledgedAt: res1.alert.acknowledgedAt,
      acknowledgedBy: 'admin-1',
      resolvedAt: new Date(t0.getTime() + 180_000),
      lastNotifiedAt: t0,
      reasonCode: 'RECOVERY_HYSTERESIS_SATISFIED',
      notifyEligible: true,
    });

    const history = await lifecycle.listAlerts({ includeResolved: true });
    expect(history).toHaveLength(1);
    expect(history[0]?.state).toBe('RESOLVED');

    await expect(
      lifecycle.acknowledgeAlert({ alertId: alertUuid, actorId: 'admin-1' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('escalates unacknowledged FIRING alerts after escalateAfterMs and stops on ACK or RESOLVED', async () => {
    const repo = new InMemoryLifecycleAlertRepo();
    const t0 = new Date('2026-12-09T12:00:00.000Z');
    seedFiringAlert(repo, t0);

    const router = new AiAlertNotificationRouterService(registry, repo, [
      new InAppAlertFeedChannelAdapter(),
    ]);
    const lifecycle = new AiAlertLifecycleService(registry, repo, router);

    // Before escalateAfterMs (1,800,000ms) -> 0 escalations
    expect(await lifecycle.evaluateEscalations(new Date(t0.getTime() + 600_000))).toBe(0);

    // At escalateAfterMs -> escalates once
    expect(await lifecycle.evaluateEscalations(new Date(t0.getTime() + 1_800_000))).toBe(1);
    // Inside cooldown -> does not spam
    expect(await lifecycle.evaluateEscalations(new Date(t0.getTime() + 1_900_000))).toBe(0);

    // After ACK -> stops escalating even past cooldown
    await lifecycle.acknowledgeAlert({
      alertId: alertUuid,
      actorId: 'admin-1',
      now: new Date(t0.getTime() + 2_000_000),
    });
    expect(await lifecycle.evaluateEscalations(new Date(t0.getTime() + 5_000_000))).toBe(0);
  });

  describe('HTTP RBAC Enforcement (AiAlertingController)', () => {
    let app: INestApplication;
    let currentUser: {
      userId: string;
      roles: string[];
      permissions: string[];
      tenantId: string;
    } | null = null;
    const repo = new InMemoryLifecycleAlertRepo();

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [AiAlertingController],
        providers: [
          Reflector,
          {
            provide: AiAlertLifecycleService,
            useFactory: () => new AiAlertLifecycleService(registry, repo),
          },
          { provide: SECURITY_AUDIT_SERVICE, useValue: { record: jest.fn() } },
        ],
      })
        .overrideGuard(AuthenticationGuard)
        .useValue({
          canActivate: (ctx: {
            switchToHttp: () => { getRequest: () => Record<string, unknown> };
          }) => {
            if (!currentUser) return false;
            ctx.switchToHttp().getRequest().user = currentUser;
            return true;
          },
        })
        .overrideGuard(AuthorizationGuard)
        .useValue({
          canActivate: (ctx: {
            switchToHttp: () => { getRequest: () => Record<string, unknown> };
          }) => {
            const req = ctx.switchToHttp().getRequest();
            const user = req.user as { permissions?: string[] } | undefined;
            return Boolean(user?.permissions?.includes(PERMISSIONS.AI.CONVERSATIONS_AUDIT));
          },
        })
        .compile();

      app = moduleRef.createNestApplication();
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    it('enforces ai.conversations.audit permission on list and acknowledge endpoints', async () => {
      repo.instances = [];
      seedFiringAlert(repo, new Date('2026-12-09T12:00:00.000Z'));

      // Unauthenticated -> 403/401
      currentUser = null;
      await request(app.getHttpServer())
        .post(`/api/v1/ai/monitoring/alerts/${alertUuid}/acknowledge`)
        .send({ note: 'Trying without auth' })
        .expect(403);

      // Ordinary clinician without ai.conversations.audit -> 403
      currentUser = {
        userId: 'clinician-1',
        roles: ['CLINICIAN'],
        permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY],
        tenantId: 'tenant-1',
      };
      await request(app.getHttpServer())
        .post(`/api/v1/ai/monitoring/alerts/${alertUuid}/acknowledge`)
        .send({ note: 'Unauthorized ack' })
        .expect(403);

      // Authorized admin with ai.conversations.audit -> 200
      currentUser = {
        userId: 'owner-1',
        roles: ['OWNER'],
        permissions: [PERMISSIONS.AI.CONVERSATIONS_AUDIT],
        tenantId: 'tenant-1',
      };
      const ackRes = await request(app.getHttpServer())
        .post(`/api/v1/ai/monitoring/alerts/${alertUuid}/acknowledge`)
        .send({ note: 'On-call acknowledged' })
        .expect(200);

      expect(ackRes.body.newState).toBe('ACKNOWLEDGED');
      expect(ackRes.body.alert.acknowledgedBy).toBe('owner-1');
    });
  });
});
