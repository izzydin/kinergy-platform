import { EvaluationRunReport, ExperimentManifest } from '@kinergy-platform/core';
import { CapturedOutboundTelemetry, E2eTestEnvironment } from './e2e-test-environment';

export interface RecordedTraceSpan {
  readonly name: string;
  readonly traceId: string;
  readonly parentRunId?: string;
  readonly status: 'SUCCESS' | 'ERROR';
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function assertTraceHierarchy(
  spans: readonly RecordedTraceSpan[],
  expectedRootName: string,
  expectedChildNames: readonly string[],
): void {
  const root = spans.find((s) => s.name === expectedRootName && !s.parentRunId);
  expect(root).toBeDefined();
  const names = new Set(spans.map((s) => s.name));
  for (const child of expectedChildNames) {
    expect(names.has(child)).toBe(true);
  }
}

export function assertCorrelationConsistency(
  spans: readonly RecordedTraceSpan[],
  expectedTraceId: string,
): void {
  expect(spans.length).toBeGreaterThan(0);
  for (const span of spans) {
    expect(span.traceId).toBe(expectedTraceId);
  }
}

export function assertSanitizedOutboundPayloads(
  payloads: readonly CapturedOutboundTelemetry[],
  forbiddenMarkers: readonly string[],
): void {
  for (const payload of payloads) {
    for (const marker of forbiddenMarkers) {
      expect(payload.bodyText).not.toContain(marker);
    }
    expect(payload.bodyText).not.toMatch(/lsv2_[a-zA-Z0-9_]+/);
  }
}

export function assertToolCallRecorded(
  env: E2eTestEnvironment,
  toolName: string,
  expectedArgsSubset?: Readonly<Record<string, unknown>>,
): void {
  const match = env.toolCalls.find((c) => c.toolName === toolName);
  expect(match).toBeDefined();
  if (expectedArgsSubset && match) {
    for (const [k, v] of Object.entries(expectedArgsSubset)) {
      expect(match.args[k]).toEqual(v);
    }
  }
}

export function assertCheckpointIsolated(envA: E2eTestEnvironment, envB: E2eTestEnvironment): void {
  expect(envA.threadId).not.toBe(envB.threadId);
  expect(envA.tenantId).not.toBe(envB.tenantId);
  expect(envA.checkpoints.has(envB.threadId)).toBe(false);
  expect(envB.checkpoints.has(envA.threadId)).toBe(false);
}

export function assertMetricIncremented(
  env: E2eTestEnvironment,
  metricName: string,
  minValue = 1,
): void {
  expect(env.metricsCounters.get(metricName) ?? 0).toBeGreaterThanOrEqual(minValue);
}

export function assertEvaluationAndManifestValid(
  manifest: ExperimentManifest,
  report: EvaluationRunReport,
): void {
  expect(manifest.schemaVersion).toBe('1.0.0');
  expect(manifest.datasetFingerprint).toBe(report.reproducibility.datasetContentHash);
  expect(manifest.fingerprints.experimentConfigFingerprint.length).toBeGreaterThan(0);
}
