import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../../observability/ai-metrics.types';

export interface SchedulingOperationalAlert {
  readonly code:
    | 'UNRESOLVED_OUTCOME_UNKNOWN'
    | 'HIGH_GRAPH_FAILURE_RATE'
    | 'TOOL_TIMEOUT_SPIKE'
    | 'SECURITY_DENIAL_DETECTED';
  readonly severity: 'WARNING' | 'CRITICAL';
  readonly message: string;
  readonly observedValue: number;
}

export interface SchedulingOperationalReport {
  readonly generatedAtIso: string;
  readonly workflowHealth: {
    readonly totalExecutions: number;
    readonly completedExecutions: number;
    readonly interruptedExecutions: number;
    readonly resumedExecutions: number;
    readonly failedExecutions: number;
  };
  readonly toolHealth: {
    readonly totalToolCalls: number;
    readonly successfulToolCalls: number;
    readonly timeoutToolCalls: number;
    readonly limitExceededCalls: number;
    readonly totalRetries: number;
  };
  readonly businessOperationHealth: {
    readonly createdCount: number;
    readonly rescheduledCount: number;
    readonly cancelledCount: number;
    readonly alreadyCompletedCount: number;
    readonly conflictCount: number;
    readonly staleStateCount: number;
    readonly outcomeUnknownCount: number;
    readonly domainValidationRejectedCount: number;
  };
  readonly securityHealth: {
    readonly totalSecurityEvents: number;
    readonly byReasonCode: Readonly<Record<string, number>>;
  };
  readonly serviceIndicators: {
    readonly workflowCompletionRate: number | null;
    readonly toolSuccessRate: number | null;
    readonly unknownOutcomeRate: number | null;
  };
  readonly activeAlerts: readonly SchedulingOperationalAlert[];
}

/**
 * Aggregates AI-11 scheduling metrics into a zero-PII operational report and alert summary (AI-13.9.6).
 */
@Injectable()
export class SchedulingOperationalMonitoringService {
  constructor(
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public buildOperationalReport(): SchedulingOperationalReport {
    const reg = this.metricsService?.getRegistry();

    const graphSnap = reg?.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_GRAPH_EXECUTIONS_TOTAL);
    const toolSnap = reg?.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_TOOL_CALLS_TOTAL);
    const retrySnap = reg?.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_TOOL_RETRIES_TOTAL);
    const opSnap = reg?.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_OPERATIONS_TOTAL);
    const secSnap = reg?.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_SECURITY_EVENTS_TOTAL);

    let totalExecutions = 0;
    let completedExecutions = 0;
    let interruptedExecutions = 0;
    let resumedExecutions = 0;
    let failedExecutions = 0;

    for (const s of graphSnap?.scalarSeries ?? []) {
      totalExecutions += s.value;
      if (s.labels['status'] === 'COMPLETED') completedExecutions += s.value;
      if (s.labels['status'] === 'INTERRUPTED') interruptedExecutions += s.value;
      if (s.labels['status'] === 'FAILED') failedExecutions += s.value;
      if (s.labels['disposition'] === 'RESUMED_INTERRUPTED_WORKFLOW') resumedExecutions += s.value;
    }

    let totalToolCalls = 0;
    let successfulToolCalls = 0;
    let timeoutToolCalls = 0;
    let limitExceededCalls = 0;

    for (const s of toolSnap?.scalarSeries ?? []) {
      totalToolCalls += s.value;
      if (s.labels['outcome'] === 'SUCCESS') successfulToolCalls += s.value;
      if (s.labels['outcome'] === 'TOOL_TIMEOUT') timeoutToolCalls += s.value;
      if (s.labels['outcome'] === 'TOOL_LIMIT_EXCEEDED') limitExceededCalls += s.value;
    }

    const totalRetries = (retrySnap?.scalarSeries ?? []).reduce((acc, s) => acc + s.value, 0);

    let createdCount = 0;
    let rescheduledCount = 0;
    let cancelledCount = 0;
    let alreadyCompletedCount = 0;
    let conflictCount = 0;
    let staleStateCount = 0;
    let outcomeUnknownCount = 0;
    let domainValidationRejectedCount = 0;
    let totalMutatingAttempts = 0;

    for (const s of opSnap?.scalarSeries ?? []) {
      totalMutatingAttempts += s.value;
      switch (s.labels['outcome']) {
        case 'CREATED':
          createdCount += s.value;
          break;
        case 'RESCHEDULED':
          rescheduledCount += s.value;
          break;
        case 'CANCELLED':
          cancelledCount += s.value;
          break;
        case 'ALREADY_COMPLETED':
          alreadyCompletedCount += s.value;
          break;
        case 'SLOT_CONFLICT':
          conflictCount += s.value;
          break;
        case 'STALE_APPOINTMENT_STATE':
          staleStateCount += s.value;
          break;
        case 'OUTCOME_UNKNOWN':
          outcomeUnknownCount += s.value;
          break;
        case 'VALIDATION_FAILED':
        case 'APPOINTMENT_NOT_ELIGIBLE':
          domainValidationRejectedCount += s.value;
          break;
      }
    }

    let totalSecurityEvents = 0;
    const byReasonCode: Record<string, number> = {};
    for (const s of secSnap?.scalarSeries ?? []) {
      totalSecurityEvents += s.value;
      const reason = s.labels['reason_code'] ?? 'UNKNOWN';
      byReasonCode[reason] = (byReasonCode[reason] ?? 0) + s.value;
    }

    const workflowCompletionRate =
      totalExecutions > 0 ? Number((completedExecutions / totalExecutions).toFixed(4)) : null;
    const toolSuccessRate =
      totalToolCalls > 0 ? Number((successfulToolCalls / totalToolCalls).toFixed(4)) : null;
    const unknownOutcomeRate =
      totalMutatingAttempts > 0
        ? Number((outcomeUnknownCount / totalMutatingAttempts).toFixed(4))
        : null;

    const activeAlerts: SchedulingOperationalAlert[] = [];
    if (outcomeUnknownCount > 0) {
      activeAlerts.push({
        code: 'UNRESOLVED_OUTCOME_UNKNOWN',
        severity: 'CRITICAL',
        message: 'One or more consequential scheduling operations ended in OUTCOME_UNKNOWN.',
        observedValue: outcomeUnknownCount,
      });
    }
    if (totalSecurityEvents > 0) {
      activeAlerts.push({
        code: 'SECURITY_DENIAL_DETECTED',
        severity: 'WARNING',
        message: 'Scheduling security boundary denials or tool-limit violations observed.',
        observedValue: totalSecurityEvents,
      });
    }
    if (timeoutToolCalls > 0) {
      activeAlerts.push({
        code: 'TOOL_TIMEOUT_SPIKE',
        severity: 'WARNING',
        message: 'Scheduling tool timeouts observed.',
        observedValue: timeoutToolCalls,
      });
    }
    if (totalExecutions >= 5 && failedExecutions / totalExecutions > 0.25) {
      activeAlerts.push({
        code: 'HIGH_GRAPH_FAILURE_RATE',
        severity: 'CRITICAL',
        message: 'Scheduling graph failure rate exceeded 25% over observed window.',
        observedValue: Number((failedExecutions / totalExecutions).toFixed(4)),
      });
    }

    return {
      generatedAtIso: new Date().toISOString(),
      workflowHealth: {
        totalExecutions,
        completedExecutions,
        interruptedExecutions,
        resumedExecutions,
        failedExecutions,
      },
      toolHealth: {
        totalToolCalls,
        successfulToolCalls,
        timeoutToolCalls,
        limitExceededCalls,
        totalRetries,
      },
      businessOperationHealth: {
        createdCount,
        rescheduledCount,
        cancelledCount,
        alreadyCompletedCount,
        conflictCount,
        staleStateCount,
        outcomeUnknownCount,
        domainValidationRejectedCount,
      },
      securityHealth: {
        totalSecurityEvents,
        byReasonCode,
      },
      serviceIndicators: {
        workflowCompletionRate,
        toolSuccessRate,
        unknownOutcomeRate,
      },
      activeAlerts,
    };
  }
}
