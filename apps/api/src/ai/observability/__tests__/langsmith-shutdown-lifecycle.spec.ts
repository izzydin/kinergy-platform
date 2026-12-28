import { LangSmithDeliveryQueue } from '../langsmith-delivery-queue';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.7.4 LangSmith Shutdown, Flush, and Lifecycle Reliability', () => {
  it('completes empty-queue shutdown immediately and rejects post-shutdown enqueues', async () => {
    const drops: string[] = [];
    const queue = new LangSmithDeliveryQueue(async () => undefined, {
      onDrop: (r) => drops.push(r),
    });

    const t0 = performance.now();
    await queue.shutdown(500);
    expect(performance.now() - t0).toBeLessThan(100);

    const accepted = queue.enqueue({
      type: 'START',
      runId: 'post-shutdown-1',
      traceId: 'post-shutdown-1',
      name: 'rag.execute',
      runType: 'chain',
      startTimeMs: Date.now(),
      metadata: { subsystem: 'rag' },
      tags: [],
    });
    expect(accepted).toBe(false);
    expect(drops).toContain('SHUTTING_DOWN');
  });

  it('delivers small pending queue cleanly on shutdown', async () => {
    const delivered: string[] = [];
    const queue = new LangSmithDeliveryQueue(
      async (ev) => {
        delivered.push(ev.runId);
      },
      { drainIntervalMs: 500 },
    );

    queue.enqueue({
      type: 'START',
      runId: 'small-1',
      traceId: 'small-1',
      name: 'rag.execute',
      runType: 'chain',
      startTimeMs: Date.now(),
      metadata: { subsystem: 'rag' },
      tags: [],
    });

    await queue.shutdown(500);
    expect(delivered).toEqual(['small-1']);
    expect(queue.getStats().depth).toBe(0);
    expect(queue.getStats().queuedBytes).toBe(0);
  });

  it('respects finite flush deadline under hung transport and clears remaining queue', async () => {
    const hungFetch: typeof fetch = async (_input, init) => {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 4000);
        if (t.unref) t.unref();
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve(undefined);
        });
      });
      return new Response('{}', { status: 202 });
    };

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-shutdown-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-shutdown-test',
        langsmithTimeoutMs: 150,
        langsmithFlushTimeoutMs: 200,
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: hungFetch },
    );

    for (let i = 0; i < 10; i += 1) {
      await tracer.runInSpan(
        { name: 'scheduling.execute', runType: 'chain', metadata: { subsystem: 'scheduling' } },
        async () => undefined,
      );
    }

    const start = performance.now();
    // Concurrent / repeated shutdown calls must be idempotent and bounded
    await Promise.all([tracer.shutdown(), tracer.onModuleDestroy()]);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(800);
    expect(tracer.isEnabled()).toBe(false);
    expect(tracer.getQueueStats().depth).toBe(0);
    expect(tracer.getQueueStats().queuedBytes).toBe(0);
  });

  it('shuts down cleanly when API is unavailable (ECONNREFUSED) without throwing', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-shutdown-fail-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-shutdown-fail-test',
        langsmithTimeoutMs: 150,
        langsmithFlushTimeoutMs: 200,
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: failingFetch },
    );

    await tracer.runInSpan(
      { name: 'rag.execute', runType: 'chain', metadata: { subsystem: 'rag' } },
      async () => undefined,
    );

    const start = performance.now();
    await expect(tracer.onModuleDestroy()).resolves.toBeUndefined();
    expect(performance.now() - start).toBeLessThan(800);
    expect(tracer.getQueueStats().depth).toBe(0);
  });
});
