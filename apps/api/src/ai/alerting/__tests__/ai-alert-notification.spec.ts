import { createHmac } from 'crypto';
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
import { InAppAlertFeedChannelAdapter } from '../../adapters/alerting/in-app-alert-feed.adapter';
import {
  SignedWebhookAlertChannelAdapter,
  validateWebhookDestination,
} from '../../adapters/alerting/signed-webhook-alert.adapter';
import {
  AiAlertNotificationRouterService,
  AiAlertRuleRegistryService,
  DEFAULT_AI_ALERT_RULES,
  sanitizeNotificationText,
} from '../index';

class InMemoryNotificationAlertRepo implements IAiAlertRepositoryPort {
  public attempts = new Map<string, AiAlertNotificationAttemptRecord>();
  public notifiedInstances: Array<{ id: string; at: Date }> = [];
  private seq = 1;

  public async tryAcquireEvaluatorLease(): Promise<boolean> {
    return true;
  }
  public async releaseEvaluatorLease(): Promise<void> {}
  public async findActiveByFingerprint(): Promise<AiAlertInstanceRecord | null> {
    return null;
  }
  public async findLatestByFingerprint(): Promise<AiAlertInstanceRecord | null> {
    return null;
  }
  public async listActive(): Promise<AiAlertInstanceRecord[]> {
    return [];
  }
  public async listTransitions(): Promise<AiAlertTransitionRecord[]> {
    return [];
  }
  public async saveEvaluationOutcome(
    _input: SaveAlertEvaluationInput,
  ): Promise<AiAlertInstanceRecord> {
    throw new Error('Not needed in notification test');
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
    const key = `${input.transitionId}:${input.channel}`;
    const existing = this.attempts.get(key);
    const now = new Date();
    const record: AiAlertNotificationAttemptRecord = {
      id: existing?.id ?? `notif-${this.seq++}`,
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
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.attempts.set(key, record);
    return record;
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
    this.notifiedInstances.push({ id: alertInstanceId, at: notifiedAt });
  }

  public async findById(): Promise<AiAlertInstanceRecord | null> {
    return null;
  }

  public async listHistory(): Promise<AiAlertInstanceRecord[]> {
    return [];
  }

  public async listNotificationAttempts(): Promise<AiAlertNotificationAttemptRecord[]> {
    return [];
  }

  public async acknowledgeAlert(_input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult> {
    throw new Error('Not needed in notification test');
  }

  public async recordTransition(_input: RecordTransitionInput): Promise<AiAlertTransitionRecord> {
    throw new Error('Not needed in notification test');
  }
}

describe('AI-11.8.6 — Alert Notification Channels and Delivery Integration', () => {
  const rule = DEFAULT_AI_ALERT_RULES.find((r) => r.id === 'ALT-PROV-01')!;
  const registry = new AiAlertRuleRegistryService({ baseRules: [rule], disabledRuleIds: [] });

  function makeInstance(overrides: Partial<AiAlertInstanceRecord> = {}): AiAlertInstanceRecord {
    const now = new Date('2026-12-09T12:00:00.000Z');
    return {
      id: 'inst-1',
      ruleId: rule.id,
      fingerprint: 'ai:provider:unreachable:ollama',
      state: 'FIRING',
      severity: 'CRITICAL',
      consecutiveBreaches: 3,
      consecutiveHealthy: 0,
      reopenCount: 0,
      summary: 'Ollama unreachable',
      lastObservedValue: 'UNAVAILABLE',
      lastEvaluationStatus: 'BREACH',
      lastEvaluatedAt: now,
      firedAt: now,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      lastNotifiedAt: null,
      version: 2,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  function makeTransition(
    overrides: Partial<AiAlertTransitionRecord> = {},
  ): AiAlertTransitionRecord {
    return {
      id: 'trans-1',
      alertInstanceId: 'inst-1',
      ruleId: rule.id,
      fingerprint: 'ai:provider:unreachable:ollama',
      fromState: 'PENDING',
      toState: 'FIRING',
      severity: 'CRITICAL',
      reasonCode: 'PERSISTENCE_SATISFIED',
      summary: 'Ollama unreachable',
      notifyEligible: true,
      createdAt: new Date('2026-12-09T12:00:00.000Z'),
      ...overrides,
    };
  }

  it('delivers successfully to InAppFeed and SignedWebhook with valid HMAC signature', async () => {
    const repo = new InMemoryNotificationAlertRepo();
    const sentBodies: Array<{ body: string; headers: Record<string, string> }> = [];
    const secret = 'super-secret-signing-key-1234';

    const webhook = new SignedWebhookAlertChannelAdapter({
      webhookUrl: 'https://hooks.example.test/alerts',
      signingSecret: secret,
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBodies.push({
          body: String(init?.body ?? ''),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    });

    const router = new AiAlertNotificationRouterService(registry, repo, [
      new InAppAlertFeedChannelAdapter(),
      webhook,
    ]);

    await router.dispatchForTransition({
      rule,
      instance: makeInstance(),
      transition: makeTransition(),
      now: new Date('2026-12-09T12:00:00.000Z'),
    });

    expect((await repo.findNotificationAttempt('trans-1', 'IN_APP_FEED'))?.status).toBe('SENT');
    expect((await repo.findNotificationAttempt('trans-1', 'SIGNED_WEBHOOK'))?.status).toBe('SENT');
    expect(sentBodies).toHaveLength(1);
    const expectedSig = `sha256=${createHmac('sha256', secret).update(sentBodies[0]!.body).digest('hex')}`;
    expect(sentBodies[0]!.headers['X-Kinergy-Signature']).toBe(expectedSig);
    expect(repo.notifiedInstances).toHaveLength(1);
  });

  it('rejects invalid, non-HTTPS prod, embedded-credential, and metadata webhook destinations', () => {
    expect(validateWebhookDestination('not-a-url', 'production').valid).toBe(false);
    expect(validateWebhookDestination('http://hooks.example.com/a', 'production').valid).toBe(
      false,
    );
    expect(
      validateWebhookDestination('https://user:pass@hooks.example.com/a', 'production').valid,
    ).toBe(false);
    expect(validateWebhookDestination('https://169.254.169.254/latest', 'production').valid).toBe(
      false,
    );
    expect(validateWebhookDestination('http://127.0.0.1:9999/hook', 'development').valid).toBe(
      true,
    );
    expect(validateWebhookDestination('https://hooks.example.com/a', 'production').valid).toBe(
      true,
    );
  });

  it('classifies retryable (503/network) vs permanent (400) failures and exhausts bounded retries', async () => {
    const repo = new InMemoryNotificationAlertRepo();
    let statusCode = 503;

    const webhook = new SignedWebhookAlertChannelAdapter({
      webhookUrl: 'https://hooks.example.test/alerts',
      fetchFn: (async () => new Response(null, { status: statusCode })) as typeof fetch,
    });

    const router = new AiAlertNotificationRouterService(registry, repo, [webhook]);
    const t0 = new Date('2026-12-09T12:00:00.000Z');

    // Attempt 1 -> RETRYABLE_FAILED
    await router.dispatchForTransition({
      rule,
      instance: makeInstance(),
      transition: makeTransition({ id: 'trans-retry' }),
      now: t0,
    });
    let attempt = await repo.findNotificationAttempt('trans-retry', 'SIGNED_WEBHOOK');
    expect(attempt?.status).toBe('RETRYABLE_FAILED');
    expect(attempt?.attemptCount).toBe(1);

    // Attempt 2 (after 60s backoff) -> RETRYABLE_FAILED
    await router.processPendingRetries(new Date(t0.getTime() + 65_000));
    attempt = await repo.findNotificationAttempt('trans-retry', 'SIGNED_WEBHOOK');
    expect(attempt?.status).toBe('RETRYABLE_FAILED');
    expect(attempt?.attemptCount).toBe(2);

    // Attempt 3 (after 120s backoff) -> TERMINAL_FAILED (RETRY_EXHAUSTED)
    await router.processPendingRetries(new Date(t0.getTime() + 200_000));
    attempt = await repo.findNotificationAttempt('trans-retry', 'SIGNED_WEBHOOK');
    expect(attempt?.status).toBe('TERMINAL_FAILED');
    expect(attempt?.attemptCount).toBe(3);
    expect(attempt?.errorCategory).toBe('RETRY_EXHAUSTED');

    // Permanent 400 failure -> immediate TERMINAL_FAILED
    statusCode = 400;
    await router.dispatchForTransition({
      rule,
      instance: makeInstance(),
      transition: makeTransition({ id: 'trans-perm' }),
      now: t0,
    });
    expect((await repo.findNotificationAttempt('trans-perm', 'SIGNED_WEBHOOK'))?.status).toBe(
      'TERMINAL_FAILED',
    );
  });

  it('enforces idempotency, cooldown suppression, and recovery notifications', async () => {
    const repo = new InMemoryNotificationAlertRepo();
    let deliverCount = 0;

    const webhook = new SignedWebhookAlertChannelAdapter({
      webhookUrl: 'https://hooks.example.test/alerts',
      fetchFn: (async () => {
        deliverCount += 1;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const router = new AiAlertNotificationRouterService(registry, repo, [webhook]);
    const t0 = new Date('2026-12-09T12:00:00.000Z');

    // First dispatch + duplicate dispatch for same transitionId -> only 1 delivery
    await router.dispatchForTransition({
      rule,
      instance: makeInstance(),
      transition: makeTransition({ id: 'trans-idem' }),
      now: t0,
    });
    await router.dispatchForTransition({
      rule,
      instance: makeInstance(),
      transition: makeTransition({ id: 'trans-idem' }),
      now: new Date(t0.getTime() + 1_000),
    });
    expect(deliverCount).toBe(1);

    // New FIRING transition inside cooldown -> SUPPRESSED
    await router.dispatchForTransition({
      rule,
      instance: makeInstance({ lastNotifiedAt: t0 }),
      transition: makeTransition({ id: 'trans-cool' }),
      now: new Date(t0.getTime() + 60_000),
    });
    expect((await repo.findNotificationAttempt('trans-cool', 'SIGNED_WEBHOOK'))?.status).toBe(
      'SUPPRESSED',
    );
    expect(deliverCount).toBe(1);

    // RESOLVED transition inside cooldown -> delivers recovery notice
    await router.dispatchForTransition({
      rule,
      instance: makeInstance({
        state: 'RESOLVED',
        lastNotifiedAt: t0,
        resolvedAt: new Date(t0.getTime() + 120_000),
      }),
      transition: makeTransition({
        id: 'trans-resolved',
        fromState: 'FIRING',
        toState: 'RESOLVED',
        reasonCode: 'RECOVERY_HYSTERESIS_SATISFIED',
      }),
      now: new Date(t0.getTime() + 120_000),
    });
    expect((await repo.findNotificationAttempt('trans-resolved', 'SIGNED_WEBHOOK'))?.status).toBe(
      'SENT',
    );
    expect(deliverCount).toBe(2);
  });

  it('redacts secrets and isolates adapter exceptions without throwing', async () => {
    const clean = sanitizeNotificationText(
      'Failed Bearer abc.def.ghi postgresql://user:pass@localhost:5432/db password=secret123 at Foo.bar (file.ts:10)',
    );
    expect(clean).not.toContain('abc.def.ghi');
    expect(clean).not.toContain('pass@localhost');
    expect(clean).not.toContain('secret123');
    expect(clean).not.toContain('file.ts:10');

    const repo = new InMemoryNotificationAlertRepo();
    const explodingAdapter = {
      channel: 'SIGNED_WEBHOOK' as const,
      isConfigured: () => true,
      deliver: async () => {
        throw new Error('Unexpected provider crash');
      },
    };
    const router = new AiAlertNotificationRouterService(registry, repo, [explodingAdapter]);

    await expect(
      router.dispatchForTransition({
        rule,
        instance: makeInstance(),
        transition: makeTransition({ id: 'trans-err' }),
      }),
    ).resolves.toBeUndefined();
  });
});
