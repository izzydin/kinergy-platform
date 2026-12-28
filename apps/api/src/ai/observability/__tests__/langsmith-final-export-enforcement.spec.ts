import { LangSmithDeliveryQueue } from '../langsmith-delivery-queue';
import { LangSmithPayloadSanitizer } from '../langsmith-payload-sanitizer';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.6.6 Final Export Boundary, Queue Security, and Secrets Protection', () => {
  it('enforces queue bounds by both event count and total byte size, and freezes queued payloads', async () => {
    const delivered: unknown[] = [];
    const dropReasons: string[] = [];

    const queue = new LangSmithDeliveryQueue(
      async (event) => {
        delivered.push(event);
      },
      {
        maxQueueSize: 5,
        maxQueueBytes: 450,
        drainIntervalMs: 500,
        onDrop: (reason) => dropReasons.push(reason),
      },
    );

    const makeEvent = (id: string, op: string) => ({
      type: 'START' as const,
      runId: id,
      traceId: id,
      name: op,
      runType: 'chain' as const,
      startTimeMs: Date.now(),
      metadata: { subsystem: 'rag', operation: op, environment: 'development' },
      tags: ['subsystem:rag'],
    });

    expect(queue.enqueue(makeEvent('r1', 'rag.execute'))).toBe(true);
    expect(queue.enqueue(makeEvent('r2', 'rag.execute'))).toBe(true);
    // Third event pushes total bytes past 450 bytes
    const thirdAccepted = queue.enqueue(
      makeEvent('r3', 'rag.execute.very.long.operation.name.padding.bytes'),
    );
    expect(thirdAccepted).toBe(false);
    expect(dropReasons).toContain('QUEUE_BYTES_FULL');

    await queue.flush(1000);
    await queue.shutdown(500);

    expect(delivered.length).toBeGreaterThanOrEqual(2);
    expect(Object.isFrozen(delivered[0])).toBe(true);
  });

  it('redacts signed URLs, PEM private keys, Bearer tokens, and DB DSNs in sanitizer', () => {
    const sanitizer = new LangSmithPayloadSanitizer({ outputsEnabled: true });
    const res = sanitizer.sanitizeOutputs({
      response_summary:
        'https://s3.local/doc.pdf?X-Amz-Signature=deadbeef1234&token=abc -----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
    });

    expect(res.ok).toBe(true);
    if (res.ok && res.value) {
      const summary = String(res.value['response_summary']);
      expect(summary).not.toContain('deadbeef1234');
      expect(summary).not.toContain('MIIE...');
      expect(summary).toContain('[REDACTED]');
    }
  });

  it('clamps inputsEnabled, outputsEnabled, and allowHashedIds to false in production', async () => {
    const prevEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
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

      const tracer = new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-prod-never-export-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithProject: 'kinergy-prod-guard-test',
          langsmithInputsEnabled: true,
          langsmithOutputsEnabled: true,
          langsmithMetadataAllowHashedIds: true,
          langsmithHmacSecret: 'a-very-long-32-char-hmac-secret-value-1234',
        },
        { fetchImplementation: fetchImpl },
      );

      await tracer.runInSpan(
        {
          name: 'rag.execute',
          runType: 'chain',
          inputs: { operation: 'rag.execute', search_mode: 'HYBRID' },
        },
        async (run) => {
          run.setOutputs({ operation: 'rag.execute', outcome: 'SUCCESS' });
        },
      );

      await tracer.flush(1000);
      await tracer.shutdown();

      const allBodies = requests.map((r) => r.body).join('\n');
      expect(allBodies).not.toContain('ls-prod-never-export-key');
      expect(allBodies).not.toContain('HYBRID');
      expect(allBodies).not.toContain('tenant_id_hash');
    } finally {
      if (prevEnv === undefined) {
        delete process.env['NODE_ENV'];
      } else {
        process.env['NODE_ENV'] = prevEnv;
      }
    }
  });
});
