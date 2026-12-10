import { AI_METRIC_NAMES } from '../observability/ai-metrics.types';
import {
  AI_ALERT_CATEGORIES,
  AI_ALERT_MISSING_DATA_POLICIES,
  AI_ALERT_NOTIFICATION_CHANNELS,
  AI_ALERT_OPERATORS,
  AI_ALERT_SEVERITIES,
  AI_ALERT_SIGNAL_SOURCES,
  AiAlertComparisonOperator,
  AiAlertRuleDefinition,
  AiAlertRuleValidationError,
  SUPPORTED_HEALTH_SIGNAL_KEYS,
  SUPPORTED_INGESTION_SIGNAL_KEYS,
  SUPPORTED_PRESSURE_SIGNAL_KEYS,
} from './ai-alert-rule.types';

export const MIN_EVALUATION_INTERVAL_MS = 5_000;
export const MAX_EVALUATION_INTERVAL_MS = 3_600_000;

const VALID_METRIC_NAMES = new Set<string>(Object.values(AI_METRIC_NAMES));
const VALID_HEALTH_KEYS = new Set<string>(SUPPORTED_HEALTH_SIGNAL_KEYS);
const VALID_PRESSURE_KEYS = new Set<string>(SUPPORTED_PRESSURE_SIGNAL_KEYS);
const VALID_INGESTION_KEYS = new Set<string>(SUPPORTED_INGESTION_SIGNAL_KEYS);

function isValidThresholdForUnit(
  operator: AiAlertComparisonOperator,
  threshold: number | string | readonly string[],
  unit: AiAlertRuleDefinition['condition']['unit'],
): boolean {
  if (operator === 'IN') {
    return (
      Array.isArray(threshold) &&
      threshold.length > 0 &&
      threshold.every((item) => typeof item === 'string' && item.trim().length > 0)
    );
  }
  if (unit === 'ms' || unit === 'count' || unit === 'percent') {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) {
      return false;
    }
    if (unit === 'percent' && threshold > 100) {
      return false;
    }
    return true;
  }
  return typeof threshold === 'string' && threshold.trim().length > 0;
}

export function validateAiAlertRule(
  rule: AiAlertRuleDefinition,
): readonly AiAlertRuleValidationError[] {
  const errors: AiAlertRuleValidationError[] = [];
  const ruleId = rule.id?.trim() || '<missing-id>';

  if (!rule.id || rule.id.trim().length === 0) {
    errors.push({ ruleId, field: 'id', message: 'Rule id must be a non-empty string.' });
  }
  if (!rule.name || rule.name.trim().length === 0) {
    errors.push({ ruleId, field: 'name', message: 'Rule name must be non-empty.' });
  }
  if (!AI_ALERT_CATEGORIES.includes(rule.category)) {
    errors.push({
      ruleId,
      field: 'category',
      message: `Unsupported alert category '${String(rule.category)}'.`,
    });
  }
  if (!AI_ALERT_SEVERITIES.includes(rule.severity)) {
    errors.push({
      ruleId,
      field: 'severity',
      message: `Invalid alert severity '${String(rule.severity)}'.`,
    });
  }
  if (!AI_ALERT_SIGNAL_SOURCES.includes(rule.signalSource)) {
    errors.push({
      ruleId,
      field: 'signalSource',
      message: `Unsupported signal source '${String(rule.signalSource)}'.`,
    });
  }

  if (rule.metricName !== undefined && !VALID_METRIC_NAMES.has(rule.metricName)) {
    errors.push({
      ruleId,
      field: 'metricName',
      message: `Unsupported telemetry metric reference '${String(rule.metricName)}'.`,
    });
  }

  if (rule.signalSource === 'METRIC_WINDOW' && !VALID_METRIC_NAMES.has(rule.signalKey)) {
    errors.push({
      ruleId,
      field: 'signalKey',
      message: `METRIC_WINDOW rule references unknown metric '${rule.signalKey}'.`,
    });
  } else if (rule.signalSource === 'HEALTH_REPORT' && !VALID_HEALTH_KEYS.has(rule.signalKey)) {
    errors.push({
      ruleId,
      field: 'signalKey',
      message: `HEALTH_REPORT rule references unsupported signal '${rule.signalKey}'.`,
    });
  } else if (
    rule.signalSource === 'RESOURCE_PRESSURE' &&
    !VALID_PRESSURE_KEYS.has(rule.signalKey)
  ) {
    errors.push({
      ruleId,
      field: 'signalKey',
      message: `RESOURCE_PRESSURE rule references unsupported dimension '${rule.signalKey}'.`,
    });
  } else if (
    rule.signalSource === 'INGESTION_REPORT' &&
    !VALID_INGESTION_KEYS.has(rule.signalKey)
  ) {
    errors.push({
      ruleId,
      field: 'signalKey',
      message: `INGESTION_REPORT rule references unsupported signal '${rule.signalKey}'.`,
    });
  }

  if (!AI_ALERT_OPERATORS.includes(rule.condition.operator)) {
    errors.push({
      ruleId,
      field: 'condition.operator',
      message: `Unsupported operator '${String(rule.condition.operator)}'.`,
    });
  }
  if (
    !isValidThresholdForUnit(rule.condition.operator, rule.condition.threshold, rule.condition.unit)
  ) {
    errors.push({
      ruleId,
      field: 'condition.threshold',
      message: 'Threshold is invalid for the configured operator and unit.',
    });
  }

  if (!Number.isFinite(rule.observationWindowMs) || rule.observationWindowMs <= 0) {
    errors.push({
      ruleId,
      field: 'observationWindowMs',
      message: 'Observation window must be a positive finite number.',
    });
  }
  if (
    !Number.isFinite(rule.evaluationIntervalMs) ||
    rule.evaluationIntervalMs < MIN_EVALUATION_INTERVAL_MS ||
    rule.evaluationIntervalMs > MAX_EVALUATION_INTERVAL_MS
  ) {
    errors.push({
      ruleId,
      field: 'evaluationIntervalMs',
      message: `Evaluation interval must be between ${MIN_EVALUATION_INTERVAL_MS}ms and ${MAX_EVALUATION_INTERVAL_MS}ms.`,
    });
  }
  if (!Number.isInteger(rule.minObservations) || rule.minObservations < 1) {
    errors.push({
      ruleId,
      field: 'minObservations',
      message: 'minObservations must be an integer >= 1.',
    });
  }
  if (!Number.isInteger(rule.persistenceCount) || rule.persistenceCount < 1) {
    errors.push({
      ruleId,
      field: 'persistenceCount',
      message: 'persistenceCount must be an integer >= 1.',
    });
  }

  if (!AI_ALERT_MISSING_DATA_POLICIES.includes(rule.missingDataPolicy)) {
    errors.push({
      ruleId,
      field: 'missingDataPolicy',
      message: `Unsupported missingDataPolicy '${String(rule.missingDataPolicy)}'.`,
    });
  }

  if (!AI_ALERT_OPERATORS.includes(rule.recovery.operator)) {
    errors.push({
      ruleId,
      field: 'recovery.operator',
      message: `Unsupported recovery operator '${String(rule.recovery.operator)}'.`,
    });
  }
  if (
    !isValidThresholdForUnit(rule.recovery.operator, rule.recovery.threshold, rule.condition.unit)
  ) {
    errors.push({
      ruleId,
      field: 'recovery.threshold',
      message: 'Recovery threshold is invalid for the configured operator and unit.',
    });
  }
  if (
    !Number.isInteger(rule.recovery.consecutiveHealthyEvaluations) ||
    rule.recovery.consecutiveHealthyEvaluations < 1
  ) {
    errors.push({
      ruleId,
      field: 'recovery.consecutiveHealthyEvaluations',
      message: 'consecutiveHealthyEvaluations must be an integer >= 1.',
    });
  }

  if (!rule.deduplicationKeyTemplate || rule.deduplicationKeyTemplate.trim().length === 0) {
    errors.push({
      ruleId,
      field: 'deduplicationKeyTemplate',
      message: 'deduplicationKeyTemplate must be non-empty.',
    });
  }

  if (rule.provisional && (!rule.promotionCriteria || rule.promotionCriteria.trim().length === 0)) {
    errors.push({
      ruleId,
      field: 'promotionCriteria',
      message: 'Provisional rules must define explicit promotionCriteria.',
    });
  }

  if (!Array.isArray(rule.routing.channels) || rule.routing.channels.length === 0) {
    errors.push({
      ruleId,
      field: 'routing.channels',
      message: 'At least one notification channel must be configured.',
    });
  } else {
    for (const channel of rule.routing.channels) {
      if (!AI_ALERT_NOTIFICATION_CHANNELS.includes(channel)) {
        errors.push({
          ruleId,
          field: 'routing.channels',
          message: `Unsupported notification channel '${String(channel)}'.`,
        });
      }
    }
  }
  if (!Number.isFinite(rule.routing.cooldownMs) || rule.routing.cooldownMs < 0) {
    errors.push({
      ruleId,
      field: 'routing.cooldownMs',
      message: 'routing.cooldownMs must be >= 0.',
    });
  }

  return errors;
}

export function validateAiAlertRules(
  rules: readonly AiAlertRuleDefinition[],
): readonly AiAlertRuleValidationError[] {
  const errors: AiAlertRuleValidationError[] = [];
  const seenIds = new Set<string>();

  for (const rule of rules) {
    const normalizedId = rule.id?.trim();
    if (normalizedId) {
      if (seenIds.has(normalizedId)) {
        errors.push({
          ruleId: normalizedId,
          field: 'id',
          message: `Duplicate alert rule id '${normalizedId}'.`,
        });
      }
      seenIds.add(normalizedId);
    }
    errors.push(...validateAiAlertRule(rule));
  }

  return errors;
}

export function validateAiAlertRulesOrThrow(rules: readonly AiAlertRuleDefinition[]): void {
  const errors = validateAiAlertRules(rules);
  if (errors.length > 0) {
    const summary = errors.map((e) => `[${e.ruleId}:${e.field}] ${e.message}`).join('; ');
    throw new Error(`Invalid AI alert rule configuration: ${summary}`);
  }
}
