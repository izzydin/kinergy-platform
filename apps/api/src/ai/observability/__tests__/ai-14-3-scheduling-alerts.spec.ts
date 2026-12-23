import { readFileSync } from 'fs';
import { join } from 'path';
import { AiMetricsService } from '../ai-metrics.service';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  PROHIBITED_METRIC_LABELS,
} from '../ai-metrics.types';

interface ParsedRule {
  alert: string;
  expr: string;
  forDuration: string;
  severity: string;
  summary: string;
  impact: string;
  response: string;
}

function parsePrometheusAlertRules(yamlContent: string): ParsedRule[] {
  const rules: ParsedRule[] = [];
  const blocks = yamlContent.split(/\n\s*- alert:\s+/).slice(1);
  for (const block of blocks) {
    const alert = block.split('\n')[0]?.trim() ?? '';
    const exprMatch = block.match(/expr:\s*(?:>-\s*\n([\s\S]*?)|([^\n]+))\n\s*for:/);
    const expr = (exprMatch?.[1] ?? exprMatch?.[2] ?? '').replace(/\s+/g, ' ').trim();
    const forMatch = block.match(/\n\s*for:\s*([^\n]+)/);
    const severityMatch = block.match(/\n\s*severity:\s*([^\n]+)/);
    const summaryMatch = block.match(/\n\s*summary:\s*['"]?([^'"\n]+)['"]?/);
    const impactMatch = block.match(/\n\s*impact:\s*['"]?([^'"\n]+)['"]?/);
    const responseMatch = block.match(/\n\s*response:\s*['"]?([^'"\n]+)['"]?/);

    rules.push({
      alert,
      expr,
      forDuration: forMatch?.[1]?.trim() ?? '',
      severity: severityMatch?.[1]?.trim() ?? '',
      summary: summaryMatch?.[1]?.trim() ?? '',
      impact: impactMatch?.[1]?.trim() ?? '',
      response: responseMatch?.[1]?.trim() ?? '',
    });
  }
  return rules;
}

describe('AI-14.3.1 — Prometheus Alert Rules & Metric Alignment', () => {
  const rulesPath = join(
    process.cwd(),
    'infrastructure/observability/prometheus/ai-scheduling-alerts.yml',
  );
  const yamlContent = readFileSync(rulesPath, 'utf8');
  const rules = parsePrometheusAlertRules(yamlContent);
  const allMetricNames = new Set<string>(Object.values(AI_METRIC_NAMES));

  it('defines all required scheduling alert rules with severity, evaluation window, and runbook response', () => {
    expect(rules.length).toBeGreaterThanOrEqual(11);
    const names = rules.map((r) => r.alert);
    expect(names).toEqual(
      expect.arrayContaining([
        'KynergySchedulingOutcomeUnknownDetected',
        'KynergySchedulingExtractionTimeoutAbort',
        'KynergySchedulingGraphExecutionFailureRateHigh',
        'KynergySchedulingRoutingClassificationFailure',
        'KynergySchedulingSecurityBoundaryDenials',
        'KynergySchedulingInferenceProviderUnavailable',
        'KynergySchedulingDatabaseConnectivityLost',
        'KynergySchedulingExtractionSchemaValidationSpike',
        'KynergySchedulingSlotConflictSpike',
        'KynergySchedulingDatabasePoolSaturation',
        'KynergySchedulingGraphLatencyP95High',
      ]),
    );

    for (const rule of rules) {
      expect(rule.expr.length).toBeGreaterThan(0);
      expect(rule.forDuration.length).toBeGreaterThan(0);
      expect(['critical', 'warning']).toContain(rule.severity);
      expect(rule.summary.length).toBeGreaterThan(0);
      expect(rule.impact.length).toBeGreaterThan(0);
      expect(rule.response.length).toBeGreaterThan(0);
    }
  });

  it('references only real AI_METRIC_NAMES and allowed low-cardinality labels in PromQL expressions', () => {
    for (const rule of rules) {
      const metricMatches = rule.expr.match(/\bai_[a-z0-9_]+/g) ?? [];
      expect(metricMatches.length).toBeGreaterThan(0);

      for (const rawName of metricMatches) {
        const baseName = rawName.endsWith('_bucket') ? rawName.slice(0, -7) : rawName;
        expect(allMetricNames.has(baseName)).toBe(true);

        const def = AI_METRIC_DEFINITIONS[baseName as keyof typeof AI_METRIC_DEFINITIONS];
        expect(def).toBeDefined();

        const selectorRegex = new RegExp(`${rawName}\\{([^}]*)\\}`, 'g');
        let match: RegExpExecArray | null;
        while ((match = selectorRegex.exec(rule.expr)) !== null) {
          const labelPairs = match[1]?.split(',') ?? [];
          for (const pair of labelPairs) {
            const labelName = pair.split('=')[0]?.trim();
            if (labelName) {
              expect(PROHIBITED_METRIC_LABELS.has(labelName)).toBe(false);
              expect(def.allowedLabels).toContain(labelName);
            }
          }
        }
      }
    }
  });

  it('emits valid Prometheus text for synthetic firing conditions and recovers cleanly', () => {
    const targetEnvironment = 'development';
    const metrics = new AiMetricsService(undefined, {
      enabled: true,
      environment: targetEnvironment,
    });

    // Synthetic firing conditions
    metrics.recordSchedulingOperation({
      operationType: 'BOOK',
      outcome: 'OUTCOME_UNKNOWN',
      durationMs: 25000,
    });
    metrics.recordSchedulingOperation({
      operationType: 'BOOK',
      outcome: 'SLOT_CONFLICT',
      durationMs: 120,
    });
    metrics.recordSchedulingGraphExecution({
      graphId: 'scheduling.clarification',
      disposition: 'FAILED',
      status: 'FAILED',
      durationMs: 420,
    });
    metrics.recordProviderTimeout({
      provider: 'ollama',
      role: 'chat',
      operation: 'scheduling.extraction',
    });
    metrics.recordRequestFailed({
      operation: 'scheduling.extraction',
      provider: 'ollama',
      model: 'qwen3:4b',
      errorCategory: 'EXTRACTION_SCHEMA_VALIDATION_FAILED',
      durationMs: 850,
    });
    metrics.recordRequestFailed({
      operation: 'scheduling.routing',
      provider: 'ollama',
      model: 'routing-classifier',
      errorCategory: 'ROUTING_ERROR',
      durationMs: 300,
    });
    metrics.recordSchedulingSecurityEvent({
      boundary: 'tool_boundary',
      reasonCode: 'TOOL_LIMIT_EXCEEDED',
    });
    metrics.setProviderAvailability({
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
      available: false,
    });
    metrics.recordDatabaseInfrastructureHealth({
      postgres: {
        status: 'UNAVAILABLE',
        reachable: false,
        latencyMs: 2000,
        connectionAcquisitionDurationMs: null,
        activeConnections: 65,
        idleConnections: 0,
        maxConnections: 100,
        configuredPoolLimit: 10,
        poolExhausted: true,
        databaseSizeBytes: 1024,
        failureCategory: 'DATABASE_UNAVAILABLE',
        reason: 'Simulated DB outage',
      },
      pgvector: {
        status: 'AVAILABLE',
        extensionInstalled: true,
        extensionVersion: '0.8.7',
        schemaCompatible: true,
        expectedDimensions: 1024,
        vectorQueryHealthy: true,
        vectorQueryLatencyMs: 5,
        failureCategory: null,
        reason: null,
      },
      collectedAt: new Date().toISOString(),
      cached: false,
    });

    const firingText = metrics.renderPrometheusMetrics();
    expect(firingText).toContain('# HELP ai_requests_failed_total');
    expect(firingText).toContain('# TYPE ai_requests_failed_total counter');
    expect(firingText).toContain(
      'ai_scheduling_operations_total{operation_type="BOOK",outcome="OUTCOME_UNKNOWN"} 1',
    );
    expect(firingText).toContain(
      'ai_scheduling_operations_total{operation_type="BOOK",outcome="SLOT_CONFLICT"} 1',
    );
    expect(firingText).toContain(
      'ai_scheduling_graph_executions_total{disposition="FAILED",graph_id="scheduling.clarification",status="FAILED"} 1',
    );
    expect(firingText).toContain(
      'ai_provider_timeouts_total{operation="scheduling.extraction",provider="ollama",role="chat"} 1',
    );
    expect(firingText).toContain(
      `ai_requests_failed_total{environment="${targetEnvironment}",error_category="EXTRACTION_SCHEMA_VALIDATION_FAILED",model="qwen3:4b",operation="scheduling.extraction",provider="ollama"} 1`,
    );
    expect(firingText).toContain(
      `ai_requests_failed_total{environment="${targetEnvironment}",error_category="ROUTING_ERROR",model="routing-classifier",operation="scheduling.routing",provider="ollama"} 1`,
    );
    expect(firingText).toContain(
      `ai_requests_total{environment="${targetEnvironment}",model="qwen3:4b",operation="scheduling.extraction",provider="ollama",status="FAILED"} 1`,
    );
    expect(firingText).toContain(
      `ai_requests_total{environment="${targetEnvironment}",model="routing-classifier",operation="scheduling.routing",provider="ollama",status="FAILED"} 1`,
    );
    expect(firingText).toContain(
      `ai_request_duration_ms_count{environment="${targetEnvironment}",model="qwen3:4b",operation="scheduling.extraction",provider="ollama",status="FAILED"} 1`,
    );
    expect(firingText).toContain(
      'ai_provider_availability{model="qwen3:4b",provider="ollama",role="chat"} 0',
    );
    expect(firingText).toContain('ai_db_connectivity{component="postgres"} 0');
    expect(firingText).toContain('ai_db_connections_active{state="active"} 65');

    // Synthetic recovery
    metrics.setProviderAvailability({
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
      available: true,
    });
    metrics.recordDatabaseInfrastructureHealth({
      postgres: {
        status: 'AVAILABLE',
        reachable: true,
        latencyMs: 12,
        connectionAcquisitionDurationMs: 2,
        activeConnections: 10,
        idleConnections: 5,
        maxConnections: 100,
        configuredPoolLimit: 10,
        poolExhausted: false,
        databaseSizeBytes: 1024,
        failureCategory: null,
        reason: null,
      },
      pgvector: {
        status: 'AVAILABLE',
        extensionInstalled: true,
        extensionVersion: '0.8.7',
        schemaCompatible: true,
        expectedDimensions: 1024,
        vectorQueryHealthy: true,
        vectorQueryLatencyMs: 5,
        failureCategory: null,
        reason: null,
      },
      collectedAt: new Date().toISOString(),
      cached: false,
    });

    const recoveredText = metrics.renderPrometheusMetrics();
    expect(recoveredText).toContain(
      'ai_provider_availability{model="qwen3:4b",provider="ollama",role="chat"} 1',
    );
    expect(recoveredText).toContain('ai_db_connectivity{component="postgres"} 1');
    expect(recoveredText).toContain('ai_db_connections_active{state="active"} 10');
  });

  it('maintains consistent environment labels across request counters and isolates independent registries', () => {
    const devMetrics = new AiMetricsService(undefined, {
      enabled: true,
      environment: 'development',
    });
    const testMetrics = new AiMetricsService(undefined, {
      enabled: true,
      environment: 'test',
    });

    devMetrics.recordRequestFailed({
      operation: 'scheduling.extraction',
      provider: 'ollama',
      model: 'qwen3:4b',
      errorCategory: 'EXTRACTION_SCHEMA_VALIDATION_FAILED',
      durationMs: 400,
    });
    testMetrics.recordRequestCompleted({
      operation: 'scheduling.extraction',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 150,
    });

    const devText = devMetrics.renderPrometheusMetrics();
    const testText = testMetrics.renderPrometheusMetrics();

    expect(devText).toContain(
      'ai_requests_failed_total{environment="development",error_category="EXTRACTION_SCHEMA_VALIDATION_FAILED",model="qwen3:4b",operation="scheduling.extraction",provider="ollama"} 1',
    );
    expect(devText).toContain(
      'ai_requests_total{environment="development",model="qwen3:4b",operation="scheduling.extraction",provider="ollama",status="FAILED"} 1',
    );
    expect(devText).not.toContain('environment="test"');

    expect(testText).toContain(
      'ai_requests_total{environment="test",model="qwen3:4b",operation="scheduling.extraction",provider="ollama",status="SUCCESS"} 1',
    );
    expect(testText).toContain(
      'ai_request_duration_ms_count{environment="test",model="qwen3:4b",operation="scheduling.extraction",provider="ollama",status="SUCCESS"} 1',
    );
    expect(testText).not.toContain('environment="development"');
    expect(testText).not.toContain('ai_requests_failed_total{');
  });
});
