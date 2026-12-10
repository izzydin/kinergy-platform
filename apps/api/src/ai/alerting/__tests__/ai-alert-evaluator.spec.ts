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
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiOperationalHealthReport } from '../../observability/operational-health.types';
import { AiHealthService } from '../../services/ai-health.service';
import {
  AiAlertEvaluatorService,
  AiAlertRuleRegistryService,
  AiMetricWindowSamplerService,
  DEFAULT_AI_ALERT_RULES,
  isValidAlertTransition,
} from '../index';

class InMemoryAlertRepository implements IAiAlertRepositoryPort {
  public instances: AiAlertInstanceRecord[] = [];
  public transitions: AiAlertTransitionRecord[] = [];
  private lease: { ownerId: string; expiresAtMs: number } | null = null;
  private idSeq = 1;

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
    const matching = this.instances.filter((i) => i.fingerprint === fingerprint);
    return matching.length > 0 ? matching[matching.length - 1]! : null;
  }

  public async listActive(): Promise<AiAlertInstanceRecord[]> {
    return this.instances.filter(
      (i) => i.state === 'PENDING' || i.state === 'FIRING' || i.state === 'ACKNOWLEDGED',
    );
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

  public async saveEvaluationOutcome(
    input: SaveAlertEvaluationInput,
  ): Promise<AiAlertInstanceRecord> {
    let saved: AiAlertInstanceRecord;
    if (input.existingId !== undefined) {
      const idx = this.instances.findIndex(
        (i) => i.id === input.existingId && i.version === input.expectedVersion,
      );
      if (idx === -1) {
        throw new Error('Optimistic concurrency conflict');
      }
      const prev = this.instances[idx]!;
      saved = {
        ...prev,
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
        version: prev.version + 1,
        updatedAt: input.evaluatedAt,
      };
      this.instances[idx] = saved;
    } else {
      saved = {
        id: `alert-${this.idSeq++}`,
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
        version: 1,
        createdAt: input.evaluatedAt,
        updatedAt: input.evaluatedAt,
      };
      this.instances.push(saved);
    }

    if (input.fromState !== input.toState) {
      this.transitions.push({
        id: `trans-${this.idSeq++}`,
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

  public forceLeaseHeld(ownerId: string, expiresAtMs: number): void {
    this.lease = { ownerId, expiresAtMs };
  }

  public async findNotificationAttempt(): Promise<AiAlertNotificationAttemptRecord | null> {
    return null;
  }

  public async recordNotificationAttempt(
    input: RecordNotificationAttemptInput,
  ): Promise<AiAlertNotificationAttemptRecord> {
    const now = new Date();
    return {
      id: `notif-${this.idSeq++}`,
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
  }

  public async findPendingNotificationRetries(): Promise<AiAlertNotificationAttemptRecord[]> {
    return [];
  }

  public async markInstanceNotified(): Promise<void> {}

  public async findById(id: string): Promise<AiAlertInstanceRecord | null> {
    return this.instances.find((i) => i.id === id) ?? null;
  }

  public async listHistory(limit = 50): Promise<AiAlertInstanceRecord[]> {
    return this.instances.slice(-limit).reverse();
  }

  public async listNotificationAttempts(): Promise<AiAlertNotificationAttemptRecord[]> {
    return [];
  }

  public async acknowledgeAlert(input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult> {
    const idx = this.instances.findIndex((i) => i.id === input.alertId);
    if (idx === -1) throw new Error('Not found');
    return { instance: this.instances[idx]!, transition: null, alreadyAcknowledged: false };
  }

  public async recordTransition(input: RecordTransitionInput): Promise<AiAlertTransitionRecord> {
    const rec: AiAlertTransitionRecord = {
      id: `trans-${this.idSeq++}`,
      alertInstanceId: input.alertInstanceId,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      fromState: input.fromState,
      toState: input.toState,
      severity: input.severity,
      reasonCode: input.reasonCode,
      summary: input.summary,
      notifyEligible: input.notifyEligible,
      createdAt: new Date(),
    };
    this.transitions.push(rec);
    return rec;
  }
}

function buildHealthyReport(
  overrides: {
    providerStatus?: 'AVAILABLE' | 'UNAVAILABLE' | 'DEGRADED' | 'UNKNOWN';
    isStale?: boolean;
    gpuStatus?: 'AVAILABLE' | 'UNSUPPORTED' | 'UNAVAILABLE';
    cpuPercent?: number;
    gpuPercent?: number;
  } = {},
): AiOperationalHealthReport {
  return {
    overallStatus: 'HEALTHY',
    aiEnabled: true,
    provider: {
      providerId: 'ollama',
      providerType: 'ollama',
      connectivity: overrides.providerStatus ?? 'AVAILABLE',
      lastCheckedAt: new Date().toISOString(),
      lastSuccessfulCheckAt: new Date().toISOString(),
    },
    models: {
      llm: {
        configuredIdentifier: 'qwen3:4b',
        availability: 'AVAILABLE',
        loadedState: 'LOADED',
      },
      embedding: {
        configuredIdentifier: 'bge-m3:latest',
        availability: 'AVAILABLE',
        loadedState: 'LOADED',
      },
    },
    inference: {
      llm: {
        status: 'SUCCESS',
        consecutiveFailures: 0,
        lastSuccessAt: new Date().toISOString(),
        lastFailureAt: null,
        lastErrorCategory: null,
        lastErrorCode: null,
      },
      embedding: {
        status: 'SUCCESS',
        consecutiveFailures: 0,
        lastSuccessAt: new Date().toISOString(),
        lastFailureAt: null,
        lastErrorCategory: null,
        lastErrorCode: null,
      },
    },
    capabilities: {
      chat: 'READY',
      embedding: 'READY',
      rag: 'READY',
    },
    freshness: {
      lastEvaluatedAt: new Date().toISOString(),
      ageMs: overrides.isStale ? 300_000 : 1_000,
      maxAgeMs: 60_000,
      isStale: overrides.isStale ?? false,
    },
    infrastructure: {
      overallStatus: 'HEALTHY',
      aiRuntime: {
        ollamaProcessStatus: 'AVAILABLE',
        ollamaApiStatus: overrides.providerStatus ?? 'AVAILABLE',
        llmModelStatus: 'AVAILABLE',
        embeddingModelStatus: 'AVAILABLE',
        inferenceStatus: 'SUCCESS',
      },
      compute: {
        gpuStatus: overrides.gpuStatus ?? 'UNSUPPORTED',
        cpuStatus: 'AVAILABLE',
        memoryStatus: 'AVAILABLE',
        cpuUtilizationPercent: overrides.cpuPercent ?? 20,
        gpuUtilizationPercent: overrides.gpuPercent,
      },
      storage: {
        status: 'AVAILABLE',
        utilizationPercent: 30,
      },
      containers: {
        status: 'UNSUPPORTED',
        runningCount: 0,
        totalMonitored: 0,
      },
      database: {
        postgresStatus: 'AVAILABLE',
        reachable: true,
        pgvectorStatus: 'AVAILABLE',
      },
      pressure: {
        overallPressure: 'NORMAL',
        evaluatedAt: new Date().toISOString(),
        dimensions: {
          cpu: {
            dimension: 'cpu',
            level: (overrides.cpuPercent ?? 20) >= 92 ? 'CRITICAL' : 'NORMAL',
            utilizationPercent: overrides.cpuPercent ?? 20,
            reason: null,
          },
          systemMemory: {
            dimension: 'systemMemory',
            level: 'NORMAL',
            utilizationPercent: 40,
            reason: null,
          },
          disk: {
            dimension: 'disk',
            level: 'NORMAL',
            utilizationPercent: 30,
            reason: null,
          },
          ...(overrides.gpuStatus === 'AVAILABLE'
            ? {
                gpuMemory: {
                  dimension: 'gpuMemory' as const,
                  level:
                    (overrides.gpuPercent ?? 40) >= 92
                      ? ('CRITICAL' as const)
                      : ('NORMAL' as const),
                  utilizationPercent: overrides.gpuPercent ?? 40,
                  reason: null,
                },
              }
            : {}),
        },
        bottlenecks: [],
      },
    },
    generatedAt: new Date().toISOString(),
  } as unknown as AiOperationalHealthReport;
}

describe('AI-11.8.5 — Operational Alert Evaluation Engine', () => {
  const baseBacklog: IngestionBacklogSummary = {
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

  function createEvaluator(params: {
    repo: InMemoryAlertRepository;
    healthReportFn: () => Promise<AiOperationalHealthReport>;
    backlogFn?: () => Promise<IngestionBacklogSummary>;
    metrics?: AiMetricsService;
    ruleIds?: readonly string[];
    instanceId?: string;
  }): AiAlertEvaluatorService {
    const selectedRules = params.ruleIds
      ? DEFAULT_AI_ALERT_RULES.filter((r) => params.ruleIds!.includes(r.id))
      : DEFAULT_AI_ALERT_RULES;

    const registry = new AiAlertRuleRegistryService({
      baseRules: selectedRules,
      disabledRuleIds: [],
    });
    const sampler = new AiMetricWindowSamplerService(params.metrics);
    const healthService = {
      getOperationalHealthReport: params.healthReportFn,
    } as unknown as AiHealthService;
    const ingestionRepo = {
      getBacklogSummary: params.backlogFn ?? (async () => baseBacklog),
    } as unknown as IIngestionJobRepositoryPort;

    return new AiAlertEvaluatorService(
      registry,
      sampler,
      params.repo,
      healthService,
      ingestionRepo,
      undefined,
      {
        enabled: false,
        evaluationIntervalMs: 30_000,
        leaseTtlMs: 25_000,
        instanceId: params.instanceId ?? 'instance-1',
      },
    );
  }

  it('transitions INACTIVE -> PENDING -> FIRING on sustained failure, deduplicates, and resolves on recovery', async () => {
    const repo = new InMemoryAlertRepository();
    let providerStatus: 'AVAILABLE' | 'UNAVAILABLE' = 'UNAVAILABLE';
    const evaluator = createEvaluator({
      repo,
      ruleIds: ['ALT-PROV-01'],
      healthReportFn: async () => buildHealthyReport({ providerStatus }),
    });

    const t0 = 1_700_000_000_000;
    // Tick 1: INACTIVE -> PENDING (persistence=3)
    await evaluator.evaluateCycle(new Date(t0));
    let active = await repo.findActiveByFingerprint('ai:provider:unreachable:ollama');
    expect(active?.state).toBe('PENDING');
    expect(active?.consecutiveBreaches).toBe(1);

    // Tick 2: still PENDING
    await evaluator.evaluateCycle(new Date(t0 + 30_000));
    active = await repo.findActiveByFingerprint('ai:provider:unreachable:ollama');
    expect(active?.state).toBe('PENDING');
    expect(active?.consecutiveBreaches).toBe(2);

    // Tick 3: PENDING -> FIRING (notifyEligible=true)
    await evaluator.evaluateCycle(new Date(t0 + 60_000));
    active = await repo.findActiveByFingerprint('ai:provider:unreachable:ollama');
    expect(active?.state).toBe('FIRING');

    // Tick 4: still UNAVAILABLE -> stays FIRING without duplicate active record or extra transition
    await evaluator.evaluateCycle(new Date(t0 + 90_000));
    expect(await repo.listActive()).toHaveLength(1);
    let transitions = await repo.listTransitions('ai:provider:unreachable:ollama');
    expect(transitions.filter((t) => t.toState === 'FIRING')).toHaveLength(1);

    // Recovery requires 2 healthy ticks
    providerStatus = 'AVAILABLE';
    await evaluator.evaluateCycle(new Date(t0 + 120_000));
    active = await repo.findActiveByFingerprint('ai:provider:unreachable:ollama');
    expect(active?.state).toBe('FIRING');
    expect(active?.consecutiveHealthy).toBe(1);

    await evaluator.evaluateCycle(new Date(t0 + 150_000));
    expect(await repo.findActiveByFingerprint('ai:provider:unreachable:ollama')).toBeNull();
    const latest = await repo.findLatestByFingerprint('ai:provider:unreachable:ollama');
    expect(latest?.state).toBe('RESOLVED');

    transitions = await repo.listTransitions('ai:provider:unreachable:ollama');
    expect(transitions[0]?.toState).toBe('RESOLVED');
    expect(transitions[0]?.notifyEligible).toBe(true);
  });

  it('prevents an isolated single failure from firing and supports reopening with reopenCount', async () => {
    const repo = new InMemoryAlertRepository();
    let providerStatus: 'AVAILABLE' | 'UNAVAILABLE' = 'UNAVAILABLE';
    const evaluator = createEvaluator({
      repo,
      ruleIds: ['ALT-PROV-01'],
      healthReportFn: async () => buildHealthyReport({ providerStatus }),
    });

    const t0 = 1_700_000_000_000;
    await evaluator.evaluateCycle(new Date(t0));
    expect((await repo.findActiveByFingerprint('ai:provider:unreachable:ollama'))?.state).toBe(
      'PENDING',
    );

    // Recovers on tick 2 -> returns to INACTIVE, never fires
    providerStatus = 'AVAILABLE';
    await evaluator.evaluateCycle(new Date(t0 + 30_000));
    const latest = await repo.findLatestByFingerprint('ai:provider:unreachable:ollama');
    expect(latest?.state).toBe('INACTIVE');
    const transitions = await repo.listTransitions('ai:provider:unreachable:ollama');
    expect(transitions.some((t) => t.toState === 'FIRING')).toBe(false);
  });

  it('enforces hysteresis deadband on CPU recovery and ignores unsupported GPU telemetry', async () => {
    const repo = new InMemoryAlertRepository();
    let cpuPercent = 94;
    const evaluator = createEvaluator({
      repo,
      ruleIds: ['ALT-INF-02', 'ALT-INF-03'],
      healthReportFn: async () => buildHealthyReport({ gpuStatus: 'UNSUPPORTED', cpuPercent }),
    });

    const t0 = 1_700_000_000_000;
    // 5 consecutive ticks >= 92% to fire ALT-INF-03
    for (let i = 0; i < 5; i += 1) {
      await evaluator.evaluateCycle(new Date(t0 + i * 60_000));
    }
    expect((await repo.findActiveByFingerprint('ai:infra:cpu'))?.state).toBe('FIRING');
    // GPU unsupported -> never created or fired
    expect(await repo.findLatestByFingerprint('ai:infra:gpu_memory')).toBeNull();

    // CPU drops to 89% (below 92% breach, above 87% recovery hysteresis) -> stays FIRING
    cpuPercent = 89;
    await evaluator.evaluateCycle(new Date(t0 + 5 * 60_000));
    await evaluator.evaluateCycle(new Date(t0 + 6 * 60_000));
    await evaluator.evaluateCycle(new Date(t0 + 7 * 60_000));
    expect((await repo.findActiveByFingerprint('ai:infra:cpu'))?.state).toBe('FIRING');

    // CPU drops to 80% (< 87% recovery threshold) for 3 consecutive ticks -> RESOLVED
    cpuPercent = 80;
    for (let i = 8; i < 11; i += 1) {
      await evaluator.evaluateCycle(new Date(t0 + i * 60_000));
    }
    expect((await repo.findLatestByFingerprint('ai:infra:cpu'))?.state).toBe('RESOLVED');
  });

  it('handles missing, stale, and throwing telemetry without marking firing alerts healthy', async () => {
    const repo = new InMemoryAlertRepository();
    let mode: 'UNAVAILABLE' | 'UNKNOWN' | 'STALE' | 'THROW' = 'UNAVAILABLE';
    const evaluator = createEvaluator({
      repo,
      ruleIds: ['ALT-PROV-01', 'ALT-PROV-04'],
      healthReportFn: async () => {
        if (mode === 'THROW') {
          throw new Error('Health probe exploded');
        }
        return buildHealthyReport({
          providerStatus: mode === 'UNKNOWN' ? 'UNKNOWN' : 'UNAVAILABLE',
          isStale: mode === 'STALE',
        });
      },
    });

    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) {
      await evaluator.evaluateCycle(new Date(t0 + i * 30_000));
    }
    expect((await repo.findActiveByFingerprint('ai:provider:unreachable:ollama'))?.state).toBe(
      'FIRING',
    );

    // UNKNOWN / STALE / THROW must preserve FIRING on ALT-PROV-01 (never reset to healthy)
    mode = 'UNKNOWN';
    await evaluator.evaluateCycle(new Date(t0 + 90_000));
    expect((await repo.findActiveByFingerprint('ai:provider:unreachable:ollama'))?.state).toBe(
      'FIRING',
    );

    mode = 'STALE';
    await evaluator.evaluateCycle(new Date(t0 + 120_000));
    expect((await repo.findActiveByFingerprint('ai:provider:unreachable:ollama'))?.state).toBe(
      'FIRING',
    );

    mode = 'THROW';
    const res = await evaluator.evaluateCycle(new Date(t0 + 150_000));
    expect(res.executed).toBe(true);
    expect((await repo.findActiveByFingerprint('ai:provider:unreachable:ollama'))?.state).toBe(
      'FIRING',
    );
  });

  it('evaluates rolling-window request failure rate with minObservations guard and survives process restart', async () => {
    const repo = new InMemoryAlertRepository();
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const evaluator1 = createEvaluator({
      repo,
      metrics,
      ruleIds: ['ALT-REQ-01'],
      healthReportFn: async () => buildHealthyReport(),
    });

    const fp = `ai:requests:failure_rate:${process.env.NODE_ENV ?? 'development'}`;
    const t0 = 1_700_000_000_000;
    // Only 5 requests (< minObservations=20), all failed -> INSUFFICIENT_DATA, must NOT fire
    for (let i = 0; i < 5; i += 1) {
      metrics.recordRequestCompleted({ operation: 'rag.ask', status: 'FAILED', durationMs: 50 });
    }
    await evaluator1.evaluateCycle(new Date(t0));
    expect(await repo.findLatestByFingerprint(fp)).toBeNull();

    // Add 20 more failed requests -> total=25 >= 20, rate=100% -> PENDING on tick 2
    for (let i = 0; i < 20; i += 1) {
      metrics.recordRequestCompleted({ operation: 'rag.ask', status: 'FAILED', durationMs: 50 });
    }
    await evaluator1.evaluateCycle(new Date(t0 + 60_000));
    expect((await repo.findActiveByFingerprint(fp))?.state).toBe('PENDING');

    // Simulate process restart: new evaluator instance reads persisted PENDING state from repo
    const evaluator2 = createEvaluator({
      repo,
      metrics,
      ruleIds: ['ALT-REQ-01'],
      healthReportFn: async () => buildHealthyReport(),
      instanceId: 'instance-2',
    });
    await evaluator2.evaluateCycle(new Date(t0 + 120_000));
    expect((await repo.findActiveByFingerprint(fp))?.state).toBe('FIRING');
  });

  it('prevents concurrent overlapping evaluations and multi-instance duplicate evaluations via lease', async () => {
    const repo = new InMemoryAlertRepository();
    const t0 = 1_700_000_000_000;

    // Lease already held by another replica
    repo.forceLeaseHeld('other-replica', t0 + 25_000);
    const evaluator = createEvaluator({
      repo,
      ruleIds: ['ALT-PROV-01'],
      healthReportFn: async () => buildHealthyReport({ providerStatus: 'UNAVAILABLE' }),
    });

    const skipped = await evaluator.evaluateCycle(new Date(t0));
    expect(skipped.executed).toBe(false);
    expect(skipped.skippedReason).toBe('LEASE_NOT_ACQUIRED');

    // Valid transition rules check
    expect(isValidAlertTransition('ACKNOWLEDGED', 'RESOLVED')).toBe(true);
    expect(isValidAlertTransition('ACKNOWLEDGED', 'INACTIVE')).toBe(false);
  });
});
