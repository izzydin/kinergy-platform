import { LangSmithPayloadSanitizer } from '../langsmith-payload-sanitizer';
import { LangSmithRunTracerAdapter } from '../langsmith-run-tracer.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../../agent/adapters/prisma-langgraph-checkpointer.adapter';
import type { PrismaService } from '../../../platform/persistence/prisma/prisma.service';

const TENANT_ALPHA = {
  tenantId: 'tenant-alpha-secret-111',
  tenantName: 'Clínica Alpha Kinergy',
  documentId: 'doc-alpha-secret-1',
  chunkId: 'chunk-alpha-secret-1',
  documentTitle: 'Historia Clínica Confidencial - Alpha',
  originalFileName: 'paciente_alpha_soap.pdf',
  storagePath: 's3://kinergy-alpha/private/paciente_alpha_soap.pdf',
  url: 'https://storage.internal/alpha/paciente_alpha_soap.pdf',
  uploadedBy: 'dr.alpha@clinic.local',
} as const;

const TENANT_BETA = {
  tenantId: 'tenant-beta-secret-222',
  tenantName: 'Clínica Beta Kinergy',
  documentId: 'doc-beta-secret-2',
  chunkId: 'chunk-beta-secret-2',
  documentTitle: 'Evaluación Cervical Confidencial - Beta',
  originalFileName: 'paciente_beta_eval.pdf',
  storagePath: 's3://kinergy-beta/private/paciente_beta_eval.pdf',
  url: 'https://storage.internal/beta/paciente_beta_eval.pdf',
  uploadedBy: 'dr.beta@clinic.local',
} as const;

describe('AI-15.6.5 Tenant Isolation and Permitted Document Metadata Security', () => {
  it('isolates concurrent multi-tenant traces and excludes all tenant/document-identifying metadata', async () => {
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
        langsmithProject: 'kinergy-tenant-isolation-test',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: true,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const runTenantFlow = async (tenant: typeof TENANT_ALPHA | typeof TENANT_BETA) => {
      return tracer.runInSpan(
        {
          name: 'rag.execute',
          runType: 'chain',
          metadata: {
            subsystem: 'rag',
            operation: 'rag.execute',
            search_mode: 'HYBRID',
            retrieval_strategy: 'HYBRID_RRF',
            tenantId: tenant.tenantId,
            tenantName: tenant.tenantName,
            documentId: tenant.documentId,
            documentTitle: tenant.documentTitle,
            originalFileName: tenant.originalFileName,
            storagePath: tenant.storagePath,
          } as unknown as Record<string, string>,
        },
        async (rootRun) => {
          const parentCtx = tracer.getActiveContext();
          await new Promise((r) => setTimeout(r, 10));
          await tracer.runInSpan(
            {
              name: 'rag.context.build',
              runType: 'chain',
              metadata: {
                subsystem: 'rag',
                operation: 'rag.context.build',
              },
            },
            async (childRun) => {
              const childCtx = tracer.getActiveContext();
              expect(childCtx?.traceId).toBe(rootRun.traceId);
              expect(childCtx?.parentRunId).toBe(parentCtx?.runId);
              childRun.setOutputs({
                operation: 'rag.context.build',
                outcome: 'SUCCESS',
                document_count: 2,
                selected_chunks: 4,
                omitted_chunks: 1,
                chunkId: tenant.chunkId,
                url: tenant.url,
                uploadedBy: tenant.uploadedBy,
              });
            },
          );
          return rootRun.traceId;
        },
      );
    };

    const [traceAlpha, traceBeta] = await Promise.all([
      runTenantFlow(TENANT_ALPHA),
      runTenantFlow(TENANT_BETA),
    ]);

    expect(traceAlpha).not.toBe(traceBeta);

    await tracer.flush(1000);
    await tracer.shutdown();

    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).toContain('rag.execute');
    expect(allBodies).toContain('rag.context.build');
    expect(allBodies).toContain('HYBRID');

    for (const val of [...Object.values(TENANT_ALPHA), ...Object.values(TENANT_BETA)]) {
      expect(allBodies).not.toContain(val);
    }
    expect(allBodies).not.toContain('tenant_id_hash');
  });

  it('never exports tenant_id_hash when AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false', () => {
    const sanitizer = new LangSmithPayloadSanitizer({
      allowHashedIds: false,
      hmacSecret: 'a-very-long-32-char-hmac-secret-value-1234',
    });

    const res = sanitizer.sanitizeMetadata(
      { subsystem: 'scheduling', operation: 'scheduling.execute' },
      { tenantId: TENANT_ALPHA.tenantId, threadId: 'thread-alpha' },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value['tenant_id_hash']).toBeUndefined();
      expect(res.value['thread_id']).toBeUndefined();
    }
  });

  it('preserves PrismaLangGraphCheckpointerAdapter multi-tenant isolation regardless of tracing', async () => {
    const mockPrisma = {
      getClient: () => ({}),
      runInTransaction: jest.fn(),
    } as unknown as PrismaService;

    const adapter = new PrismaLangGraphCheckpointerAdapter(mockPrisma);

    await expect(adapter.deleteThread('thread-alpha')).rejects.toThrow(
      'Unscoped deleteThread is forbidden for multi-tenant safety',
    );
    await expect(adapter.getTuple({ configurable: { thread_id: 'thread-alpha' } })).rejects.toThrow(
      'requires a non-empty tenantId',
    );
  });
});
