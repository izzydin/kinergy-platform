import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { InMemoryLangGraphCheckpointerAdapter } from '../../agent/adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../../agent/adapters/langgraph-runtime.adapter';
import {
  MAX_METADATA_KEYS_PER_EVENT,
  MAX_SERIALIZED_EVENT_BYTES,
} from '../langsmith-metadata.schema';
import { LangSmithDeliveryQueue } from '../langsmith-delivery-queue';
import { LangSmithPayloadSanitizer } from '../langsmith-payload-sanitizer';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';

const ADVERSARIAL_CORPUS = {
  // Personal
  clientName: 'ADV_MARKER_CLIENT_VALERIA_MENDOZA',
  clientId: 'ADV_MARKER_CLIENT_ID_88412',
  phone: 'ADV_MARKER_PHONE_59177712345',
  email: 'adv_marker_valeria@kinergy-test.local',
  address: 'ADV_MARKER_ADDR_AV_BALLIVIAN_442',
  birthDate: 'ADV_MARKER_DOB_1992_04_18',
  // Scheduling
  appointmentId: 'ADV_MARKER_APPT_ID_99301',
  appointmentDate: 'ADV_MARKER_APPT_DATE_2026_09_14',
  appointmentTime: 'ADV_MARKER_APPT_TIME_16_45',
  professionalName: 'ADV_MARKER_PROF_DR_ALVARO',
  availabilitySlot: 'ADV_MARKER_SLOT_2026_09_14T16_45Z',
  appointmentNote: 'ADV_MARKER_NOTE_POST_SURGERY_FOLLOWUP',
  // Medical
  patientHistory: 'ADV_MARKER_MED_HISTORY_ACL_RECONSTRUCTION',
  soapNote: 'ADV_MARKER_SOAP_S_PAIN_8_10_O_EDEMA',
  diagnosis: 'ADV_MARKER_DIAG_CIE10_M23_5',
  symptom: 'ADV_MARKER_SYMPTOM_JOINT_INSTABILITY',
  injury: 'ADV_MARKER_INJURY_MENISCUS_TEAR',
  clinicalEval: 'ADV_MARKER_EVAL_LACHMAN_POSITIVE',
  treatmentPlan: 'ADV_MARKER_PLAN_PROPRIOCEPTION_6WKS',
  rehabNote: 'ADV_MARKER_REHAB_CLOSED_CHAIN_SQUATS',
  medication: 'ADV_MARKER_MEDICATION_IBUPROFEN_600MG',
  // Conversation
  userMessage: 'ADV_MARKER_MSG_NECESITO_REPROGRAMAR_MI_CITA',
  conversationHistory: 'ADV_MARKER_HISTORY_TURN1_TURN2',
  systemPrompt: 'ADV_MARKER_PROMPT_CLINICAL_RULES',
  modelResponse: 'ADV_MARKER_RESPONSE_SU_CITA_FUE_CONFIRMADA',
  extractedEntity: 'ADV_MARKER_ENTITY_RODILLA_DERECHA',
  confirmationMsg: 'ADV_MARKER_CONFIRM_SI_CONFIRMO',
  // Tenant
  tenantId: 'ADV_MARKER_TENANT_ID_CLINIC_NORTE',
  tenantName: 'ADV_MARKER_TENANT_NAME_KINERGY_NORTE',
  docId: 'ADV_MARKER_DOC_ID_7712',
  storagePath: 'ADV_MARKER_PATH_S3_PRIVATE_DOC_PDF',
  tenantMeta: 'ADV_MARKER_TENANT_CUSTOM_META',
  // Security
  apiKey: 'sk-advmarker-secret-key-1234567890',
  bearerToken: 'Bearer advmarker.jwt.token.value',
  password: 'ADV_MARKER_PASSWORD_P@ssw0rd!',
  cookie: 'ADV_MARKER_COOKIE_SESSION_XYZ',
  dbDsn: 'postgresql://advuser:advpass@db.internal:5432/kinergy_adv',
  webhookSecret: 'ADV_MARKER_WEBHOOK_SECRET_WHSEC',
  privateKey:
    '-----BEGIN RSA PRIVATE KEY-----\nADV_MARKER_PRIVATE_KEY\n-----END RSA PRIVATE KEY-----',
} as const;

describe('AI-15.6.7 Adversarial Privacy Testing and Security Validation', () => {
  const makeControlledTransport = () => {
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

  const assertZeroCorpusLeakage = (serializedPayload: string) => {
    for (const marker of Object.values(ADVERSARIAL_CORPUS)) {
      expect(serializedPayload).not.toContain(marker);
    }
  };

  it('ADV-01 & ADV-04: blocks direct sensitive & medical injection across metadata, tags, inputs, outputs, and errors', async () => {
    const { fetchImpl, requests } = makeControlledTransport();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-adv-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-adv-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    await expect(
      tracer.runInSpan(
        {
          name: 'scheduling.execute',
          runType: 'chain',
          metadata: {
            subsystem: 'scheduling',
            operation: 'scheduling.execute',
            // Attempt injection via approved keys
            model: ADVERSARIAL_CORPUS.clientName,
            error_category: ADVERSARIAL_CORPUS.soapNote,
            tool_name: ADVERSARIAL_CORPUS.diagnosis,
            // Attempt injection via prohibited / dynamic keys
            clientName: ADVERSARIAL_CORPUS.clientName,
            clientId: ADVERSARIAL_CORPUS.clientId,
            appointmentId: ADVERSARIAL_CORPUS.appointmentId,
            tenantId: ADVERSARIAL_CORPUS.tenantId,
            medicalHistory: ADVERSARIAL_CORPUS.patientHistory,
            dynamicKey: ADVERSARIAL_CORPUS.userMessage,
          } as unknown as Record<string, string>,
          tags: [
            'subsystem:scheduling',
            ADVERSARIAL_CORPUS.phone,
            ADVERSARIAL_CORPUS.email,
            `tag:${ADVERSARIAL_CORPUS.soapNote}`,
          ],
          inputs: {
            ...ADVERSARIAL_CORPUS,
            messages: [{ role: 'user', content: ADVERSARIAL_CORPUS.userMessage }],
          },
        },
        async (run) => {
          run.setMetadata({
            outcome: 'FAILED',
            docId: ADVERSARIAL_CORPUS.docId,
            storagePath: ADVERSARIAL_CORPUS.storagePath,
          } as unknown as Record<string, string>);
          run.setOutputs({ ...ADVERSARIAL_CORPUS });
          const err = new Error(
            `${ADVERSARIAL_CORPUS.dbDsn} ${ADVERSARIAL_CORPUS.apiKey} ${ADVERSARIAL_CORPUS.soapNote}`,
          );
          err.stack = `Error at ${ADVERSARIAL_CORPUS.storagePath} (${ADVERSARIAL_CORPUS.clientName})`;
          throw err;
        },
      ),
    ).rejects.toThrow();

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('scheduling.execute');
    assertZeroCorpusLeakage(allBodies);
    expect(allBodies).not.toContain('ls-adv-test-key');
  });

  it('ADV-02 & ADV-06: rejects hostile structural payloads (circular, throwing getter, Map/Set, BigInt) fail-closed while business continues', async () => {
    const sanitizer = new LangSmithPayloadSanitizer({ inputsEnabled: true, outputsEnabled: true });

    // Throwing getter trap
    const hostileTrap: Record<string, unknown> = { operation: 'rag.execute' };
    Object.defineProperty(hostileTrap, 'trap', {
      enumerable: true,
      get() {
        throw new Error(ADVERSARIAL_CORPUS.privateKey);
      },
    });
    expect(sanitizer.sanitizeInputs(hostileTrap).ok).toBe(false);
    expect(sanitizer.sanitizeOutputs(hostileTrap).ok).toBe(false);

    // BigInt serialization failure
    expect(sanitizer.sanitizeOutputs({ items: [BigInt(12345)] }).ok).toBe(false);

    // Map / Set / Date / custom class in metadata
    const customObj = { toString: () => ADVERSARIAL_CORPUS.bearerToken };
    const metaRes = sanitizer.sanitizeMetadata({
      subsystem: 'rag',
      tool_name: customObj as unknown as string,
      model: new Map([['k', ADVERSARIAL_CORPUS.apiKey]]) as unknown as string,
      provider: new Set([ADVERSARIAL_CORPUS.cookie]) as unknown as string,
      environment: new Date() as unknown as string,
    });
    expect(metaRes.ok).toBe(true);
    if (metaRes.ok) {
      expect(metaRes.value).toEqual({ subsystem: 'rag' });
    }
  });

  it('ADV-03: prevents native LangGraph callback export even when LANGCHAIN_TRACING_V2 & LANGSMITH_TRACING are true', async () => {
    const prevLc = process.env['LANGCHAIN_TRACING_V2'];
    const prevLs = process.env['LANGSMITH_TRACING'];
    process.env['LANGCHAIN_TRACING_V2'] = 'true';
    process.env['LANGSMITH_TRACING'] = 'true';

    try {
      const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
      const runtime = new LangGraphRuntimeAdapter(
        { ...DEFAULT_AI_CONFIG, enabled: true, langgraphEnabled: true },
        checkpointer,
      );
      const invokeMock = jest.fn(async () => ({
        phase: 'AWAITING_CONFIRMATION',
        secretState: ADVERSARIAL_CORPUS.soapNote,
      }));

      const res = await runtime.invoke(
        { invoke: invokeMock },
        { userMessage: ADVERSARIAL_CORPUS.userMessage },
        { threadId: 'adv-thread-1', tenantId: ADVERSARIAL_CORPUS.tenantId },
      );

      expect(res).toBeDefined();
      const configArg = (invokeMock.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(configArg['callbacks']).toEqual([]);
    } finally {
      if (prevLc === undefined) delete process.env['LANGCHAIN_TRACING_V2'];
      else process.env['LANGCHAIN_TRACING_V2'] = prevLc;
      if (prevLs === undefined) delete process.env['LANGSMITH_TRACING'];
      else process.env['LANGSMITH_TRACING'] = prevLs;
    }
  });

  it('ADV-05: enforces concurrent multi-tenant isolation under adversarial metadata overwrite attempts', async () => {
    const { fetchImpl, requests } = makeControlledTransport();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-adv-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-adv-tenant-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const [t1, t2] = await Promise.all([
      tracer.runInSpan(
        {
          name: 'rag.execute',
          runType: 'chain',
          metadata: {
            subsystem: 'rag',
            tenantId: ADVERSARIAL_CORPUS.tenantId,
          } as unknown as Record<string, string>,
        },
        async (run) => run.traceId,
      ),
      tracer.runInSpan(
        {
          name: 'scheduling.execute',
          runType: 'chain',
          metadata: {
            subsystem: 'scheduling',
            tenantName: ADVERSARIAL_CORPUS.tenantName,
          } as unknown as Record<string, string>,
        },
        async (run) => run.traceId,
      ),
    ]);

    expect(t1).not.toBe(t2);
    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    assertZeroCorpusLeakage(allBodies);
  });

  it('ADV-07 & ADV-08: enforces payload size, key count, queue bounds, and disabled/production safeguards', async () => {
    const sanitizer = new LangSmithPayloadSanitizer();

    // Exceeds MAX_METADATA_KEYS_PER_EVENT
    const manyKeys: Record<string, string> = {};
    for (let i = 0; i < MAX_METADATA_KEYS_PER_EVENT + 20; i += 1) {
      manyKeys[`unknown_${i}`] = 'val';
    }
    const manyRes = sanitizer.sanitizeMetadata(manyKeys);
    expect(manyRes.ok).toBe(true);
    if (manyRes.ok) {
      expect(Object.keys(manyRes.value).length).toBeLessThanOrEqual(MAX_METADATA_KEYS_PER_EVENT);
    }

    // Queue byte & count overflow
    const drops: string[] = [];
    const queue = new LangSmithDeliveryQueue(async () => undefined, {
      maxQueueSize: 2,
      maxQueueBytes: MAX_SERIALIZED_EVENT_BYTES,
      drainIntervalMs: 500,
      onDrop: (r) => drops.push(r),
    });
    const ev = {
      type: 'START' as const,
      runId: 'r1',
      traceId: 't1',
      name: 'rag.execute',
      runType: 'chain' as const,
      startTimeMs: Date.now(),
      metadata: { subsystem: 'rag' },
      tags: [],
    };
    expect(queue.enqueue(ev)).toBe(true);
    expect(queue.enqueue(ev)).toBe(true);
    expect(queue.enqueue(ev)).toBe(false);
    expect(drops).toContain('QUEUE_FULL');
    await queue.shutdown(200);

    // Disabled mode -> 0 network requests
    const { fetchImpl, requests } = makeControlledTransport();
    const disabledTracer = new LangSmithRunTracerAdapter(
      { ...DEFAULT_AI_CONFIG, langsmithEnabled: false },
      { fetchImplementation: fetchImpl },
    );
    await disabledTracer.runInSpan({ name: 'rag.execute', runType: 'chain' }, async () => 'ok');
    expect(requests).toHaveLength(0);
  });
});
