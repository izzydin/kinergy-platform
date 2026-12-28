import {
  LangSmithPayloadSanitizer,
  SANITIZER_MAX_ARRAY_LENGTH,
  SANITIZER_MAX_STRING_LENGTH,
} from '../langsmith-payload-sanitizer';

describe('AI-15.3.3 LangSmithPayloadSanitizer (21-Case Security Matrix)', () => {
  const defaultSanitizer = new LangSmithPayloadSanitizer();
  const ioEnabledSanitizer = new LangSmithPayloadSanitizer({
    inputsEnabled: true,
    outputsEnabled: true,
    allowHashedIds: true,
    hmacSecret: 'test-hmac-secret-at-least-32-chars-long!',
  });

  it('drops raw tenantId, userId, actorId, clientId, conversationId, and unknown metadata fields (Cases 1-4, 17)', () => {
    const res = defaultSanitizer.sanitizeMetadata({
      operation: 'rag.query',
      tenantId: 'tenant-raw-1',
      userId: 'user-raw-1',
      actorId: 'actor-raw-1',
      clientId: 'client-raw-1',
      conversationId: 'conv-raw-1',
      custom_debug_blob: 'should-drop',
    } as Record<string, string>);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({ operation: 'rag.query' });
    }
  });

  it('suppresses inputs/outputs by default (Case 8)', () => {
    expect(defaultSanitizer.sanitizeInputs({ query_summary: 'hello' })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(defaultSanitizer.sanitizeOutputs({ response_summary: 'world' })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it('redacts PHI, SOAP notes, API keys, JWTs, DB URLs, and Bearer tokens (Cases 5-6, 9-12)', () => {
    const res = ioEnabledSanitizer.sanitizeInputs({
      query_summary: 'Paciente con historia clínica y nota SOAP S: dolor',
      response_summary:
        'Bearer abcdef12345 sk-secretkey123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig postgresql://u:p@host/db',
    });

    expect(res.ok).toBe(true);
    if (res.ok && res.value) {
      expect(res.value['query_summary']).toBe('[REDACTED_PHI]');
      const out = String(res.value['response_summary']);
      expect(out).not.toContain('abcdef12345');
      expect(out).not.toContain('sk-secretkey123456');
      expect(out).not.toContain('eyJhbGci');
      expect(out).not.toContain('postgresql://');
    }
  });

  it('drops appointment details, sensitive nested keys, and bounds depth/arrays/strings (Cases 7, 13-16)', () => {
    const longString = 'x'.repeat(500);
    const manyItems = Array.from({ length: 20 }, (_, i) =>
      i === 1 ? 'sk-secretkey123456' : `item-${i}`,
    );

    const res = ioEnabledSanitizer.sanitizeOutputs({
      appointmentInfo: 'should-drop',
      items: [
        ...manyItems.slice(0, 5),
        { level2: { level3: { deep: 'too-deep', secret: 'hidden' } } },
        ...manyItems.slice(5),
      ],
      response_summary: longString,
    });

    expect(res.ok).toBe(true);
    if (res.ok && res.value) {
      expect(res.value['appointmentInfo']).toBeUndefined();
      expect((res.value['response_summary'] as string).length).toBe(SANITIZER_MAX_STRING_LENGTH);
      const items = res.value['items'] as unknown[];
      expect(items.length).toBeLessThanOrEqual(SANITIZER_MAX_ARRAY_LENGTH);
      expect(JSON.stringify(items)).not.toContain('sk-secretkey123456');
      expect(JSON.stringify(items)).not.toContain('hidden');
      expect(JSON.stringify(items)).toContain('[MAX_DEPTH]');
    }
  });

  it('fails closed on circular/malformed payloads and sanitizer exceptions (Cases 18-19)', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const res = ioEnabledSanitizer.sanitizeInputs({ items: [circular] });
    expect(res.ok).toBe(false);
  });

  it('computes versioned HMAC-SHA-256 only when enabled with secret, never plain SHA-256', () => {
    expect(defaultSanitizer.hashIdentifier('tenant-1')).toBeUndefined();
    const noSecret = new LangSmithPayloadSanitizer({ allowHashedIds: true });
    expect(noSecret.hashIdentifier('tenant-1')).toBeUndefined();

    const hashed = ioEnabledSanitizer.hashIdentifier('tenant-1');
    expect(hashed).toMatch(/^v1:[0-9a-f]{16}$/);
  });

  it('sanitizes errors via classifyAiException without raw stacks', () => {
    const err = new Error('Connection failed to postgresql://user:pass@localhost:5432/db');
    const res = defaultSanitizer.sanitizeError(err);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.safeMessage).not.toContain('user:pass');
      expect(res.value).not.toHaveProperty('stack');
    }
  });
});
