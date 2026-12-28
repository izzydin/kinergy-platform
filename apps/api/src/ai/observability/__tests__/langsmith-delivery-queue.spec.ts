import { LangSmithDeliveryQueue, TelemetryQueueEvent } from '../langsmith-delivery-queue';

describe('AI-15.3.4 LangSmithDeliveryQueue (Bounded Async Delivery & Resilience)', () => {
  it('enforces maxQueueSize=500 and drops overflow events without blocking', async () => {
    const delivered: TelemetryQueueEvent[] = [];
    let dropped = 0;
    const queue = new LangSmithDeliveryQueue(
      async (ev) => {
        await new Promise((r) => setTimeout(r, 20));
        delivered.push(ev);
      },
      {
        maxQueueSize: 500,
        drainIntervalMs: 50,
        onDrop: () => {
          dropped += 1;
        },
      },
    );

    const durationsMs: number[] = [];
    for (let i = 0; i < 550; i++) {
      const start = performance.now();
      queue.enqueue({
        type: 'START',
        runId: `run-${i}`,
        traceId: `trace-${i}`,
        name: 'rag.query',
        runType: 'chain',
        startTimeMs: Date.now(),
        metadata: {},
        tags: [],
      });
      durationsMs.push(performance.now() - start);
    }

    expect(queue.getDepth()).toBe(500);
    expect(dropped).toBe(50);

    const sorted = [...durationsMs].sort((a, b) => a - b);
    const avg = durationsMs.reduce((a, b) => a + b, 0) / durationsMs.length;
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
    const p99 = sorted[Math.floor(sorted.length * 0.99)] ?? 0;
    const max = sorted[sorted.length - 1] ?? 0;
    // Verify enqueue stays sub-millisecond in-memory
    expect(p95).toBeLessThan(1.0);
    expect(avg).toBeLessThan(1.0);
    // Emit observed benchmark stats for AI-15.3.4 report
    console.warn(
      `[AI-15.3.4 Benchmark 550 enqueues] avg=${avg.toFixed(4)}ms p95=${p95.toFixed(4)}ms p99=${p99.toFixed(4)}ms max=${max.toFixed(4)}ms`,
    );

    await queue.shutdown(100);
  });

  it('preserves START -> END order, parentRunId relationships, and isolates failed events', async () => {
    const order: string[] = [];
    let failures = 0;

    const queue = new LangSmithDeliveryQueue(
      async (ev) => {
        if (ev.runId === 'run-fail') {
          throw new Error('network error');
        }
        order.push(
          `${ev.type}:${ev.runId}:${ev.type === 'START' ? (ev.parentRunId ?? 'root') : ''}`,
        );
      },
      {
        maxRetries: 1,
        drainIntervalMs: 5,
        onDeliveryError: () => {
          failures += 1;
        },
      },
    );

    queue.enqueue({
      type: 'START',
      runId: 'run-1',
      traceId: 't-1',
      name: 'rag.query',
      runType: 'chain',
      startTimeMs: 1,
      metadata: {},
      tags: [],
    });
    queue.enqueue({
      type: 'START',
      runId: 'run-fail',
      traceId: 't-1',
      parentRunId: 'run-1',
      name: 'rag.broken',
      runType: 'retriever',
      startTimeMs: 2,
      metadata: {},
      tags: [],
    });
    queue.enqueue({
      type: 'START',
      runId: 'run-2',
      traceId: 't-1',
      parentRunId: 'run-1',
      name: 'ollama.generate',
      runType: 'llm',
      startTimeMs: 3,
      metadata: {},
      tags: [],
    });
    queue.enqueue({
      type: 'END',
      runId: 'run-2',
      endTimeMs: 4,
    });
    queue.enqueue({
      type: 'END',
      runId: 'run-1',
      endTimeMs: 5,
    });

    await queue.flush(1000);
    await queue.shutdown(200);

    expect(failures).toBe(1);
    expect(order).toEqual(['START:run-1:root', 'START:run-2:run-1', 'END:run-2:', 'END:run-1:']);
  });

  it('bounds shutdown duration when delivery hangs', async () => {
    const queue = new LangSmithDeliveryQueue(async () => new Promise<void>(() => undefined), {
      drainIntervalMs: 5,
    });

    queue.enqueue({
      type: 'START',
      runId: 'run-hang',
      traceId: 't-hang',
      name: 'rag.query',
      runType: 'chain',
      startTimeMs: 1,
      metadata: {},
      tags: [],
    });

    const start = Date.now();
    await queue.shutdown(150);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(600);
    expect(
      queue.enqueue({
        type: 'END',
        runId: 'run-hang',
        endTimeMs: 2,
      }),
    ).toBe(false);
  });
});
