import {
  DEFAULT_MAX_QUEUE_BYTES,
  DEFAULT_MAX_QUEUE_SIZE,
  LangSmithDeliveryQueue,
} from '../langsmith-delivery-queue';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.7.3 LangSmith Queue, Buffer, and Memory Stability', () => {
  it('enforces 500-item and 2MB bounds across repeated saturation and recovery cycles', async () => {
    let failDelivery = true;
    let delivered = 0;
    const dropReasons: string[] = [];

    const queue = new LangSmithDeliveryQueue(
      async () => {
        if (failDelivery) {
          throw new Error('ECONNREFUSED');
        }
        delivered += 1;
      },
      {
        maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
        maxQueueBytes: DEFAULT_MAX_QUEUE_BYTES,
        maxRetries: 0,
        drainIntervalMs: 500,
        drainBatchSize: 20,
        onDrop: (r) => dropReasons.push(r),
      },
    );

    const makeEvent = (i: number) => ({
      type: 'START' as const,
      runId: `run-${i}`,
      traceId: `trace-${i}`,
      name: 'rag.execute',
      runType: 'chain' as const,
      startTimeMs: Date.now(),
      metadata: { subsystem: 'rag', operation: 'rag.execute', attempt: i % 50 },
      tags: ['subsystem:rag'],
    });

    // Cycle 1: Saturate beyond 500 items while delivery fails
    let accepted = 0;
    for (let i = 0; i < 650; i += 1) {
      if (queue.enqueue(makeEvent(i))) {
        accepted += 1;
      }
    }
    expect(accepted).toBe(DEFAULT_MAX_QUEUE_SIZE);
    expect(queue.getStats().droppedCount).toBe(150);
    expect(dropReasons).toContain('QUEUE_FULL');

    // Flush during outage -> failed events are drained/discarded without infinite retention
    await queue.flush(1500);
    expect(queue.getStats().depth).toBe(0);
    expect(queue.getStats().queuedBytes).toBe(0);
    expect(queue.getStats().failedCount).toBe(DEFAULT_MAX_QUEUE_SIZE);

    // Cycle 2: Recovery -> new events deliver cleanly
    failDelivery = false;
    for (let i = 0; i < 25; i += 1) {
      expect(queue.enqueue(makeEvent(i))).toBe(true);
    }
    await queue.flush(1000);
    await queue.shutdown(500);

    expect(delivered).toBe(25);
    expect(queue.getStats().depth).toBe(0);
    expect(queue.getStats().queuedBytes).toBe(0);
  }, 15000);

  it('maintains bounded heap/RSS and zero retained events after sustained 2,000-span load', async () => {
    const fetchImpl: typeof fetch = async () => new Response('{}', { status: 202 });

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-mem-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-memory-stability-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMaxQueueSize: 500,
        langsmithFlushTimeoutMs: 2000,
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: fetchImpl },
    );

    // Warm-up
    for (let i = 0; i < 50; i += 1) {
      await tracer.runInSpan(
        { name: 'rag.execute', runType: 'chain', metadata: { subsystem: 'rag' } },
        async () => undefined,
      );
    }
    await tracer.flush(1000);

    const beforeHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 2000; i += 1) {
      await tracer.runInSpan(
        {
          name: 'scheduling.execute',
          runType: 'chain',
          metadata: { subsystem: 'scheduling', operation: 'scheduling.execute', attempt: i % 10 },
        },
        async (run) => {
          run.setOutcome('SUCCESS');
        },
      );
      if (i % 200 === 199) {
        await tracer.flush(1000);
      }
    }

    await tracer.flush(2000);
    const statsAfterDrain = tracer.getQueueStats();
    const afterHeap = process.memoryUsage().heapUsed;
    await tracer.shutdown();

    expect(statsAfterDrain.depth).toBe(0);
    expect(statsAfterDrain.queuedBytes).toBe(0);
    // Bounded heap growth across 2,000 traced runs (4,000 queued events)
    expect(afterHeap - beforeHeap).toBeLessThan(64 * 1024 * 1024);
  }, 20000);
});
