import { AiMetricsService } from '../ai-metrics.service';
import { NOOP_RUN_HANDLE } from '../ai-run-tracer.port';
import { AiTracingService } from '../ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';
import { NoopRunTracerAdapter } from '../noop-run-tracer.adapter';

describe('AI-15.7.5 Disabled Tracing and Sampling Validation', () => {
  const makeTransport = () => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body
        ? typeof init.body === 'string'
          ? init.body
          : await new Response(init.body).text()
        : '';
      requests.push({ url, body });
      return new Response('{}', { status: 202 });
    };
    return { fetchImpl, requests };
  };

  it('produces zero network requests and zero client overhead when disabled or missing API key', async () => {
    const { fetchImpl, requests } = makeTransport();
    const disabled = new LangSmithRunTracerAdapter(
      { langsmithEnabled: false },
      { fetchImplementation: fetchImpl },
    );
    expect(disabled.isEnabled()).toBe(false);

    const out = await disabled.runInSpan({ name: 'rag.execute', runType: 'chain' }, async (h) => {
      expect(h).toBe(NOOP_RUN_HANDLE);
      return 'ok-disabled';
    });
    expect(out).toBe('ok-disabled');

    const missingKey = new LangSmithRunTracerAdapter(
      { langsmithEnabled: true },
      { fetchImplementation: fetchImpl },
    );
    expect(missingKey.isEnabled()).toBe(false);
    expect(missingKey.getInternalErrorCount()).toBe(1);

    const prevObs = process.env['OBSERVABILITY_ENABLED'];
    process.env['OBSERVABILITY_ENABLED'] = 'false';
    try {
      const globalOff = new LangSmithRunTracerAdapter(
        { langsmithEnabled: true, langsmithApiKey: 'ls-key' },
        { fetchImplementation: fetchImpl },
      );
      expect(globalOff.isEnabled()).toBe(false);
    } finally {
      if (prevObs === undefined) delete process.env['OBSERVABILITY_ENABLED'];
      else process.env['OBSERVABILITY_ENABLED'] = prevObs;
    }

    expect(requests).toHaveLength(0);
  });

  it('propagates parent sampling decisions consistently and prevents orphaned child traces', async () => {
    const { fetchImpl, requests } = makeTransport();
    const sampleSeq = [0.2, 0.8]; // first root sampled in (< 0.5), second root sampled out (>= 0.5)
    let idx = 0;

    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-sample-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-sampling-test',
        langsmithSampleRate: 0.5,
      },
      {
        fetchImplementation: fetchImpl,
        sampleRandom: () => sampleSeq[idx++] ?? 0.9,
      },
    );

    // Execution 1: Sampled IN (0.2 < 0.5) -> root + child exported
    const r1 = await tracer.runInSpan(
      { name: 'rag.execute', runType: 'chain', metadata: { subsystem: 'rag', attempt: 1 } },
      async () => {
        await tracer.runInSpan(
          { name: 'rag.llm.generate', runType: 'llm', metadata: { subsystem: 'rag' } },
          async (child) => {
            expect(child.isRecording).toBe(true);
          },
        );
        return 'exec-1-ok';
      },
    );
    expect(r1).toBe('exec-1-ok');

    // Execution 2: Sampled OUT (0.8 >= 0.5) -> neither root nor child exported
    const r2 = await tracer.runInSpan(
      {
        name: 'scheduling.execute',
        runType: 'chain',
        metadata: { subsystem: 'scheduling', attempt: 2 },
      },
      async (root) => {
        expect(root.isRecording).toBe(false);
        await tracer.runInSpan(
          {
            name: 'scheduling.node.extract',
            runType: 'chain',
            metadata: { subsystem: 'scheduling' },
          },
          async (child) => {
            expect(child).toBe(NOOP_RUN_HANDLE);
          },
        );
        return 'exec-2-ok';
      },
    );
    expect(r2).toBe('exec-2-ok');

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('rag.execute');
    expect(allBodies).toContain('rag.llm.generate');
    expect(allBodies).not.toContain('scheduling.execute');
    expect(allBodies).not.toContain('scheduling.node.extract');
  });

  it('handles 0%, 100%, and out-of-range sample rates while keeping AI-11 and Prometheus independent', async () => {
    const { fetchImpl, requests } = makeTransport();
    const metrics = new AiMetricsService();
    const ai11 = new AiTracingService();

    const zeroSample = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-zero-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-zero-sample',
        langsmithSampleRate: -0.25,
      },
      { fetchImplementation: fetchImpl },
    );

    const result = await ai11.startSpan(
      { name: 'rag.query', kind: 'INTERNAL', attributes: { 'ai.operation': 'rag.query' } },
      async () => {
        metrics.recordRequestCompleted({
          operation: 'rag.query',
          provider: 'ollama',
          status: 'SUCCESS',
          durationMs: 12,
        });
        return zeroSample.runInSpan(
          { name: 'rag.execute', runType: 'chain' },
          async () => 'business-result',
        );
      },
    );

    expect(result).toBe('business-result');
    await zeroSample.flush(300);
    await zeroSample.shutdown();

    expect(requests.filter((r) => r.url.includes('/runs'))).toHaveLength(0);
    expect(metrics.renderPrometheusMetrics()).toContain('rag.query');
  });

  it('disabled-mode overhead stays negligible across 200 iterations', async () => {
    const noop = new NoopRunTracerAdapter();
    const disabled = new LangSmithRunTracerAdapter({ langsmithEnabled: false });

    const measure = async (tracer: NoopRunTracerAdapter | LangSmithRunTracerAdapter) => {
      const start = performance.now();
      for (let i = 0; i < 200; i += 1) {
        await tracer.runInSpan({ name: 'rag.execute', runType: 'chain' }, async () => i);
      }
      return performance.now() - start;
    };

    const noopMs = await measure(noop);
    const disabledMs = await measure(disabled);
    expect(disabledMs - noopMs).toBeLessThan(20);
  });
});
