import { readFileSync } from 'fs';
import { join } from 'path';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import type { SchedulingAgentEvalDataset } from '../evaluation/scheduling-agent-evaluation.contract';
import { SchedulingAgentEvaluationRunner } from '../evaluation/scheduling-agent-evaluation.runner';
import { SchedulingOperationalMonitoringService } from '../services/scheduling-operational-monitoring.service';

describe('AI-13.9.6 Reliability, Performance and Operational Monitoring', () => {
  it('builds accurate zero-PII operational reports, SLIs, and actionable alerts from AI-11 metrics', () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const monitor = new SchedulingOperationalMonitoringService(metrics);

    metrics.recordSchedulingGraphExecution({
      graphId: 'scheduling.clarification',
      disposition: 'STARTED_NEW_WORKFLOW',
      status: 'COMPLETED',
      durationMs: 42,
    });
    metrics.recordSchedulingGraphExecution({
      graphId: 'scheduling.clarification',
      disposition: 'RESUMED_INTERRUPTED_WORKFLOW',
      status: 'COMPLETED',
      durationMs: 35,
    });
    metrics.recordSchedulingToolCall({
      toolName: 'search_clients',
      accessMode: 'READ_ONLY',
      outcome: 'SUCCESS',
      durationMs: 8,
    });
    metrics.recordSchedulingToolCall({
      toolName: 'check_appointment_availability',
      accessMode: 'READ_ONLY',
      outcome: 'TOOL_TIMEOUT',
      durationMs: 5000,
    });
    metrics.recordSchedulingOperation({
      operationType: 'BOOK',
      outcome: 'CREATED',
      durationMs: 25,
    });
    metrics.recordSchedulingOperation({
      operationType: 'BOOK',
      outcome: 'OUTCOME_UNKNOWN',
      durationMs: 5010,
    });
    metrics.recordSchedulingSecurityEvent({
      boundary: 'tool_boundary',
      reasonCode: 'TOOL_LIMIT_EXCEEDED',
    });

    const report = monitor.buildOperationalReport();
    expect(report.workflowHealth.totalExecutions).toBe(2);
    expect(report.workflowHealth.resumedExecutions).toBe(1);
    expect(report.toolHealth.totalToolCalls).toBe(2);
    expect(report.toolHealth.timeoutToolCalls).toBe(1);
    expect(report.businessOperationHealth.createdCount).toBe(1);
    expect(report.businessOperationHealth.outcomeUnknownCount).toBe(1);
    expect(report.securityHealth.totalSecurityEvents).toBe(1);
    expect(report.serviceIndicators.workflowCompletionRate).toBe(1);
    expect(report.serviceIndicators.toolSuccessRate).toBe(0.5);
    expect(report.serviceIndicators.unknownOutcomeRate).toBe(0.5);

    const alertCodes = report.activeAlerts.map((a) => a.code);
    expect(alertCodes).toContain('UNRESOLVED_OUTCOME_UNKNOWN');
    expect(alertCodes).toContain('SECURITY_DENIAL_DETECTED');
    expect(alertCodes).toContain('TOOL_TIMEOUT_SPIKE');
  });

  it('measures deterministic evaluation baseline latency and confirms negligible monitoring overhead', async () => {
    const dataset = JSON.parse(
      readFileSync(join(__dirname, '../evaluation/scheduling-agent-eval-v1.dataset.json'), 'utf8'),
    ) as SchedulingAgentEvalDataset;
    const runner = new SchedulingAgentEvaluationRunner();
    const run = await runner.runDataset({ dataset });

    expect(run.totalCases).toBe(15);
    expect(run.passRate).toBe(1);
    expect(run.latencyStats.meanMs).not.toBeNull();
    expect(run.latencyStats.p95Ms).not.toBeNull();

    // Measure 500 metric recordings overhead
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const start = Date.now();
    for (let i = 0; i < 500; i += 1) {
      metrics.recordSchedulingToolCall({
        toolName: 'search_clients',
        accessMode: 'READ_ONLY',
        outcome: 'SUCCESS',
        durationMs: 5,
      });
    }
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(1000);
  });
});
