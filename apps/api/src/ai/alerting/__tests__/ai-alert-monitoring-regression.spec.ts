import { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AiAlertInstanceRecord, IAiAlertRepositoryPort } from '@kinergy-platform/core';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AiAlertingController } from '../../controllers/ai-alerting.controller';
import { AiAlertLifecycleService } from '../ai-alert-lifecycle.service';
import { AiAlertRuleRegistryService } from '../ai-alert-rule-registry.service';

function makeAlertRecord(overrides: Partial<AiAlertInstanceRecord> = {}): AiAlertInstanceRecord {
  const now = new Date('2026-12-10T12:00:00.000Z');
  return {
    id: '00000000-0000-4000-8000-000000000001',
    ruleId: 'ALT-PROV-01',
    fingerprint: 'fp-prov-01',
    state: 'FIRING',
    severity: 'CRITICAL',
    consecutiveBreaches: 3,
    consecutiveHealthy: 0,
    reopenCount: 0,
    summary: 'Ollama provider unavailable',
    lastObservedValue: 'UNAVAILABLE',
    lastEvaluationStatus: 'BREACH',
    lastEvaluatedAt: now,
    firedAt: now,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    lastNotifiedAt: now,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function createAlertsTestApp(repo: IAiAlertRepositoryPort): Promise<INestApplication> {
  const registry = new AiAlertRuleRegistryService();
  const lifecycle = new AiAlertLifecycleService(registry, repo);

  const moduleRef = await Test.createTestingModule({
    controllers: [AiAlertingController],
    providers: [Reflector, { provide: AiAlertLifecycleService, useValue: lifecycle }],
  })
    .overrideGuard(AuthenticationGuard)
    .useValue({
      canActivate: (ctx: { switchToHttp: () => { getRequest: () => Record<string, unknown> } }) => {
        ctx.switchToHttp().getRequest().user = {
          userId: 'audit-user',
          roles: ['OWNER'],
          permissions: [PERMISSIONS.AI.CONVERSATIONS_AUDIT],
          tenantId: 'tenant-1',
        };
        return true;
      },
    })
    .overrideGuard(AuthorizationGuard)
    .useValue({ canActivate: () => true })
    .compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

function makeRepoMock(overrides: Partial<IAiAlertRepositoryPort> = {}): IAiAlertRepositoryPort {
  return {
    tryAcquireEvaluatorLease: jest.fn(),
    releaseEvaluatorLease: jest.fn(),
    findById: jest.fn(),
    findActiveByFingerprint: jest.fn(),
    findLatestByFingerprint: jest.fn(),
    listActive: jest.fn().mockResolvedValue([]),
    listHistory: jest.fn().mockResolvedValue([]),
    listNotificationAttempts: jest.fn().mockResolvedValue([]),
    listTransitions: jest.fn().mockResolvedValue([]),
    saveEvaluationOutcome: jest.fn(),
    recordTransition: jest.fn(),
    findNotificationAttempt: jest.fn().mockResolvedValue(null),
    recordNotificationAttempt: jest.fn(),
    acknowledgeAlert: jest.fn(),
    findPendingNotificationRetries: jest.fn().mockResolvedValue([]),
    markInstanceNotified: jest.fn(),
    ...overrides,
  };
}

describe('AI-11.8.10 Monitoring Alerts Regression Suite', () => {
  it('handles the 7-day query with empty alert telemetry', async () => {
    const repo = makeRepoMock();

    const app = await createAlertsTestApp(repo);
    try {
      const res = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .query({
          startAt: '2026-12-04T15:18:16.611Z',
          endAt: '2026-12-11T15:18:16.611Z',
        })
        .expect(200);

      expect(res.body.evaluatorStatus).toBe('AVAILABLE');
      expect(res.body.windowStartAt).toBe('2026-12-04T15:18:16.611Z');
      expect(res.body.windowEndAt).toBe('2026-12-11T15:18:16.611Z');
      expect(res.body.summary.activeCount).toBe(0);
      expect(res.body.activeAlerts).toEqual([]);
      expect(res.body.historicalAlerts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('filters resolved alerts to the 7-day window, tolerates unknown rules, and is idempotent across repeated calls', async () => {
    const active = makeAlertRecord({
      id: '00000000-0000-4000-8000-000000000010',
      ruleId: 'UNKNOWN-CUSTOM-RULE',
      state: 'FIRING',
      severity: 'ERROR',
    });
    const resolvedInWindow = makeAlertRecord({
      id: '00000000-0000-4000-8000-000000000011',
      state: 'RESOLVED',
      resolvedAt: new Date('2026-12-08T10:00:00.000Z'),
      updatedAt: new Date('2026-12-08T10:00:00.000Z'),
    });
    const resolvedOutsideWindow = makeAlertRecord({
      id: '00000000-0000-4000-8000-000000000012',
      state: 'RESOLVED',
      resolvedAt: new Date('2026-11-30T10:00:00.000Z'),
      updatedAt: new Date('2026-11-30T10:00:00.000Z'),
    });

    const repo = makeRepoMock({
      listActive: jest.fn().mockResolvedValue([active]),
      listHistory: jest.fn().mockResolvedValue([resolvedInWindow, resolvedOutsideWindow]),
    });

    const app = await createAlertsTestApp(repo);
    try {
      const query = {
        startAt: '2026-12-04T15:18:16.611Z',
        endAt: '2026-12-11T15:18:16.611Z',
      };
      const first = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .query(query)
        .expect(200);
      const second = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .query(query)
        .expect(200);

      expect(first.body.summary.activeCount).toBe(1);
      expect(first.body.summary.errorCount).toBe(1);
      expect(first.body.summary.recentlyResolvedCount).toBe(1);
      expect(first.body.activeAlerts[0].configuredThreshold).toBe('N/A');
      expect(second.body.summary).toEqual(first.body.summary);

      // Reversed or invalid date ranges should not crash
      const reversed = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .query({
          startAt: '2026-12-11T15:18:16.611Z',
          endAt: '2026-12-04T15:18:16.611Z',
        })
        .expect(200);
      expect(reversed.body.historicalAlerts).toEqual([]);

      await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .query({ startAt: 'not-a-date', endAt: 'also-invalid' })
        .expect(200);
    } finally {
      await app.close();
    }
  });

  it('maps Prisma P2021 missing-table failure through AiExceptionFilter to redacted 500 AI_INTERNAL_ERROR with correlationId', async () => {
    const prismaP2021 = Object.assign(
      new Error('The table `public.ai_alert_instances` does not exist in the current database.'),
      { code: 'P2021', clientVersion: '6.3.1' },
    );

    const repo = makeRepoMock({
      listActive: jest.fn().mockRejectedValue(prismaP2021),
    });

    const app = await createAlertsTestApp(repo);
    try {
      const correlationId = 'f17b19ec-219e-4e4d-a698-4e156bd44a08';
      const res = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .set('x-correlation-id', correlationId)
        .query({
          startAt: '2026-12-04T15:18:16.611Z',
          endAt: '2026-12-11T15:18:16.611Z',
        })
        .expect(500);

      expect(res.body.statusCode).toBe(500);
      expect(res.body.code).toBe('AI_INTERNAL_ERROR');
      expect(res.body.correlationId).toBe(correlationId);
      expect(res.body.retryable).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain('ai_alert_instances');
      expect(JSON.stringify(res.body)).not.toContain('P2021');
    } finally {
      await app.close();
    }
  });
});
