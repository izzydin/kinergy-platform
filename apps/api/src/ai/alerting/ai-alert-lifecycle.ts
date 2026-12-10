import { AiAlertLifecycleState } from '@kinergy-platform/core';
import { AiAlertComparisonOperator, AiAlertRuleDefinition } from './ai-alert-rule.types';

export type TelemetryProbeOutcome =
  'BREACH' | 'HEALTHY' | 'MISSING' | 'STALE' | 'UNSUPPORTED' | 'INSUFFICIENT_DATA' | 'SOURCE_ERROR';

const ALLOWED_TRANSITIONS: Readonly<
  Record<AiAlertLifecycleState, readonly AiAlertLifecycleState[]>
> = {
  INACTIVE: ['INACTIVE', 'PENDING', 'SUPPRESSED'],
  PENDING: ['PENDING', 'FIRING', 'INACTIVE', 'SUPPRESSED'],
  FIRING: ['FIRING', 'ACKNOWLEDGED', 'RESOLVED', 'SUPPRESSED'],
  ACKNOWLEDGED: ['ACKNOWLEDGED', 'RESOLVED', 'SUPPRESSED'],
  RESOLVED: ['RESOLVED', 'PENDING', 'SUPPRESSED'],
  SUPPRESSED: ['SUPPRESSED', 'INACTIVE', 'PENDING'],
};

export function isValidAlertTransition(
  fromState: AiAlertLifecycleState,
  toState: AiAlertLifecycleState,
): boolean {
  return ALLOWED_TRANSITIONS[fromState].includes(toState);
}

export function evaluateComparison(
  observed: number | string | boolean,
  operator: AiAlertComparisonOperator,
  threshold: number | string | readonly string[],
): boolean {
  if (operator === 'IN') {
    return Array.isArray(threshold) && threshold.includes(String(observed));
  }
  if (operator === 'EQ') {
    return String(observed) === String(threshold);
  }
  if (typeof observed !== 'number' || typeof threshold !== 'number') {
    return false;
  }
  switch (operator) {
    case 'GT':
      return observed > threshold;
    case 'GTE':
      return observed >= threshold;
    case 'LT':
      return observed < threshold;
    case 'LTE':
      return observed <= threshold;
    default:
      return false;
  }
}

export interface AlertTransitionDecision {
  readonly fromState: AiAlertLifecycleState;
  readonly toState: AiAlertLifecycleState;
  readonly consecutiveBreaches: number;
  readonly consecutiveHealthy: number;
  readonly reopenCount: number;
  readonly firedAt: Date | null;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: Date | null;
  readonly reasonCode: string;
  readonly notifyEligible: boolean;
}

export function computeNextAlertLifecycle(params: {
  readonly rule: AiAlertRuleDefinition;
  readonly currentState: AiAlertLifecycleState;
  readonly currentBreaches: number;
  readonly currentHealthy: number;
  readonly currentReopenCount: number;
  readonly currentFiredAt: Date | null;
  readonly currentAcknowledgedAt: Date | null;
  readonly currentAcknowledgedBy: string | null;
  readonly currentResolvedAt: Date | null;
  readonly outcome: TelemetryProbeOutcome;
  readonly now: Date;
}): AlertTransitionDecision {
  const {
    rule,
    currentState,
    currentBreaches,
    currentHealthy,
    currentReopenCount,
    currentFiredAt,
    currentAcknowledgedAt,
    currentAcknowledgedBy,
    currentResolvedAt,
    outcome,
    now,
  } = params;

  if (outcome === 'UNSUPPORTED' && rule.missingDataPolicy === 'SUPPRESS_IF_UNSUPPORTED') {
    const targetState: AiAlertLifecycleState =
      currentState === 'FIRING' || currentState === 'ACKNOWLEDGED' ? 'SUPPRESSED' : 'INACTIVE';
    return {
      fromState: currentState,
      toState: targetState,
      consecutiveBreaches: 0,
      consecutiveHealthy: 0,
      reopenCount: currentReopenCount,
      firedAt: currentFiredAt,
      acknowledgedAt: currentAcknowledgedAt,
      acknowledgedBy: currentAcknowledgedBy,
      resolvedAt: currentResolvedAt,
      reasonCode: 'TELEMETRY_UNSUPPORTED',
      notifyEligible: false,
    };
  }

  if (
    outcome === 'MISSING' ||
    outcome === 'STALE' ||
    outcome === 'INSUFFICIENT_DATA' ||
    outcome === 'SOURCE_ERROR'
  ) {
    return {
      fromState: currentState,
      toState: currentState,
      consecutiveBreaches: currentBreaches,
      consecutiveHealthy: 0,
      reopenCount: currentReopenCount,
      firedAt: currentFiredAt,
      acknowledgedAt: currentAcknowledgedAt,
      acknowledgedBy: currentAcknowledgedBy,
      resolvedAt: currentResolvedAt,
      reasonCode: `TELEMETRY_${outcome}`,
      notifyEligible: false,
    };
  }

  if (outcome === 'BREACH') {
    const nextBreaches = currentBreaches + 1;
    if (
      currentState === 'INACTIVE' ||
      currentState === 'RESOLVED' ||
      currentState === 'SUPPRESSED'
    ) {
      const nextReopen = currentState === 'RESOLVED' ? currentReopenCount + 1 : currentReopenCount;
      const toState: AiAlertLifecycleState =
        nextBreaches >= rule.persistenceCount ? 'FIRING' : 'PENDING';
      return {
        fromState: currentState,
        toState,
        consecutiveBreaches: nextBreaches,
        consecutiveHealthy: 0,
        reopenCount: nextReopen,
        firedAt: toState === 'FIRING' ? now : null,
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        reasonCode:
          toState === 'FIRING' ? 'THRESHOLD_BREACHED_CONFIRMED' : 'THRESHOLD_BREACH_PENDING',
        notifyEligible: toState === 'FIRING' && !rule.routing.observeOnly,
      };
    }

    if (currentState === 'PENDING') {
      const toState: AiAlertLifecycleState =
        nextBreaches >= rule.persistenceCount ? 'FIRING' : 'PENDING';
      return {
        fromState: currentState,
        toState,
        consecutiveBreaches: nextBreaches,
        consecutiveHealthy: 0,
        reopenCount: currentReopenCount,
        firedAt: toState === 'FIRING' ? now : null,
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        reasonCode: toState === 'FIRING' ? 'PERSISTENCE_SATISFIED' : 'PERSISTENCE_PENDING',
        notifyEligible: toState === 'FIRING' && !rule.routing.observeOnly,
      };
    }

    // Already FIRING or ACKNOWLEDGED — remain in current state without re-triggering transition
    return {
      fromState: currentState,
      toState: currentState,
      consecutiveBreaches: nextBreaches,
      consecutiveHealthy: 0,
      reopenCount: currentReopenCount,
      firedAt: currentFiredAt,
      acknowledgedAt: currentAcknowledgedAt,
      acknowledgedBy: currentAcknowledgedBy,
      resolvedAt: currentResolvedAt,
      reasonCode: 'CONDITION_STILL_BREACHING',
      notifyEligible: false,
    };
  }

  // outcome === 'HEALTHY'
  const nextHealthy = currentHealthy + 1;
  if (currentState === 'PENDING') {
    return {
      fromState: currentState,
      toState: 'INACTIVE',
      consecutiveBreaches: 0,
      consecutiveHealthy: nextHealthy,
      reopenCount: currentReopenCount,
      firedAt: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      reasonCode: 'RECOVERED_BEFORE_FIRING',
      notifyEligible: false,
    };
  }

  if (currentState === 'FIRING' || currentState === 'ACKNOWLEDGED') {
    if (nextHealthy >= rule.recovery.consecutiveHealthyEvaluations) {
      return {
        fromState: currentState,
        toState: 'RESOLVED',
        consecutiveBreaches: 0,
        consecutiveHealthy: nextHealthy,
        reopenCount: currentReopenCount,
        firedAt: currentFiredAt,
        acknowledgedAt: currentAcknowledgedAt,
        acknowledgedBy: currentAcknowledgedBy,
        resolvedAt: now,
        reasonCode: 'RECOVERY_HYSTERESIS_SATISFIED',
        notifyEligible: rule.routing.notifyOnResolve && !rule.routing.observeOnly,
      };
    }
    return {
      fromState: currentState,
      toState: currentState,
      consecutiveBreaches: 0,
      consecutiveHealthy: nextHealthy,
      reopenCount: currentReopenCount,
      firedAt: currentFiredAt,
      acknowledgedAt: currentAcknowledgedAt,
      acknowledgedBy: currentAcknowledgedBy,
      resolvedAt: currentResolvedAt,
      reasonCode: 'RECOVERY_PENDING_HYSTERESIS',
      notifyEligible: false,
    };
  }

  return {
    fromState: currentState,
    toState: currentState,
    consecutiveBreaches: 0,
    consecutiveHealthy: nextHealthy,
    reopenCount: currentReopenCount,
    firedAt: currentFiredAt,
    acknowledgedAt: currentAcknowledgedAt,
    acknowledgedBy: currentAcknowledgedBy,
    resolvedAt: currentResolvedAt,
    reasonCode: 'HEALTHY',
    notifyEligible: false,
  };
}
