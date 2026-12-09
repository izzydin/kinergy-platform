import { AiMetricsRegistry } from '../ai-metrics-registry';
import { AiMetricsExporterPort, AiMetricsService } from '../ai-metrics.service';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  PROHIBITED_METRIC_LABELS,
} from '../ai-metrics.types';

describe('AI-11.2.08 — Metrics Cardinality, Privacy, and Aggregation Verification', () => {
  it('ensures zero prohibited labels appear in any registered metric allowedLabels and all duration histograms use ms', () => {
    for (const def of Object.values(AI_METRIC_DEFINITIONS)) {
      for (const label of def.allowedLabels) {
        expect(PROHIBITED_METRIC_LABELS.has(label)).toBe(false);
      }
      if (
        def.name.endsWith('_duration_ms') ||
        def.name === AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS
      ) {
        expect(def.type).toBe('histogram');
        expect(def.unit).toBe('ms');
        expect(def.buckets?.length).toBeGreaterThan(0);
        expect(def.buckets?.length).toBeLessThanOrEqual(12);
      }
    }
  });

  it('strips all prohibited high-cardinality and sensitive labels and redacts secret-shaped values', () => {
    const registry = new AiMetricsRegistry();
    const cleaned = registry.sanitizeLabels(['operation', 'provider', 'model', 'error_code'], {
      operation: 'rag.query',
      provider: 'Bearer secret-jwt-token-12345',
      model: 'https://user:pass@localhost:11434/api/generate',
      error_code: 'sk-1234567890abcdef',
      tenantId: 't-1',
      userId: 'u-1',
      documentId: 'd-1',
      conversationId: 'c-1',
      chunkId: 'ch-1',
      requestId: 'r-1',
      correlationId: 'corr-1',
      jobId: 'job-1',
      filename: 'patient-record.pdf',
      prompt: 'SYNTHETIC_PROMPT',
      query: 'SYNTHETIC_QUERY',
      content: 'SYNTHETIC_CONTENT',
      response: 'SYNTHETIC_RESPONSE',
      completion: 'SYNTHETIC_COMPLETION',
      message: 'SYNTHETIC_ERROR_MSG',
      rawError: 'stack trace',
      token: 'secret',
      email: 'user@example.com',
    });

    expect(cleaned).toEqual({
      operation: 'rag.query',
      provider: '[REDACTED]',
      model: '[REDACTED]',
      error_code: '[REDACTED]',
    });
  });

  it('enforces monotonic counters, non-negative finite histograms, overwrite gauges, and bounded series growth', () => {
    const registry = new AiMetricsRegistry(10);
    for (const def of Object.values(AI_METRIC_DEFINITIONS)) {
      registry.register(def);
    }

    // Counters reject negative or NaN increments
    expect(registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, { operation: 'op' }, -5)).toBe(false);
    expect(
      registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, { operation: 'op' }, Number.NaN),
    ).toBe(false);
    expect(registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, { operation: 'op' }, 2)).toBe(true);
    expect(registry.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries[0]?.value).toBe(
      2,
    );

    // Histograms reject negative or non-finite values
    expect(registry.observe(AI_METRIC_NAMES.GENERATION_DURATION_MS, -1, { status: 'FAILED' })).toBe(
      false,
    );
    expect(
      registry.observe(AI_METRIC_NAMES.GENERATION_DURATION_MS, Number.POSITIVE_INFINITY, {
        status: 'FAILED',
      }),
    ).toBe(false);

    // Gauges overwrite rather than accumulate
    registry.setGauge(AI_METRIC_NAMES.PROVIDER_AVAILABILITY, 1, {
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
    });
    registry.setGauge(AI_METRIC_NAMES.PROVIDER_AVAILABILITY, 0, {
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
    });
    expect(
      registry.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY)?.scalarSeries[0]?.value,
    ).toBe(0);

    // Cardinality cap prevents unbounded memory growth
    for (let i = 0; i < 30; i++) {
      registry.increment(AI_METRIC_NAMES.REQUESTS_TOTAL, { operation: `bounded-op-${i}` });
    }
    expect(registry.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries.length).toBe(
      10,
    );
  });

  it('keeps exporter failures non-fatal across all metric types', () => {
    const failingExporter: AiMetricsExporterPort = {
      onMetricRecorded: jest.fn(() => {
        throw new Error('Prometheus push failed');
      }),
    };
    const service = new AiMetricsService(failingExporter, { enabled: true });

    expect(() => {
      service.recordRequestStarted({
        operation: 'rag.query',
        provider: 'ollama',
        model: 'qwen3:4b',
      });
      service.recordRetrievalDuration({
        stage: 'final',
        strategy: 'HYBRID',
        status: 'EMPTY',
        durationMs: 12,
      });
      service.recordRetrievedChunks({ stage: 'final', strategy: 'HYBRID', count: 0 });
      service.setProviderAvailability({
        provider: 'ollama',
        model: 'qwen3:4b',
        role: 'chat',
        available: true,
      });
    }).not.toThrow();

    expect(service.getInternalErrorCount()).toBe(4);
    expect(
      service.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS)?.histogramSeries[0]?.labels,
    ).toEqual({
      stage: 'final',
      strategy: 'HYBRID',
      is_empty: 'true',
    });
  });
});
