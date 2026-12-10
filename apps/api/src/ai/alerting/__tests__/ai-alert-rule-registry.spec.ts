import { envSchema } from '../../../config/env.validation';
import { AI_METRIC_NAMES } from '../../observability/ai-metrics.types';
import {
  AiAlertRuleDefinition,
  AiAlertRuleRegistryService,
  AiAlertSeverity,
  DEFAULT_AI_ALERT_RULES,
  MAX_EVALUATION_INTERVAL_MS,
  MIN_EVALUATION_INTERVAL_MS,
  validateAiAlertRule,
  validateAiAlertRules,
} from '../index';

function buildValidRule(overrides: Partial<AiAlertRuleDefinition> = {}): AiAlertRuleDefinition {
  return {
    id: 'ALT-TEST-01',
    name: 'Test Alert Rule',
    description: 'Synthetic rule for unit testing validation.',
    category: 'PROVIDER_AVAILABILITY',
    signalSource: 'HEALTH_REPORT',
    signalKey: 'provider.connectivityStatus',
    metricName: AI_METRIC_NAMES.PROVIDER_AVAILABILITY,
    condition: {
      operator: 'EQ',
      threshold: 'UNAVAILABLE',
      unit: 'state',
    },
    observationWindowMs: 60_000,
    evaluationIntervalMs: 30_000,
    minObservations: 1,
    persistenceCount: 2,
    severity: 'WARNING',
    enabled: true,
    provisional: false,
    missingDataPolicy: 'HOLD_AND_WARN_STALE',
    recovery: {
      operator: 'EQ',
      threshold: 'AVAILABLE',
      consecutiveHealthyEvaluations: 2,
    },
    deduplicationKeyTemplate: 'ai:test:{provider}',
    routing: {
      channels: ['IN_APP_FEED'],
      cooldownMs: 300_000,
      notifyOnResolve: true,
    },
    ...overrides,
  };
}

describe('AI-11.8.4 — Configurable Alert Rules and Severity Classification', () => {
  const originalDisabledEnv = process.env.AI_ALERT_DISABLED_RULES;

  afterEach(() => {
    if (originalDisabledEnv === undefined) {
      delete process.env.AI_ALERT_DISABLED_RULES;
    } else {
      process.env.AI_ALERT_DISABLED_RULES = originalDisabledEnv;
    }
  });

  it('validates the complete default alert catalog with zero errors and all four categories', () => {
    const errors = validateAiAlertRules(DEFAULT_AI_ALERT_RULES);
    expect(errors).toEqual([]);

    const registry = new AiAlertRuleRegistryService();
    const allRules = registry.getAllRules();
    expect(allRules.length).toBeGreaterThanOrEqual(18);

    const categories = new Set(allRules.map((r) => r.category));
    expect(categories).toEqual(
      new Set(['PROVIDER_AVAILABILITY', 'AI_REQUEST_PERFORMANCE', 'INGESTION', 'INFRASTRUCTURE']),
    );
  });

  it('classifies rules by configured severity without inferring from error strings', () => {
    const registry = new AiAlertRuleRegistryService();
    const criticalRules = registry.getRulesBySeverity('CRITICAL');
    const errorRules = registry.getRulesBySeverity('ERROR');
    const warningRules = registry.getRulesBySeverity('WARNING');

    expect(criticalRules.some((r) => r.id === 'ALT-PROV-01')).toBe(true);
    expect(criticalRules.some((r) => r.id === 'ALT-INF-01')).toBe(true);
    expect(errorRules.some((r) => r.id === 'ALT-PROV-03')).toBe(true);
    expect(warningRules.some((r) => r.id === 'ALT-PROV-04')).toBe(true);

    const invalidSeverityRule = buildValidRule({
      severity: 'FATAL' as unknown as AiAlertSeverity,
    });
    const errors = validateAiAlertRule(invalidSeverityRule);
    expect(errors.some((e) => e.field === 'severity')).toBe(true);
  });

  it('tracks provisional rules and rejects provisional rules without promotionCriteria', () => {
    const registry = new AiAlertRuleRegistryService();
    const provisional = registry.getProvisionalRules();
    expect(provisional.length).toBeGreaterThan(0);
    expect(provisional.every((r) => r.promotionCriteria && r.promotionCriteria.length > 0)).toBe(
      true,
    );

    const invalidProvisional = buildValidRule({
      provisional: true,
      promotionCriteria: '   ',
    });
    const errors = validateAiAlertRule(invalidProvisional);
    expect(errors.some((e) => e.field === 'promotionCriteria')).toBe(true);
  });

  it('excludes disabled rules from enabled and severity queries via options and env', () => {
    process.env.AI_ALERT_DISABLED_RULES = 'ALT-PROV-01, ALT-INF-02';
    const envParsed = envSchema.parse({ AI_ALERT_DISABLED_RULES: 'ALT-PROV-01,ALT-INF-02' });
    expect(envParsed.AI_ALERT_DISABLED_RULES).toBe('ALT-PROV-01,ALT-INF-02');

    const registry = new AiAlertRuleRegistryService();
    expect(registry.getRuleById('ALT-PROV-01')?.enabled).toBe(false);
    expect(registry.getRuleById('ALT-INF-02')?.enabled).toBe(false);
    expect(registry.getEnabledRules().some((r) => r.id === 'ALT-PROV-01')).toBe(false);
    expect(registry.getRulesBySeverity('CRITICAL').some((r) => r.id === 'ALT-PROV-01')).toBe(false);

    const overrideRegistry = new AiAlertRuleRegistryService({
      disabledRuleIds: ['ALT-REQ-01'],
    });
    expect(overrideRegistry.getEnabledRules().some((r) => r.id === 'ALT-REQ-01')).toBe(false);
    expect(overrideRegistry.getRuleById('ALT-PROV-01')?.enabled).toBe(true);
  });

  it('rejects invalid thresholds across numeric, percent, and IN operators', () => {
    const negativeMs = buildValidRule({
      signalSource: 'METRIC_WINDOW',
      signalKey: AI_METRIC_NAMES.REQUEST_DURATION_MS,
      condition: { operator: 'GT', threshold: -10, unit: 'ms' },
      recovery: { operator: 'LT', threshold: 100, consecutiveHealthyEvaluations: 2 },
    });
    expect(validateAiAlertRule(negativeMs).some((e) => e.field === 'condition.threshold')).toBe(
      true,
    );

    const overHundredPercent = buildValidRule({
      signalSource: 'RESOURCE_PRESSURE',
      signalKey: 'cpu',
      condition: { operator: 'GTE', threshold: 105, unit: 'percent' },
      recovery: {
        operator: 'LT',
        threshold: 80,
        consecutiveHealthyEvaluations: 2,
      },
    });
    expect(
      validateAiAlertRule(overHundredPercent).some((e) => e.field === 'condition.threshold'),
    ).toBe(true);

    const emptyInArray = buildValidRule({
      condition: { operator: 'IN', threshold: [], unit: 'state' },
    });
    expect(validateAiAlertRule(emptyInArray).some((e) => e.field === 'condition.threshold')).toBe(
      true,
    );
  });

  it('rejects invalid observation windows, evaluation intervals, and recovery counts', () => {
    const invalidWindow = buildValidRule({ observationWindowMs: 0 });
    expect(validateAiAlertRule(invalidWindow).some((e) => e.field === 'observationWindowMs')).toBe(
      true,
    );

    const tooFastInterval = buildValidRule({
      evaluationIntervalMs: MIN_EVALUATION_INTERVAL_MS - 1,
    });
    expect(
      validateAiAlertRule(tooFastInterval).some((e) => e.field === 'evaluationIntervalMs'),
    ).toBe(true);

    const tooSlowInterval = buildValidRule({
      evaluationIntervalMs: MAX_EVALUATION_INTERVAL_MS + 1,
    });
    expect(
      validateAiAlertRule(tooSlowInterval).some((e) => e.field === 'evaluationIntervalMs'),
    ).toBe(true);

    const invalidRecoveryCount = buildValidRule({
      recovery: { operator: 'EQ', threshold: 'AVAILABLE', consecutiveHealthyEvaluations: 0 },
    });
    expect(
      validateAiAlertRule(invalidRecoveryCount).some(
        (e) => e.field === 'recovery.consecutiveHealthyEvaluations',
      ),
    ).toBe(true);
  });

  it('rejects duplicate rule identifiers and missing/unsupported telemetry references', () => {
    const r1 = buildValidRule({ id: 'ALT-DUP-01' });
    const r2 = buildValidRule({ id: 'ALT-DUP-01' });
    const dupErrors = validateAiAlertRules([r1, r2]);
    expect(dupErrors.some((e) => e.message.includes('Duplicate alert rule id'))).toBe(true);

    const badMetricRef = buildValidRule({
      signalSource: 'METRIC_WINDOW',
      signalKey: 'ai_nonexistent_metric',
      metricName:
        'ai_nonexistent_metric' as unknown as typeof AI_METRIC_NAMES.PROVIDER_AVAILABILITY,
    });
    const metricErrors = validateAiAlertRule(badMetricRef);
    expect(metricErrors.some((e) => e.field === 'metricName')).toBe(true);
    expect(metricErrors.some((e) => e.field === 'signalKey')).toBe(true);

    const badHealthKey = buildValidRule({
      signalSource: 'HEALTH_REPORT',
      signalKey: 'unknown.health.path',
    });
    expect(validateAiAlertRule(badHealthKey).some((e) => e.field === 'signalKey')).toBe(true);

    expect(() => new AiAlertRuleRegistryService({ baseRules: [r1, r2] })).toThrow(
      /Invalid AI alert rule configuration/,
    );
  });

  it('applies valid rule overrides cleanly and validates eagerly on construction', () => {
    const registry = new AiAlertRuleRegistryService({
      overrides: [
        {
          id: 'ALT-REQ-01',
          threshold: 15,
          severity: 'ERROR',
          provisional: false,
          minObservations: 30,
        },
      ],
    });

    const updated = registry.getRuleById('ALT-REQ-01');
    expect(updated?.condition.threshold).toBe(15);
    expect(updated?.severity).toBe('ERROR');
    expect(updated?.provisional).toBe(false);
    expect(updated?.minObservations).toBe(30);

    expect(
      () =>
        new AiAlertRuleRegistryService({
          overrides: [{ id: 'ALT-REQ-01', observationWindowMs: -5 }],
        }),
    ).toThrow(/Invalid AI alert rule configuration/);
  });
});
