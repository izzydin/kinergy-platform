import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { LangGraphRuntimeAdapter } from '../../agent/adapters/langgraph-runtime.adapter';
import { InMemoryLangGraphCheckpointerAdapter } from '../../agent/adapters/in-memory-langgraph-checkpointer.adapter';
import { LANGSMITH_METADATA_SCHEMA, MAX_DURATION_MS } from '../langsmith-metadata.schema';
import { LangSmithPayloadSanitizer } from '../langsmith-payload-sanitizer';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

describe('AI-15.6.2 Centralized Observability Metadata Allowlisting', () => {
  it('accepts valid allowlisted metadata types and enums while discarding malicious/unknown keys', () => {
    const sanitizer = new LangSmithPayloadSanitizer();
    const res = sanitizer.sanitizeMetadata({
      subsystem: 'scheduling',
      operation: 'scheduling.tool.check_appointment_availability',
      environment: 'development',
      provider: 'ollama',
      model: 'qwen3:4b',
      outcome: 'SUCCESS',
      access_mode: 'READ_ONLY',
      candidate_count: 3,
      duration_ms: 42.5,
      grounded: true,
      // Malicious / prohibited fields
      clientName: 'Carlos Fernández',
      clientId: 'client-123',
      appointmentId: 'appt-456',
      tenantId: 'tenant-789',
      userId: 'user-1',
      conversationId: 'conv-1',
      threadId: 'thread-1',
      phone: '+59170000000',
      email: 'carlos@example.com',
      medicalHistory: 'Lumbalgia aguda',
      soapNote: 'S: Dolor lumbar',
      appointmentDate: '2026-06-15',
      appointmentTime: '10:00',
      message: 'Hola quiero cita',
      prompt: 'System prompt',
      response: 'Assistant response',
      toolArguments: { raw: true },
      checkpointState: { phase: 'AWAITING_CONFIRMATION' },
      dynamicUserKey_123: 'injected',
    } as unknown as Record<string, string | number | boolean>);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        subsystem: 'scheduling',
        operation: 'scheduling.tool.check_appointment_availability',
        environment: 'development',
        provider: 'ollama',
        model: 'qwen3:4b',
        outcome: 'SUCCESS',
        access_mode: 'READ_ONLY',
        candidate_count: 3,
        duration_ms: 42.5,
        grounded: true,
      });
    }
  });

  it('rejects invalid enum values, invalid numbers, non-integers, null, and object coercion', () => {
    const sanitizer = new LangSmithPayloadSanitizer();
    const res = sanitizer.sanitizeMetadata({
      environment: 'hacker-env',
      subsystem: 'billing',
      search_mode: 'RAW_SQL',
      access_mode: 'SUPERUSER',
      checkpoint_backend: 'redis',
      checkpoint_outcome: 'EXPORTED',
      outcome: 'CUSTOM_BAD',
      duration_ms: -5,
      candidate_count: 1.5,
      result_count: Number.NaN,
      top_k: Number.POSITIVE_INFINITY,
      retry_count: null,
      model: 'qwen3:4b; DROP TABLE users;',
      operation: 'rag.execute with spaces',
      tool_name: { nested: 'object' },
      grounded: 'true',
    } as unknown as Record<string, string | number | boolean>);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({});
    }

    const tooLongDuration = sanitizer.sanitizeMetadata({
      duration_ms: MAX_DURATION_MS + 1,
    });
    expect(tooLongDuration.ok).toBe(true);
    if (tooLongDuration.ok) {
      expect(tooLongDuration.value).toEqual({});
    }
  });

  it('fails closed on circular references when inputs/outputs are enabled', () => {
    const sanitizer = new LangSmithPayloadSanitizer({ inputsEnabled: true, outputsEnabled: true });
    const circular: Record<string, unknown> = { label: 'test' };
    circular['self'] = circular;

    const res = sanitizer.sanitizeOutputs({ items: circular });
    expect(res.ok).toBe(false);
  });

  it('sanitizes tags strictly to static safe tokens', () => {
    const sanitizer = new LangSmithPayloadSanitizer();
    const tags = sanitizer.sanitizeTags([
      'subsystem:scheduling',
      'op:rag.execute',
      'unsafe tag with spaces',
      'Bearer secret-token',
      'valid_tag-1',
    ]);
    expect(tags).toEqual(['subsystem:scheduling', 'op:rag.execute', 'valid_tag-1']);
  });

  it('verifies final serialized HTTP payload via LangSmithRunTracerAdapter excludes all prohibited metadata', async () => {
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
        langsmithApiKey: 'ls-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-security-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    await tracer.runInSpan(
      {
        name: 'scheduling.execute',
        runType: 'chain',
        metadata: {
          subsystem: 'scheduling',
          operation: 'scheduling.execute',
          clientName: 'Secret Patient',
          soapNote: 'S: Dolor',
          tenantId: 'tenant-secret',
          environment: 'invalid-env',
        } as unknown as Record<string, string>,
        tags: ['subsystem:scheduling', 'user message tag'],
      },
      async (run) => {
        run.setMetadata({
          outcome: 'SUCCESS',
          appointmentId: 'appt-secret-999',
        } as unknown as Record<string, string>);
      },
    );

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('scheduling.execute');
    expect(allBodies).not.toContain('Secret Patient');
    expect(allBodies).not.toContain('Dolor');
    expect(allBodies).not.toContain('tenant-secret');
    expect(allBodies).not.toContain('invalid-env');
    expect(allBodies).not.toContain('appt-secret-999');
    expect(allBodies).not.toContain('user message tag');
  });

  it('explicitly suppresses native @langchain/core callbacks in LangGraphRuntimeAdapter.invoke (SEC-01)', async () => {
    const prevTracing = process.env['LANGCHAIN_TRACING_V2'];
    process.env['LANGCHAIN_TRACING_V2'] = 'true';
    try {
      const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
      const runtime = new LangGraphRuntimeAdapter(
        { ...DEFAULT_AI_CONFIG, enabled: true, langgraphEnabled: true },
        checkpointer,
      );
      const invokeMock = jest.fn(async () => ({ ok: true }));
      await runtime.invoke(
        { invoke: invokeMock },
        { test: true },
        { threadId: 't-1', tenantId: 'ten-1' },
      );

      expect(invokeMock).toHaveBeenCalledTimes(1);
      const passedConfig = (invokeMock.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(passedConfig['callbacks']).toEqual([]);
    } finally {
      if (prevTracing === undefined) {
        delete process.env['LANGCHAIN_TRACING_V2'];
      } else {
        process.env['LANGCHAIN_TRACING_V2'] = prevTracing;
      }
    }
  });

  it('every schema entry has non-empty justification', () => {
    for (const [key, rule] of LANGSMITH_METADATA_SCHEMA.entries()) {
      expect(rule.key).toBe(key);
      expect(rule.justification.trim().length).toBeGreaterThan(0);
    }
  });
});
