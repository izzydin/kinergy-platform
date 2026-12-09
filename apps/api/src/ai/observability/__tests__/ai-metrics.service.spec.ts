import { AiMetricsRegistry } from '../ai-metrics-registry';
import { AiMetricsExporterPort, AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_DEFINITIONS, AI_METRIC_NAMES } from '../ai-metrics.types';

describe('AI-11.2.02 — Shared Metrics Instrumentation Foundation', () => {
  let service: AiMetricsService;

  beforeEach(() => {
    service = new AiMetricsService(undefined, { enabled: true });
  });

  afterEach(() => {
    service.reset();
    jest.restoreAllMocks();
  });

  it('registers all 20 required AI metrics deterministically', () => {
    const expectedNames = Object.values(AI_METRIC_NAMES).sort();
    expect(service.getRegistry().listMetricNames()).toEqual(expectedNames);
    expect(expectedNames).toHaveLength(20);
  });

  it('prevents duplicate registration on repeated initialization and rejects conflicting metric types', () => {
    expect(() => service.registerDefaultMetrics()).not.toThrow();
    expect(() => service.registerDefaultMetrics()).not.toThrow();
    expect(service.getRegistry().listMetricNames()).toHaveLength(20);

    const registry = new AiMetricsRegistry();
    registry.register(AI_METRIC_DEFINITIONS[AI_METRIC_NAMES.REQUESTS_TOTAL]);
    registry.register(AI_METRIC_DEFINITIONS[AI_METRIC_NAMES.REQUESTS_TOTAL]);

    expect(() =>
      registry.register({
        ...AI_METRIC_DEFINITIONS[AI_METRIC_NAMES.REQUESTS_TOTAL],
        type: 'gauge',
      }),
    ).toThrow(/already registered with type/);
  });

  it('increments counters and skips zero/invalid token counts without fabricating usage', () => {
    service.recordRequestStarted({ operation: 'rag.query', provider: 'ollama', model: 'qwen3:4b' });
    service.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 120,
    });
    service.recordRequestFailed({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      errorCategory: 'PROVIDER_TIMEOUT',
      errorCode: 'PROVIDER_TIMEOUT',
      durationMs: 30000,
    });
    service.recordGenerationFailure({
      operation: 'llm.generate',
      provider: 'ollama',
      model: 'qwen3:4b',
      errorCategory: 'GENERATION_FAILED',
      errorCode: 'GENERATION_FAILED',
    });
    service.recordIngestionFailure({
      stage: 'PARSING',
      errorCategory: 'DOCUMENT_PROCESSING_FAILED',
      errorCode: 'MALFORMED_CONTENT',
      isTerminal: true,
    });

    service.recordTokenUsage({
      provider: 'ollama',
      model: 'qwen3:4b',
      promptTokens: 150,
      completionTokens: 45,
    });
    service.recordTokenUsage({
      provider: 'mock',
      model: 'mock-llm',
      promptTokens: 0,
      completionTokens: Number.NaN,
    });

    const reqSnap = service.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    expect(reqSnap?.scalarSeries).toEqual([
      {
        labels: {
          operation: 'rag.query',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'STARTED',
        },
        value: 1,
      },
      {
        labels: {
          operation: 'rag.query',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'SUCCESS',
          environment: process.env.NODE_ENV ?? 'development',
        },
        value: 1,
      },
      {
        labels: {
          operation: 'rag.query',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'FAILED',
          environment: process.env.NODE_ENV ?? 'development',
        },
        value: 1,
      },
    ]);

    const promptTokensSnap = service.getMetricSnapshot(AI_METRIC_NAMES.PROMPT_TOKENS);
    expect(promptTokensSnap?.scalarSeries).toEqual([
      { labels: { provider: 'ollama', model: 'qwen3:4b' }, value: 150 },
    ]);

    const completionTokensSnap = service.getMetricSnapshot(AI_METRIC_NAMES.COMPLETION_TOKENS);
    expect(completionTokensSnap?.scalarSeries).toEqual([
      { labels: { provider: 'ollama', model: 'qwen3:4b' }, value: 45 },
    ]);
  });

  it('observes histogram durations and chunk counts and renders valid Prometheus text', () => {
    service.recordRetrievalDuration({
      stage: 'semantic',
      strategy: 'HYBRID',
      provider: 'pgvector',
      status: 'SUCCESS',
      durationMs: 18.5,
    });
    service.recordEmbeddingDuration({
      operation: 'embedding.query',
      provider: 'ollama',
      model: 'bge-m3',
      status: 'SUCCESS',
      durationMs: 12,
    });
    service.recordGenerationDuration({
      operation: 'llm.generate',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 420,
    });
    service.recordTimeToFirstToken({
      provider: 'ollama',
      model: 'qwen3:4b',
      ttftMs: 85,
    });
    service.recordRetrievedChunks({
      stage: 'final',
      strategy: 'HYBRID',
      count: 4,
    });

    const retrievalSnap = service.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS);
    expect(retrievalSnap?.histogramSeries[0]?.count).toBe(1);
    expect(retrievalSnap?.histogramSeries[0]?.sum).toBe(18.5);
    expect(retrievalSnap?.histogramSeries[0]?.buckets['25']).toBe(1);
    expect(retrievalSnap?.histogramSeries[0]?.buckets['10']).toBe(0);

    const promText = service.renderPrometheusMetrics();
    expect(promText).toContain('# HELP ai_retrieval_duration_ms');
    expect(promText).toContain('# TYPE ai_retrieval_duration_ms histogram');
    expect(promText).toContain('ai_time_to_first_token_ms_bucket');
    expect(promText).toContain('ai_retrieved_chunks_count');
  });

  it('updates gauge values accurately and handles missing optional metadata', () => {
    service.setProviderAvailability({
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
      available: true,
    });
    service.setProviderAvailability({
      provider: 'ollama',
      model: 'qwen3:4b',
      role: 'chat',
      available: false,
    });

    const snap = service.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries).toEqual([
      { labels: { provider: 'ollama', model: 'qwen3:4b', role: 'chat' }, value: 0 },
    ]);

    // Missing optional metadata
    service.recordRequestStarted({ operation: 'rag.query' });
    const reqSnap = service.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    expect(reqSnap?.scalarSeries[0]?.labels).toEqual({
      operation: 'rag.query',
      status: 'STARTED',
    });
  });

  it('enforces label allowlist, strips prohibited/injected labels, and caps series cardinality', () => {
    const registry = service.getRegistry();
    const cleaned = registry.sanitizeLabels(['operation', 'provider'], {
      operation: 'rag.query\r\ninjected',
      provider: 'ollama',
      tenantId: 'tenant-secret',
      userId: 'user-secret',
      documentId: 'doc-secret',
      prompt: 'secret prompt',
      unknownLabel: 'ignored',
    });

    expect(cleaned).toEqual({
      operation: 'rag.query injected',
      provider: 'ollama',
    });

    const boundedService = new AiMetricsService(undefined, {
      enabled: true,
      maxSeriesPerMetric: 10,
    });
    for (let i = 0; i < 25; i++) {
      boundedService.recordRequestStarted({ operation: `op-${i}` });
    }
    const snap = boundedService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    expect(snap?.scalarSeries.length).toBe(10);
  });

  it('isolates exporter failures without throwing or causing recursive warnings', () => {
    const failingExporter: AiMetricsExporterPort = {
      onMetricRecorded: jest.fn(() => {
        throw new Error('Exporter connection refused');
      }),
    };
    const isolatedService = new AiMetricsService(failingExporter, { enabled: true });

    expect(() => {
      isolatedService.recordRequestStarted({ operation: 'rag.query' });
      isolatedService.recordRequestStarted({ operation: 'rag.query' });
    }).not.toThrow();

    expect(isolatedService.getInternalErrorCount()).toBe(2);
    // Registry still recorded the metric despite exporter throwing
    const snap = isolatedService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
    expect(snap?.scalarSeries[0]?.value).toBe(2);
  });

  it('supports repeated service instances and clean reset/clear for test isolation', () => {
    const s1 = new AiMetricsService(undefined, { enabled: true });
    const s2 = new AiMetricsService(undefined, { enabled: true });

    s1.recordRequestStarted({ operation: 'op-1' });
    expect(s2.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries).toEqual([]);

    s1.reset();
    expect(s1.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries).toEqual([]);
    expect(s1.getRegistry().listMetricNames()).toHaveLength(20);

    s1.getRegistry().clear();
    expect(s1.getRegistry().listMetricNames()).toHaveLength(0);
  });
});
