import { createHmac } from 'crypto';
import * as http from 'http';
import { INestApplication } from '@nestjs/common';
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
  IIngestionJobRepositoryPort,
  IngestionBacklogSummary,
  RecordNotificationAttemptInput,
  RecordTransitionInput,
  SaveAlertEvaluationInput,
} from '@kinergy-platform/core';
import { SecurityAuditService } from '../../../platform/audit';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { InAppAlertFeedChannelAdapter } from '../../adapters/alerting/in-app-alert-feed.adapter';
import { SignedWebhookAlertChannelAdapter } from '../../adapters/alerting/signed-webhook-alert.adapter';
import { AiAlertingController } from '../../controllers/ai-alerting.controller';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiOperationalHealthReport } from '../../observability/operational-health.types';
import { AiHealthService } from '../../services/ai-health.service';
import {
  AiAlertEvaluatorService,
  AiAlertLifecycleService,
  AiAlertNotificationRouterService,
  AiAlertRuleRegistryService,
  AiMetricWindowSamplerService,
  DEFAULT_AI_ALERT_RULES,
} from '../index';

class FullInMemoryAlertRepository implements IAiAlertRepositoryPort {
  public instances: AiAlertInstanceRecord[] = [];
  public transitions: AiAlertTransitionRecord[] = [];
  public attempts = new Map<string, AiAlertNotificationAttemptRecord>();
  public lease: { ownerId: string; expiresAtMs: number } | null = null;
  private seq = 1;

  public async tryAcquireEvaluatorLease(
    _leaseKey: string,
    ownerId: string,
    ttlMs: number,
    now = new Date(),
  ): Promise<boolean> {
    const nowMs = now.getTime();
    if (!this.lease || this.lease.expiresAtMs <= nowMs || this.lease.ownerId === ownerId) {
      this.lease = { ownerId, expiresAtMs: nowMs + ttlMs };
      return true;
    }
    return false;
  }

  public async releaseEvaluatorLease(_leaseKey: string, ownerId: string): Promise<void> {
    if (this.lease?.ownerId === ownerId) {
      this.lease = null;
    }
  }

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
    const list = this.instances.filter((i) => i.fingerprint === fingerprint);
    return list.length > 0 ? list[list.length - 1]! : null;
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
      id: input.existingId ?? `22222222-2222-4222-8222-${String(this.seq++).padStart(12, '0')}`,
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
      });
    }
    return saved;
  }

  public async acknowledgeAlert(input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult> {
    const idx = this.instances.findIndex((i) => i.id === input.alertId);
    if (idx === -1) throw new Error('Not found');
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

  public async findPendingNotificationRetries(
    now: Date,
    limit = 20,
  ): Promise<AiAlertNotificationAttemptRecord[]> {
    return Array.from(this.attempts.values())
      .filter(
        (a) =>
          a.status === 'RETRYABLE_FAILED' &&
          a.nextRetryAt !== null &&
          a.nextRetryAt.getTime() <= now.getTime(),
      )
      .slice(0, limit);
  }

  public async markInstanceNotified(alertInstanceId: string, notifiedAt: Date): Promise<void> {
    const idx = this.instances.findIndex((i) => i.id === alertInstanceId);
    if (idx >= 0) {
      this.instances[idx] = { ...this.instances[idx]!, lastNotifiedAt: notifiedAt };
    }
  }
}

describe('AI-11.8.9 — End-to-End Alerting Verification and Delivery Reliability', () => {
  let server: http.Server;
  let webhookUrl: string;
  let webhookStatus = 200;
  const webhookSecret = 'e2e-webhook-hmac-secret-123456';
  const receivedWebhooks: Array<{ body: string; signature: string | undefined }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (webhookStatus >= 200 && webhookStatus < 300) {
          receivedWebhooks.push({
            body,
            signature: req.headers['x-kinergy-signature'] as string | undefined,
          });
        }
        res.statusCode = webhookStatus;
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          webhookUrl = `http://127.0.0.1:${addr.port}/alerts`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    receivedWebhooks.length = 0;
    webhookStatus = 200;
  });

  function makeHealthReport(
    params: {
      provider?: 'AVAILABLE' | 'UNAVAILABLE';
      gpuPercent?: number | null;
      cpuPercent?: number;
      memPercent?: number;
      diskPercent?: number;
    } = {},
  ): AiOperationalHealthReport {
    return {
      enabled: true,
      overallStatus: params.provider === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'HEALTHY',
      capabilities: {
        generation: params.provider === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
        embedding: 'AVAILABLE',
      },
      provider: {
        providerId: 'ollama',
        providerType: 'ollama',
        connectivity: params.provider ?? 'AVAILABLE',
        version: '0.5.7',
        lastSuccessfulCheckAt: new Date().toISOString(),
        lastCheckedAt: new Date().toISOString(),
        lastFailureCategory: null,
        checkDurationMs: 5,
      },
      models: {
        llm: {
          configuredIdentifier: 'qwen3:4b',
          actualProviderIdentifier: 'qwen3:4b',
          versionOrRevision: null,
          digest: null,
          availability: 'AVAILABLE',
          loadedState: 'LOADED',
          lastSuccessfulVerificationAt: new Date().toISOString(),
          lastFailureCategory: null,
          verifiedAt: new Date().toISOString(),
        },
        embedding: {
          configuredIdentifier: 'bge-m3:latest',
          actualProviderIdentifier: 'bge-m3:latest',
          versionOrRevision: null,
          digest: null,
          availability: 'AVAILABLE',
          loadedState: 'LOADED',
          lastSuccessfulVerificationAt: new Date().toISOString(),
          lastFailureCategory: null,
          verifiedAt: new Date().toISOString(),
        },
      },
      inference: {
        llm: {
          status: 'SUCCESS',
          consecutiveFailures: 0,
          totalExecutions: 1,
          totalFailures: 0,
          lastDurationMs: 100,
          lastOutcomeAt: new Date().toISOString(),
          lastErrorCategory: null,
        },
        embedding: {
          status: 'SUCCESS',
          consecutiveFailures: 0,
          totalExecutions: 1,
          totalFailures: 0,
          lastDurationMs: 20,
          lastOutcomeAt: new Date().toISOString(),
          lastErrorCategory: null,
        },
      },
      resources: {
        status: 'AVAILABLE',
        gpuStatus:
          params.gpuPercent !== null && params.gpuPercent !== undefined
            ? 'AVAILABLE'
            : 'UNSUPPORTED',
        gpuReason: null,
        gpus: [],
        ollamaVramUsedBytes: null,
        system: null,
        collectedAt: new Date().toISOString(),
        freshness: { isStale: false, staleAfterMs: 60_000, ageMs: 100, cached: false },
      },
      freshness: {
        lastCheckedAt: new Date().toISOString(),
        lastSuccessfulCheckAt: new Date().toISOString(),
        isStale: false,
        staleAfterMs: 60_000,
        ageMs: 100,
        cached: false,
      },
      infrastructure: {
        overallStatus: 'HEALTHY',
        aiRuntime: {
          ollamaProcessStatus: 'RUNNING',
          ollamaProcessRestarted: false,
          apiStatus: params.provider ?? 'AVAILABLE',
          llmModelStatus: 'AVAILABLE',
          embeddingModelStatus: 'AVAILABLE',
          inferenceStatus: 'SUCCESS',
        },
        compute: {
          gpuStatus:
            params.gpuPercent !== null && params.gpuPercent !== undefined
              ? 'AVAILABLE'
              : 'UNSUPPORTED',
          gpuReason: null,
          gpus: [],
          cpuStatus: 'AVAILABLE',
          cpuUtilizationPercent: params.cpuPercent ?? 20,
          cpuCoreCount: 6,
          systemMemoryStatus: 'AVAILABLE',
          systemMemoryUtilizationPercent: params.memPercent ?? 40,
          collectedAt: new Date().toISOString(),
          freshness: { isStale: false, staleAfterMs: 60_000, ageMs: 100, cached: false },
        },
        storage: {
          status: 'AVAILABLE',
          volumes: [],
          collectedAt: new Date().toISOString(),
          freshness: { isStale: false, staleAfterMs: 60_000, ageMs: 100, cached: false },
        },
        containers: {
          status: 'UNSUPPORTED',
          daemonAvailable: null,
          runtime: 'DOCKER',
          selfContainerScoped: true,
          reason: null,
          services: [],
          collectedAt: null,
          freshness: { isStale: false, staleAfterMs: 60_000, ageMs: null, cached: false },
        },
        database: {
          postgresStatus: 'AVAILABLE',
          reachable: true,
          latencyMs: 2,
          activeConnections: 1,
          idleConnections: 2,
          maxConnections: 10,
          configuredPoolLimit: 10,
          poolExhausted: false,
          databaseSizeBytes: 1024,
          pgvectorStatus: 'AVAILABLE',
          extensionInstalled: true,
          extensionVersion: '0.8.7',
          schemaCompatible: true,
          vectorQueryHealthy: true,
          vectorQueryLatencyMs: 5,
          failureCategory: null,
          collectedAt: new Date().toISOString(),
          freshness: { isStale: false, staleAfterMs: 60_000, ageMs: 100, cached: false },
        },
        pressure: {
          overallPressure: 'NORMAL',
          assessedAt: new Date().toISOString(),
          dimensions: {
            cpu: {
              dimension: 'cpu',
              level: (params.cpuPercent ?? 20) >= 92 ? 'CRITICAL' : 'NORMAL',
              utilizationPercent: params.cpuPercent ?? 20,
              reason: null,
            },
            gpuMemory: {
              dimension: 'gpuMemory',
              level:
                params.gpuPercent === null || params.gpuPercent === undefined
                  ? 'UNKNOWN'
                  : params.gpuPercent >= 92
                    ? 'CRITICAL'
                    : 'NORMAL',
              utilizationPercent: params.gpuPercent ?? null,
              reason: null,
            },
            gpuUtilization: {
              dimension: 'gpuUtilization',
              level: 'UNKNOWN',
              utilizationPercent: null,
              reason: null,
            },
            systemMemory: {
              dimension: 'systemMemory',
              level: (params.memPercent ?? 40) >= 90 ? 'CRITICAL' : 'NORMAL',
              utilizationPercent: params.memPercent ?? 40,
              reason: null,
            },
            containerMemory: {
              dimension: 'containerMemory',
              level: 'UNKNOWN',
              utilizationPercent: null,
              reason: null,
            },
            disk: {
              dimension: 'disk',
              level: (params.diskPercent ?? 30) >= 90 ? 'CRITICAL' : 'NORMAL',
              utilizationPercent: params.diskPercent ?? 30,
              reason: null,
            },
            databasePool: {
              dimension: 'databasePool',
              level: 'NORMAL',
              utilizationPercent: 10,
              reason: null,
            },
          },
          bottlenecks: [],
        },
        timestamp: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    };
  }

  it('verifies full end-to-end alert flow: telemetry -> evaluator -> persistence -> local HTTP webhook -> dashboard API -> ACK -> recovery -> reopen', async () => {
    const repo = new FullInMemoryAlertRepository();
    const registry = new AiAlertRuleRegistryService({
      baseRules: DEFAULT_AI_ALERT_RULES,
      disabledRuleIds: [],
    });
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const sampler = new AiMetricWindowSamplerService(metrics);
    const auditEvents: Array<Record<string, unknown>> = [];
    const securityAudit = {
      record: async (e: Record<string, unknown>) => {
        auditEvents.push(e);
      },
    } as unknown as SecurityAuditService;

    const webhook = new SignedWebhookAlertChannelAdapter({
      webhookUrl,
      signingSecret: webhookSecret,
    });
    const router = new AiAlertNotificationRouterService(registry, repo, [
      new InAppAlertFeedChannelAdapter(),
      webhook,
    ]);
    const lifecycle = new AiAlertLifecycleService(registry, repo, router, securityAudit);

    let healthState = makeHealthReport({ provider: 'UNAVAILABLE', gpuPercent: 50 });
    const backlogState: IngestionBacklogSummary = {
      pendingUploaded: 0,
      retryPending: 0,
      running: 0,
      completed: 10,
      terminalFailed: 0,
      cancelled: 0,
      oldestPendingAgeMs: 0,
      completedInWindow: 10,
      windowMinutes: 15,
      lastCompletedAt: new Date(),
      measuredAt: new Date(),
    };

    const evaluator = new AiAlertEvaluatorService(
      registry,
      sampler,
      repo,
      { getOperationalHealthReport: async () => healthState } as unknown as AiHealthService,
      { getBacklogSummary: async () => backlogState } as unknown as IIngestionJobRepositoryPort,
      undefined,
      { enabled: false, evaluationIntervalMs: 30_000, leaseTtlMs: 25_000, instanceId: 'e2e-1' },
      router,
      lifecycle,
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [AiAlertingController],
      providers: [Reflector, { provide: AiAlertLifecycleService, useValue: lifecycle }],
    })
      .overrideGuard(AuthenticationGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().user = {
            userId: 'owner-e2e',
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

    const app: INestApplication = moduleRef.createNestApplication();
    await app.init();

    try {
      const t0 = 1_700_000_000_000;
      // 3 ticks of provider UNAVAILABLE -> ALT-PROV-01 fires and sends real local HTTP webhook
      await evaluator.evaluateCycle(new Date(t0));
      await evaluator.evaluateCycle(new Date(t0 + 30_000));
      await evaluator.evaluateCycle(new Date(t0 + 60_000));

      expect(receivedWebhooks).toHaveLength(1);
      const expectedSig = `sha256=${createHmac('sha256', webhookSecret).update(receivedWebhooks[0]!.body).digest('hex')}`;
      expect(receivedWebhooks[0]!.signature).toBe(expectedSig);
      const parsedWebhook = JSON.parse(receivedWebhooks[0]!.body) as {
        ruleId: string;
        alertState: string;
      };
      expect(parsedWebhook.ruleId).toBe('ALT-PROV-01');
      expect(parsedWebhook.alertState).toBe('FIRING');

      // Dashboard API reflects persisted FIRING alert
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/alerts')
        .expect(200);
      expect(listRes.body.evaluatorStatus).toBe('AVAILABLE');
      expect(listRes.body.summary.activeCount).toBe(1);
      expect(listRes.body.summary.criticalCount).toBe(1);
      const alertId = listRes.body.activeAlerts[0].id as string;

      // Acknowledge via HTTP endpoint -> records security audit event
      await request(app.getHttpServer())
        .post(`/api/v1/ai/monitoring/alerts/${alertId}/acknowledge`)
        .send({ note: 'Restarting ollama service manually' })
        .expect(200);
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.eventType).toBe('AI_ALERT_ACKNOWLEDGED');

      // Provider recovers for 2 ticks -> ACKNOWLEDGED -> RESOLVED + recovery webhook delivered
      healthState = makeHealthReport({ provider: 'AVAILABLE', gpuPercent: 50 });
      await evaluator.evaluateCycle(new Date(t0 + 90_000));
      await evaluator.evaluateCycle(new Date(t0 + 120_000));

      expect(receivedWebhooks).toHaveLength(2);
      const recoveryPayload = JSON.parse(receivedWebhooks[1]!.body) as {
        alertState: string;
        recoveryInfo: string;
      };
      expect(recoveryPayload.alertState).toBe('RESOLVED');
      expect(recoveryPayload.recoveryInfo).toContain('Recovered at');

      // Detail API shows full transition history & delivery attempts
      const detailRes = await request(app.getHttpServer())
        .get(`/api/v1/ai/monitoring/alerts/${alertId}`)
        .expect(200);
      expect(detailRes.body.alert.state).toBe('RESOLVED');
      expect(detailRes.body.transitions.length).toBeGreaterThanOrEqual(4);
      expect(detailRes.body.notificationAttempts.length).toBeGreaterThanOrEqual(2);

      // Reopen on new outage -> increments reopenCount
      healthState = makeHealthReport({ provider: 'UNAVAILABLE', gpuPercent: 50 });
      await evaluator.evaluateCycle(new Date(t0 + 150_000));
      const reopened = await repo.findActiveByFingerprint('ai:provider:unreachable:ollama');
      expect(reopened?.state).toBe('PENDING');
      expect(reopened?.reopenCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('verifies false-positive protection, lease crash recovery, and webhook retry recovery', async () => {
    const repo = new FullInMemoryAlertRepository();
    const registry = new AiAlertRuleRegistryService({
      baseRules: DEFAULT_AI_ALERT_RULES.filter((r) =>
        ['ALT-PROV-01', 'ALT-INF-02', 'ALT-ING-03'].includes(r.id),
      ),
      disabledRuleIds: [],
    });
    const sampler = new AiMetricWindowSamplerService(
      new AiMetricsService(undefined, { enabled: true }),
    );
    const webhook = new SignedWebhookAlertChannelAdapter({
      webhookUrl,
      signingSecret: webhookSecret,
    });
    const router = new AiAlertNotificationRouterService(registry, repo, [webhook]);

    let gpuPercent = 95;
    let pending = 120;
    const healthMock = {
      getOperationalHealthReport: async () =>
        makeHealthReport({ provider: 'AVAILABLE', gpuPercent }),
    } as unknown as AiHealthService;
    const backlogMock = {
      getBacklogSummary: async () => ({
        pendingUploaded: pending,
        retryPending: 0,
        running: 1,
        completed: 0,
        terminalFailed: 0,
        cancelled: 0,
        oldestPendingAgeMs: 1000,
        completedInWindow: 0,
        windowMinutes: 15,
        lastCompletedAt: new Date(),
        measuredAt: new Date(),
      }),
    } as unknown as IIngestionJobRepositoryPort;

    const evaluator = new AiAlertEvaluatorService(
      registry,
      sampler,
      repo,
      healthMock,
      backlogMock,
      undefined,
      { enabled: false, evaluationIntervalMs: 30_000, leaseTtlMs: 25_000, instanceId: 'e2e-2' },
      router,
    );

    const t0 = 1_700_000_000_000;
    // Brief 1-tick GPU & queue spike followed by recovery -> must NOT fire
    await evaluator.evaluateCycle(new Date(t0));
    expect((await repo.findActiveByFingerprint('ai:infra:gpu_memory'))?.state).toBe('PENDING');
    expect((await repo.findActiveByFingerprint('ai:ingestion:queue_depth'))?.state).toBe('PENDING');

    gpuPercent = 40;
    pending = 2;
    await evaluator.evaluateCycle(new Date(t0 + 60_000));
    expect((await repo.findLatestByFingerprint('ai:infra:gpu_memory'))?.state).toBe('INACTIVE');
    expect((await repo.findLatestByFingerprint('ai:ingestion:queue_depth'))?.state).toBe(
      'INACTIVE',
    );
    expect(receivedWebhooks).toHaveLength(0);

    // Simulate crashed replica holding expired lease -> evaluator recovers & acquires lease
    repo.lease = { ownerId: 'crashed-replica', expiresAtMs: t0 + 90_000 };
    webhookStatus = 503;
    gpuPercent = 96;
    for (let i = 0; i < 3; i += 1) {
      await evaluator.evaluateCycle(new Date(t0 + 120_000 + i * 60_000));
    }
    expect((await repo.findActiveByFingerprint('ai:infra:gpu_memory'))?.state).toBe('FIRING');
    expect(receivedWebhooks).toHaveLength(0);

    // Webhook recovers to 200 -> retry succeeds on next cycle
    webhookStatus = 200;
    await evaluator.evaluateCycle(new Date(t0 + 320_000));
    expect(receivedWebhooks).toHaveLength(1);
  });
});
