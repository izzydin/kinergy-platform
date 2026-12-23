import { readFileSync } from 'fs';
import { join } from 'path';
import { AiMetricsService } from '../ai-metrics.service';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  PROHIBITED_METRIC_LABELS,
} from '../ai-metrics.types';

interface DashboardTarget {
  expr: string;
  legendFormat?: string;
}

interface DashboardPanel {
  id: number;
  title: string;
  type: string;
  unit: string;
  targets: DashboardTarget[];
}

interface GrafanaDashboard {
  title: string;
  uid: string;
  time: { from: string; to: string };
  templating: { list: Array<{ name: string; label: string }> };
  panels: DashboardPanel[];
}

describe('AI-14.3.2 — Scheduling Agent Dashboard & Runbook Validation', () => {
  const dashboardPath = join(
    process.cwd(),
    'infrastructure/observability/grafana/ai-scheduling-dashboard.json',
  );
  const runbooksPath = join(process.cwd(), 'docs/operations/AI-14-scheduling-agent-runbooks.md');

  const dashboard = JSON.parse(readFileSync(dashboardPath, 'utf8')) as GrafanaDashboard;
  const runbooksMarkdown = readFileSync(runbooksPath, 'utf8');
  const allMetricNames = new Set<string>(Object.values(AI_METRIC_NAMES));

  it('includes time-range controls, canary/non-canary template variables, and all 9 operational panels', () => {
    expect(dashboard.time.from).toBe('now-1h');
    expect(dashboard.time.to).toBe('now');
    const varNames = dashboard.templating.list.map((v) => v.name);
    expect(varNames).toEqual(expect.arrayContaining(['job', 'instance', 'environment']));
    expect(dashboard.panels.length).toBe(9);

    for (const panel of dashboard.panels) {
      expect(panel.unit.length).toBeGreaterThan(0);
      expect(panel.targets.length).toBeGreaterThan(0);
    }
  });

  it('references only real AI_METRIC_NAMES and allowed low-cardinality labels (no PII or unverified labels)', () => {
    const infraLabels = new Set(['job', 'instance', 'le']);

    for (const panel of dashboard.panels) {
      for (const target of panel.targets) {
        const metricMatches = target.expr.match(/\bai_[a-z0-9_]+/g) ?? [];
        expect(metricMatches.length).toBeGreaterThan(0);

        for (const rawName of metricMatches) {
          const baseName = rawName.endsWith('_bucket') ? rawName.slice(0, -7) : rawName;
          expect(allMetricNames.has(baseName)).toBe(true);

          const def = AI_METRIC_DEFINITIONS[baseName as keyof typeof AI_METRIC_DEFINITIONS];
          const selectorRegex = new RegExp(`${rawName}\\{([^}]*)\\}`, 'g');
          let match: RegExpExecArray | null;
          while ((match = selectorRegex.exec(target.expr)) !== null) {
            const pairs = match[1]?.split(',') ?? [];
            for (const pair of pairs) {
              const labelName = pair.split(/[=~!]+/)[0]?.trim();
              if (labelName) {
                expect(PROHIBITED_METRIC_LABELS.has(labelName)).toBe(false);
                if (!infraLabels.has(labelName)) {
                  expect(def.allowedLabels).toContain(labelName);
                }
              }
            }
          }
        }
      }
    }
  });

  it('links every critical AI-14.3.1 alert to an actionable runbook section', () => {
    const requiredAlerts = [
      'KynergySchedulingOutcomeUnknownDetected',
      'KynergySchedulingExtractionTimeoutAbort',
      'KynergySchedulingGraphExecutionFailureRateHigh',
      'KynergySchedulingRoutingClassificationFailure',
      'KynergySchedulingSecurityBoundaryDenials',
      'KynergySchedulingInferenceProviderUnavailable',
      'KynergySchedulingDatabaseConnectivityLost',
    ];
    for (const alertName of requiredAlerts) {
      expect(runbooksMarkdown).toContain(alertName);
    }
  });

  it('validates controlled test events emit all dashboard-queried metric series', () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });

    metrics.recordSchedulingGraphExecution({
      graphId: 'scheduling.clarification',
      disposition: 'STARTED_NEW_WORKFLOW',
      status: 'COMPLETED',
      durationMs: 110,
    });
    metrics.recordSchedulingOperation({
      operationType: 'BOOK',
      outcome: 'CREATED',
      durationMs: 45,
    });
    metrics.recordRequestCompleted({
      operation: 'rag.generate',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 1200,
    });
    metrics.recordGenerationDuration({
      operation: 'rag.generate',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 1100,
    });

    const text = metrics.renderPrometheusMetrics();
    expect(text).toContain('ai_scheduling_graph_executions_total');
    expect(text).toContain('ai_scheduling_graph_duration_ms_bucket');
    expect(text).toContain('ai_scheduling_operations_total');
    expect(text).toContain('ai_generation_duration_ms_bucket');
  });
});
