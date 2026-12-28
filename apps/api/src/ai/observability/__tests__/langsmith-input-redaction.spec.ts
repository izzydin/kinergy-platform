import { LangSmithPayloadSanitizer } from '../langsmith-payload-sanitizer';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

const SENSITIVE_FIXTURE = {
  clientName: 'María Fernanda Rojas',
  clientId: 'cli-98765-secret',
  phone: '+591-71234567',
  email: 'maria.rojas@kinergy-test.local',
  appointmentDate: '2026-07-22',
  appointmentTime: '15:30',
  conversationMessage: 'Hola necesito reprogramar mi sesión de rodilla derecha',
  systemPrompt: 'SYSTEM_SECRET_PROMPT: You are a clinical assistant',
  extractedEntity: 'rodilla derecha ligamento cruzado',
  medicalHistory: 'Paciente con antecedente de meniscectomía parcial',
  soapNote: 'S: Dolor 7/10 O: Edema articular A: Tendinopatía P: Crioterapia',
  clinicalEvaluation: 'Goniometría flexión 95 grados',
  credential: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature',
  dbUrl: 'postgresql://admin:supersecret@db.internal:5432/kinergy',
} as const;

describe('AI-15.6.3 Input and Conversation-Content Redaction', () => {
  it('suppresses all inputs when AI_LANGSMITH_INPUTS_ENABLED=false (default)', async () => {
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
        langsmithProject: 'kinergy-input-redaction-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
      },
      { fetchImplementation: fetchImpl },
    );

    await tracer.runInSpan(
      {
        name: 'scheduling.execute',
        runType: 'chain',
        inputs: {
          ...SENSITIVE_FIXTURE,
          messages: [{ role: 'user', content: SENSITIVE_FIXTURE.conversationMessage }],
          nested: { soap: SENSITIVE_FIXTURE.soapNote },
          operation: 'scheduling.execute',
          query_length: 55,
        },
      },
      async (run) => {
        run.setInputs({ prompt: SENSITIVE_FIXTURE.systemPrompt });
      },
    );

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies.length).toBeGreaterThan(0);
    for (const val of Object.values(SENSITIVE_FIXTURE)) {
      expect(allBodies).not.toContain(val);
    }
  });

  it('structurally excludes conversation/clinical/nested inputs even when inputsEnabled=true in controlled dev', async () => {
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
        langsmithProject: 'kinergy-input-redaction-dev',
        langsmithInputsEnabled: true,
        langsmithOutputsEnabled: false,
      },
      { fetchImplementation: fetchImpl },
    );

    await tracer.runInSpan(
      {
        name: 'rag.execute',
        runType: 'chain',
        inputs: {
          operation: 'rag.execute',
          search_mode: 'HYBRID',
          query_length: 48,
          query_summary: SENSITIVE_FIXTURE.conversationMessage,
          response_summary: SENSITIVE_FIXTURE.soapNote,
          items: [{ text: SENSITIVE_FIXTURE.medicalHistory }],
          messages: [{ role: 'user', content: SENSITIVE_FIXTURE.systemPrompt }],
          toolArguments: {
            clientName: SENSITIVE_FIXTURE.clientName,
            appointmentDate: SENSITIVE_FIXTURE.appointmentDate,
          },
          clinicalEval: SENSITIVE_FIXTURE.clinicalEvaluation,
          credential: SENSITIVE_FIXTURE.credential,
          dbUrl: SENSITIVE_FIXTURE.dbUrl,
        },
      },
      async () => undefined,
    );

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('rag.execute');
    expect(allBodies).toContain('HYBRID');
    for (const val of Object.values(SENSITIVE_FIXTURE)) {
      expect(allBodies).not.toContain(val);
    }
  });

  it('drops telemetry when sanitizer encounters circular reference or exception in inputs', () => {
    const sanitizer = new LangSmithPayloadSanitizer({ inputsEnabled: true });
    const circular: Record<string, unknown> = { operation: 'rag.execute' };
    circular['self'] = circular;

    // Nested circular object is ignored safely or fails closed without throwing
    const res = sanitizer.sanitizeInputs(circular);
    if (res.ok) {
      expect(res.value).toEqual({ operation: 'rag.execute' });
    }
  });
});
