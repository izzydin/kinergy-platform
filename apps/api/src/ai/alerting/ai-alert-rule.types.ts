import { AiMetricName } from '../observability/ai-metrics.types';

export const AI_ALERT_SEVERITIES = ['INFO', 'WARNING', 'ERROR', 'CRITICAL'] as const;
export type AiAlertSeverity = (typeof AI_ALERT_SEVERITIES)[number];

export const AI_ALERT_CATEGORIES = [
  'PROVIDER_AVAILABILITY',
  'AI_REQUEST_PERFORMANCE',
  'INGESTION',
  'INFRASTRUCTURE',
] as const;
export type AiAlertCategory = (typeof AI_ALERT_CATEGORIES)[number];

export const AI_ALERT_SIGNAL_SOURCES = [
  'HEALTH_REPORT',
  'RESOURCE_PRESSURE',
  'METRIC_WINDOW',
  'INGESTION_REPORT',
] as const;
export type AiAlertSignalSource = (typeof AI_ALERT_SIGNAL_SOURCES)[number];

export const AI_ALERT_OPERATORS = ['GT', 'GTE', 'LT', 'LTE', 'EQ', 'IN'] as const;
export type AiAlertComparisonOperator = (typeof AI_ALERT_OPERATORS)[number];

export const AI_ALERT_NOTIFICATION_CHANNELS = [
  'IN_APP_FEED',
  'SIGNED_WEBHOOK',
  'SMTP_EMAIL',
] as const;
export type AiAlertNotificationChannel = (typeof AI_ALERT_NOTIFICATION_CHANNELS)[number];

export const AI_ALERT_MISSING_DATA_POLICIES = [
  'HOLD_AND_WARN_STALE',
  'INSUFFICIENT_DATA',
  'SUPPRESS_IF_UNSUPPORTED',
  'TREAT_AS_ZERO',
] as const;
export type AiAlertMissingDataPolicy = (typeof AI_ALERT_MISSING_DATA_POLICIES)[number];

export const SUPPORTED_HEALTH_SIGNAL_KEYS = [
  'provider.connectivityStatus',
  'models.llm.availability',
  'models.embedding.availability',
  'freshness.isStale',
  'infrastructure.database.reachable',
  'infrastructure.database.pgvectorAvailable',
] as const;

export const SUPPORTED_PRESSURE_SIGNAL_KEYS = [
  'gpuMemory',
  'gpuUtilization',
  'cpu',
  'systemMemory',
  'containerMemory',
  'disk',
  'databasePool',
] as const;

export const SUPPORTED_INGESTION_SIGNAL_KEYS = [
  'pendingJobs',
  'oldestPendingAgeMs',
  'exhaustedJobs',
  'failureRatePercent',
] as const;

export interface AiAlertCondition {
  readonly operator: AiAlertComparisonOperator;
  readonly threshold: number | string | readonly string[];
  readonly unit: 'ms' | 'percent' | 'count' | 'state' | 'boolean';
}

export interface AiAlertRecoveryCondition {
  readonly operator: AiAlertComparisonOperator;
  readonly threshold: number | string | readonly string[];
  readonly consecutiveHealthyEvaluations: number;
}

export interface AiAlertRoutingPolicy {
  readonly channels: readonly AiAlertNotificationChannel[];
  readonly cooldownMs: number;
  readonly notifyOnResolve: boolean;
  readonly escalateAfterMs?: number;
  readonly observeOnly?: boolean;
}

export interface AiAlertRuleDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: AiAlertCategory;
  readonly signalSource: AiAlertSignalSource;
  readonly signalKey: string;
  readonly metricName?: AiMetricName;
  readonly condition: AiAlertCondition;
  readonly observationWindowMs: number;
  readonly evaluationIntervalMs: number;
  readonly minObservations: number;
  readonly persistenceCount: number;
  readonly severity: AiAlertSeverity;
  readonly enabled: boolean;
  readonly provisional: boolean;
  readonly promotionCriteria?: string;
  readonly missingDataPolicy: AiAlertMissingDataPolicy;
  readonly recovery: AiAlertRecoveryCondition;
  readonly deduplicationKeyTemplate: string;
  readonly routing: AiAlertRoutingPolicy;
}

export interface AiAlertRuleOverride {
  readonly id: string;
  readonly enabled?: boolean;
  readonly severity?: AiAlertSeverity;
  readonly threshold?: number | string | readonly string[];
  readonly observationWindowMs?: number;
  readonly evaluationIntervalMs?: number;
  readonly minObservations?: number;
  readonly persistenceCount?: number;
  readonly provisional?: boolean;
  readonly promotionCriteria?: string;
}

export interface AiAlertRuleValidationError {
  readonly ruleId: string;
  readonly field: string;
  readonly message: string;
}
