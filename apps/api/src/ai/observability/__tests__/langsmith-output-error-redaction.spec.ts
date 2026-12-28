import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

const SENSITIVE_OUTPUT_FIXTURE = {
  clientName: 'Roberto Morales',
  appointmentId: 'appt-secret-777',
  availabilitySlot: '2026-08-10T14:00:00Z',
  medicalHistory: 'Fractura de clavícula izquierda',
  soapNote: 'S: Dolor intenso O: Limitación ROM A: Post-op P: Movilización',
  diagnosis: 'CIE-10 S42.0',
  modelResponse: 'Según su historia clínica, el paciente Roberto Morales...',
  sqlError: "SELECT * FROM appointments WHERE client_name = 'Roberto Morales' -- secret_sql_leak",
  apiToken: 'sk-live-secret-token-99999',
  stackSecret: 'at createAppointment (/app/secret/handler.ts:42:10) Roberto Morales',
} as const;

describe('AI-15.6.4 Output, Tool, Error, and Medical-Data Redaction', () => {
  it('suppresses all outputs and sanitizes SQL/token/stack errors when OUTPUTS_ENABLED=false', async () => {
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
        langsmithProject: 'kinergy-output-redaction-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
      },
      { fetchImplementation: fetchImpl },
    );

    await expect(
      tracer.runInSpan(
        { name: 'scheduling.tool.create_appointment', runType: 'tool' },
        async (run) => {
          run.setOutputs({
            ...SENSITIVE_OUTPUT_FIXTURE,
            operation: 'scheduling.tool.create_appointment',
            outcome: 'FAILED',
          });
          const err = new Error(
            `${SENSITIVE_OUTPUT_FIXTURE.sqlError} ${SENSITIVE_OUTPUT_FIXTURE.apiToken}`,
          );
          err.stack = SENSITIVE_OUTPUT_FIXTURE.stackSecret;
          throw err;
        },
      ),
    ).rejects.toThrow();

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('scheduling.tool.create_appointment');
    expect(allBodies).toContain('INTERNAL');
    for (const val of Object.values(SENSITIVE_OUTPUT_FIXTURE)) {
      expect(allBodies).not.toContain(val);
    }
    expect(allBodies).not.toContain('secret_sql_leak');
    expect(allBodies).not.toContain('Roberto Morales');
  });

  it('drops non-allowlisted clinical/appointment output keys even when OUTPUTS_ENABLED=true', async () => {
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
        langsmithProject: 'kinergy-output-redaction-dev',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: true,
      },
      { fetchImplementation: fetchImpl },
    );

    await tracer.runInSpan({ name: 'rag.llm.generate', runType: 'llm' }, async (run) => {
      run.setOutputs({
        operation: 'rag.llm.generate',
        outcome: 'SUCCESS',
        completion_tokens: 42,
        clientName: SENSITIVE_OUTPUT_FIXTURE.clientName,
        appointmentId: SENSITIVE_OUTPUT_FIXTURE.appointmentId,
        soapNote: SENSITIVE_OUTPUT_FIXTURE.soapNote,
        medicalHistory: SENSITIVE_OUTPUT_FIXTURE.medicalHistory,
        modelResponse: SENSITIVE_OUTPUT_FIXTURE.modelResponse,
        toolResult: { slot: SENSITIVE_OUTPUT_FIXTURE.availabilitySlot },
      });
    });

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('rag.llm.generate');
    for (const val of Object.values(SENSITIVE_OUTPUT_FIXTURE)) {
      expect(allBodies).not.toContain(val);
    }
  });
});
