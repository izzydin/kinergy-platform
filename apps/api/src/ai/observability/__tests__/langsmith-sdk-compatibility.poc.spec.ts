import { Client, RunTree } from 'langsmith';
import { createAnonymizer } from 'langsmith/anonymizer';
import { getCurrentRunTree, traceable, withRunTree } from 'langsmith/traceable';

describe('AI-15.3.1 LangSmith SDK Compatibility POC (T1)', () => {
  it('resolves langsmith, langsmith/traceable, and langsmith/anonymizer exports and executes mocked RunTree lifecycle', async () => {
    const capturedRequests: Array<{ url: string; method: string; body: string }> = [];

    const decodeBody = async (raw: RequestInit['body']): Promise<string> => {
      if (!raw) return '';
      if (typeof raw === 'string') return raw;
      if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
        return Buffer.from(raw).toString('utf8');
      }
      return new Response(raw).text();
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = await decodeBody(init?.body);
      capturedRequests.push({ url, method, body });
      return new Response(JSON.stringify({}), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    };

    const anonymizer = createAnonymizer([
      {
        pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
        replace: '[REDACTED_KEY]',
      },
    ]);

    const client = new Client({
      apiUrl: 'https://mock-langsmith.local',
      apiKey: 'mock-api-key-not-real',
      timeout_ms: 3000,
      autoBatchTracing: true,
      omitTracedRuntimeInfo: true,
      hideInputs: true,
      hideOutputs: true,
      anonymizer,
      fetchImplementation: mockFetch,
      callerOptions: { maxRetries: 1 },
    });

    const rootRun = new RunTree({
      name: 'poc.root',
      run_type: 'chain',
      project_name: 'kinergy-poc',
      client,
      tracingEnabled: true,
      inputs: { secret: 'sk-1234567890abcdef' },
      extra: { metadata: { correlation_id: 'corr-poc-1' } },
      tags: ['env:test', 'subsystem:poc'],
    });

    await rootRun.postRun();

    const childResult = await withRunTree(rootRun, async () => {
      const active = getCurrentRunTree();
      expect(active.id).toBe(rootRun.id);

      const childRun = active.createChild({
        name: 'poc.child',
        run_type: 'llm',
        inputs: { prompt: 'should-be-hidden' },
      });
      await childRun.postRun();
      await childRun.end({ outputs: { text: 'should-be-hidden' } });
      await childRun.patchRun();
      return 'ok';
    });

    expect(childResult).toBe('ok');

    await rootRun.end({ outputs: { status: 'done' } });
    await rootRun.patchRun();
    await client.flush();

    expect(typeof traceable).toBe('function');
    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const serialized = capturedRequests.map((r) => r.body).join('\n');
    expect(serialized).toContain('poc.root');
    expect(serialized).toContain('poc.child');
    expect(serialized).not.toContain('sk-1234567890abcdef');
    expect(serialized).not.toContain('should-be-hidden');
  });
});
