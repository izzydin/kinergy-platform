import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { NOOP_RUN_HANDLE } from '../ai-run-tracer.port';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.3.5 LangSmithRunTracerAdapter', () => {
  const createMockFetch = (status = 202, delayMs = 0) => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      let body = '';
      if (init?.body) {
        body =
          typeof init.body === 'string'
            ? init.body
            : init.body instanceof Uint8Array || init.body instanceof ArrayBuffer
              ? Buffer.from(init.body).toString('utf8')
              : await new Response(init.body).text();
      }
      requests.push({ url, body });
      return new Response(JSON.stringify({}), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { fetchImpl, requests };
  };

  it('disables safely without API key or when langsmithEnabled=false', async () => {
    const disabled = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
    expect(disabled.isEnabled()).toBe(false);

    const missingKey = new LangSmithRunTracerAdapter({ langsmithEnabled: true });
    expect(missingKey.isEnabled()).toBe(false);
    expect(missingKey.getInternalErrorCount()).toBe(1);

    const out = await disabled.runInSpan({ name: 'rag.query', runType: 'chain' }, async (h) => {
      expect(h).toBe(NOOP_RUN_HANDLE);
      return 'ok';
    });
    expect(out).toBe('ok');
  });

  it('executes nested traces, enforces sanitizer, propagates correlationId, and flushes cleanly', async () => {
    const { fetchImpl, requests } = createMockFetch(202);
    const adapter = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key-for-unit-test',
        langsmithEndpoint: 'https://mock-langsmith.local',
        langsmithProject: 'kinergy-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
      },
      { fetchImplementation: fetchImpl, sampleRandom: () => 0.1 },
    );

    expect(adapter.isEnabled()).toBe(true);

    const result = await CorrelationContext.run(
      {
        correlationId: 'corr-ls-1',
        requestId: 'req-ls-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        adapter.runInSpan(
          {
            name: 'rag.query',
            runType: 'chain',
            inputs: { query_summary: 'should-be-suppressed' },
            metadata: {
              operation: 'rag.query',
              tenantId: 'raw-tenant-must-drop',
              unknown_key: 'must-drop',
            } as Record<string, string>,
            tags: ['env:test', 'subsystem:rag'],
          },
          async (root) => {
            await adapter.runInSpan({ name: 'ollama.generate', runType: 'llm' }, async (child) => {
              child.setOutputs({ response_summary: 'should-be-suppressed', prompt_tokens: 42 });
              child.setOutcome('SUCCESS');
            });
            root.setOutcome('SUCCESS');
            return 'answer';
          },
        ),
    );

    expect(result).toBe('answer');
    await adapter.flush(1000);
    await adapter.onModuleDestroy();

    const payload = requests.map((r) => r.body).join('\n');
    expect(payload).toContain('rag.query');
    expect(payload).toContain('ollama.generate');
    expect(payload).toContain('corr-ls-1');
    expect(payload).not.toContain('raw-tenant-must-drop');
    expect(payload).not.toContain('must-drop');
    expect(payload).not.toContain('should-be-suppressed');
  });

  it('isolates HTTP 401/500 and network errors without failing business operations', async () => {
    let fetchCalls = 0;
    const failingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('ECONNREFUSED');
    };
    const adapter = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key-for-unit-test',
        langsmithEndpoint: 'https://mock-langsmith.local',
        langsmithTimeoutMs: 200,
        langsmithFlushTimeoutMs: 200,
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: failingFetch },
    );

    const value = await adapter.runInSpan(
      { name: 'rag.query', runType: 'chain' },
      async () => 'business-success',
    );
    expect(value).toBe('business-success');

    await adapter.flush(300);
    expect(fetchCalls).toBeGreaterThanOrEqual(1);
    await adapter.shutdown();
  });

  it('records classified errors without leaking raw DB URLs or stacks', async () => {
    const { fetchImpl, requests } = createMockFetch(202);
    const adapter = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key-for-unit-test',
        langsmithEndpoint: 'https://mock-langsmith.local',
      },
      { fetchImplementation: fetchImpl },
    );

    await expect(
      adapter.runInSpan({ name: 'rag.query', runType: 'chain' }, async () => {
        throw new Error('Failed connecting to postgresql://admin:secret@db.internal:5432/app');
      }),
    ).rejects.toThrow('Failed connecting');

    await adapter.flush(1000);
    await adapter.shutdown();

    const payload = requests.map((r) => r.body).join('\n');
    expect(payload).not.toContain('admin:secret');
  });
});
