import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { LangSmithDeliveryQueue, TelemetryQueueEvent } from '../langsmith-delivery-queue';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

function createStartEvent(id: string, extraTag = 'test'): TelemetryQueueEvent {
  return {
    type: 'START',
    runId: `run-${id}`,
    traceId: `trace-${id}`,
    name: 'rag.execute',
    runType: 'chain',
    startTimeMs: Date.now(),
    metadata: { service: 'kinergy-api', environment: 'test' },
    tags: [extraTag],
  };
}

describe('AI-15.15.2 — LangSmith Delivery Queue Prometheus Metrics', () => {
  it('tracks queue depth and buffered bytes across enqueue, dequeue, and shutdown via real AiMetricsService', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true, environment: 'test' });
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });

    const queue = new LangSmithDeliveryQueue(
      async () => {
        await deliveryGate;
      },
      {
        maxQueueSize: 10,
        drainIntervalMs: 5,
        onQueueStateChange: (state) => metrics.recordLangSmithQueueState(state),
        onDeliverySuccess: () => metrics.recordLangSmithDelivery('SUCCESS'),
      },
    );

    const e1 = createStartEvent('1');
    const e2 = createStartEvent('2');
    expect(queue.enqueue(e1)).toBe(true);
    expect(queue.enqueue(e2)).toBe(true);

    const queuedProm = metrics.renderPrometheusMetrics();
    expect(queuedProm).toContain(`${AI_METRIC_NAMES.LANGSMITH_QUEUE_DEPTH} 2`);
    const bytesSnapshot = metrics.getMetricSnapshot(AI_METRIC_NAMES.LANGSMITH_QUEUE_BYTES);
    expect(bytesSnapshot?.scalarSeries[0]?.value).toBeGreaterThan(0);

    releaseDelivery();
    await queue.shutdown(500);

    const drainedProm = metrics.renderPrometheusMetrics();
    expect(drainedProm).toContain(`${AI_METRIC_NAMES.LANGSMITH_QUEUE_DEPTH} 0`);
    expect(drainedProm).toContain(`${AI_METRIC_NAMES.LANGSMITH_QUEUE_BYTES} 0`);
    expect(drainedProm).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_DELIVERIES_TOTAL}{outcome="SUCCESS"} 2`,
    );
  });

  it('records bounded drop reasons for QUEUE_FULL, QUEUE_BYTES_FULL, and SHUTTING_DOWN', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true, environment: 'test' });

    const sizeLimitedQueue = new LangSmithDeliveryQueue(async () => undefined, {
      maxQueueSize: 1,
      drainIntervalMs: 1000,
      onDrop: (reason) => metrics.recordLangSmithDroppedEvent(reason),
      onQueueStateChange: (state) => metrics.recordLangSmithQueueState(state),
    });

    expect(sizeLimitedQueue.enqueue(createStartEvent('a'))).toBe(true);
    expect(sizeLimitedQueue.enqueue(createStartEvent('b'))).toBe(false);
    await sizeLimitedQueue.shutdown(200);
    expect(sizeLimitedQueue.enqueue(createStartEvent('c'))).toBe(false);

    const byteLimitedQueue = new LangSmithDeliveryQueue(async () => undefined, {
      maxQueueSize: 10,
      maxQueueBytes: 256,
      drainIntervalMs: 1000,
      onDrop: (reason) => metrics.recordLangSmithDroppedEvent(reason),
    });

    expect(byteLimitedQueue.enqueue(createStartEvent('big', 'x'.repeat(300)))).toBe(false);
    await byteLimitedQueue.shutdown(200);

    const prom = metrics.renderPrometheusMetrics();
    expect(prom).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_DROPPED_EVENTS_TOTAL}{reason="QUEUE_FULL"} 1`,
    );
    expect(prom).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_DROPPED_EVENTS_TOTAL}{reason="SHUTTING_DOWN"} 1`,
    );
    expect(prom).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_DROPPED_EVENTS_TOTAL}{reason="QUEUE_BYTES_FULL"} 1`,
    );
  });

  it('accounts for retry attempts and terminal delivery failures', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true, environment: 'test' });

    const queue = new LangSmithDeliveryQueue(
      async () => {
        throw new Error('ECONNREFUSED');
      },
      {
        maxRetries: 2,
        drainIntervalMs: 5,
        onRetry: () => metrics.recordLangSmithRetry(),
        onDeliveryError: () => metrics.recordLangSmithDelivery('FAILED'),
      },
    );

    expect(queue.enqueue(createStartEvent('fail-1'))).toBe(true);
    await queue.flush(500);
    await queue.shutdown(200);

    const prom = metrics.renderPrometheusMetrics();
    expect(prom).toContain(`${AI_METRIC_NAMES.LANGSMITH_RETRIES_TOTAL} 2`);
    expect(prom).toContain(`${AI_METRIC_NAMES.LANGSMITH_DELIVERIES_TOTAL}{outcome="FAILED"} 1`);
  });

  it('records OVERSIZED_OR_INVALID drops from LangSmithRunTracerAdapter and keeps disabled mode at 0', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true, environment: 'test' });

    const disabledAdapter = new LangSmithRunTracerAdapter(
      { langsmithEnabled: false },
      { aiMetricsService: metrics },
    );
    expect(disabledAdapter.isEnabled()).toBe(false);
    expect(metrics.renderPrometheusMetrics()).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_QUEUE_DEPTH} 0`,
    );

    const enabledAdapter = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'lsv2_test_key_placeholder',
        langsmithInputsEnabled: true,
        langsmithOutputsEnabled: false,
      },
      {
        aiMetricsService: metrics,
        fetchImplementation: (async () =>
          new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      },
    );

    // Circular / unserializable input triggers fail-closed sanitizer rejection before enqueue
    const circularInput: Record<string, unknown> = {};
    circularInput['self'] = circularInput;
    const handle = enabledAdapter.startSpan({
      name: 'rag.execute',
      runType: 'chain',
      inputs: circularInput,
    });
    expect(handle.isRecording).toBe(false);

    const prom = metrics.renderPrometheusMetrics();
    expect(prom).toContain(
      `${AI_METRIC_NAMES.LANGSMITH_DROPPED_EVENTS_TOTAL}{reason="OVERSIZED_OR_INVALID"} 1`,
    );
    expect(prom).not.toMatch(/tenant_id|user_id|conversation_id|request_id|correlation_id/);

    await enabledAdapter.shutdown();
  });

  it('isolates Prometheus exporter failures from queue delivery and concurrent enqueues', async () => {
    const brokenExporterMetrics = new AiMetricsService(
      {
        onMetricRecorded: () => {
          throw new Error('Prometheus exporter failure');
        },
      },
      { enabled: true, environment: 'test' },
    );

    const queue = new LangSmithDeliveryQueue(async () => undefined, {
      maxQueueSize: 50,
      drainIntervalMs: 5,
      onQueueStateChange: (state) => brokenExporterMetrics.recordLangSmithQueueState(state),
      onDeliverySuccess: () => brokenExporterMetrics.recordLangSmithDelivery('SUCCESS'),
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        Promise.resolve(queue.enqueue(createStartEvent(`c-${idx}`))),
      ),
    );
    expect(results.every(Boolean)).toBe(true);

    await queue.shutdown(500);
    expect(queue.getStats().deliveredCount).toBe(10);
    expect(queue.getStats().depth).toBe(0);
  });
});
