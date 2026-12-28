import { loadCanonicalKynergyEvalV1Bundle } from '../../cli/sync-dataset-to-langsmith';
import { CanonicalDatasetBundle, CanonicalEvaluationCaseInput } from '../dataset-sync.contracts';
import { LangSmithDatasetSyncAdapter } from '../langsmith-dataset-sync.adapter';

interface MockDatasetRecord {
  id: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

interface MockExampleRecord {
  id: string;
  dataset_id: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

function createStatefulLangSmithServer(options?: {
  failAfterCalls?: number;
  forceStatus?: number;
  throwNetwork?: boolean;
}) {
  const datasets = new Map<string, MockDatasetRecord>();
  const examples: MockExampleRecord[] = [];
  const capturedBodies: string[] = [];
  let createExamplesCalls = 0;
  let datasetSeq = 1;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body = '';
    if (init?.body) {
      if (typeof init.body === 'string') {
        body = init.body;
      } else if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
        const parts: string[] = [];
        const formEntries = (
          init.body as unknown as { entries(): IterableIterator<[string, unknown]> }
        ).entries();
        for (const [k, v] of formEntries) {
          if (typeof v === 'string') {
            parts.push(`${k}=${v}`);
          } else if (v && typeof (v as Blob).text === 'function') {
            parts.push(`${k}=${await (v as Blob).text()}`);
          }
        }
        body = parts.join('\n');
      } else {
        body = await new Response(init.body).text();
      }
    }
    if (body) capturedBodies.push(body);

    if (options?.throwNetwork) {
      throw new Error('ECONNREFUSED');
    }
    if (options?.forceStatus) {
      return new Response(JSON.stringify({ detail: 'forced error' }), {
        status: options.forceStatus,
      });
    }

    const parsedUrl = new URL(url);

    if (parsedUrl.pathname.endsWith('/info') && method === 'GET') {
      return new Response(
        JSON.stringify({
          version: '0.1.0',
          instance_flags: { dataset_examples_multipart_enabled: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (parsedUrl.pathname.endsWith('/datasets') && method === 'GET') {
      const name = parsedUrl.searchParams.get('name');
      const matches = Array.from(datasets.values()).filter((d) => (!name ? true : d.name === name));
      return new Response(JSON.stringify(matches), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (parsedUrl.pathname.endsWith('/datasets') && method === 'POST') {
      const payload = JSON.parse(body) as {
        name: string;
        description?: string;
        metadata?: Record<string, unknown>;
      };
      const rec: MockDatasetRecord = {
        id: `ds-${datasetSeq++}`,
        name: payload.name,
        description: payload.description,
        metadata: payload.metadata,
      };
      datasets.set(rec.id, rec);
      return new Response(JSON.stringify(rec), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (parsedUrl.pathname.endsWith('/examples') && method === 'GET') {
      const dsId = parsedUrl.searchParams.get('dataset');
      const matches = examples.filter((e) => (!dsId ? true : e.dataset_id === dsId));
      return new Response(JSON.stringify(matches), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (parsedUrl.pathname.includes('/examples') && method === 'POST') {
      createExamplesCalls += 1;
      if (options?.failAfterCalls !== undefined && createExamplesCalls > options.failAfterCalls) {
        return new Response(JSON.stringify({ detail: 'temporary 503' }), { status: 503 });
      }
      // Extract example ids and JSON fields from FormData/multipart body
      const idMatches = Array.from(
        body.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/gi),
      ).map((m) => m[1]!);
      const uniqueIds = Array.from(new Set(idMatches));
      const dsMatch = parsedUrl.pathname.match(/\/datasets\/([^/]+)\//);
      const dsId = dsMatch?.[1] ?? 'ds-1';
      for (const id of uniqueIds) {
        if (!examples.some((e) => e.id === id)) {
          examples.push({ id, dataset_id: dsId, inputs: {}, outputs: {} });
        }
      }
      return new Response(JSON.stringify({ example_ids: uniqueIds, count: uniqueIds.length }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const singleExampleMatch = parsedUrl.pathname.match(/\/examples\/([^/]+)$/);
    if (singleExampleMatch && method === 'GET') {
      const exId = singleExampleMatch[1]!;
      const found = examples.find((e) => e.id === exId) ?? {
        id: exId,
        dataset_id: 'ds-1',
        inputs: {},
        outputs: {},
      };
      return new Response(JSON.stringify(found), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchImpl, datasets, examples, capturedBodies };
}

describe('AI-15.8.4 One-Way AI-12 to LangSmith Dataset Synchronization', () => {
  const makeCase = (id: string, fact = '30 días continuos'): CanonicalEvaluationCaseInput => ({
    caseId: id,
    query: `Pregunta sintética ${id}`,
    language: 'es',
    primaryCategory: 'business_policies',
    partition: 'dev',
    answerability: { status: 'answerable', abstentionExpected: false },
    generationGroundTruth: {
      expectedFacts: [fact],
      requiredClaims: [fact],
      prohibitedClaims: ['Falso'],
      evaluationCriteria: ['Criterio 1'],
    },
  });

  const makeBundle = (cases: CanonicalEvaluationCaseInput[]): CanonicalDatasetBundle => ({
    datasetId: 'kynergy-eval-sync-test',
    name: 'Sync Test',
    canonicalVersion: '1.0.0',
    authorizationScope: 'synthetic_unprivileged',
    cases,
  });

  it('creates immutable remote dataset, stays idempotent on repeat sync, and creates new version on change', async () => {
    const server = createStatefulLangSmithServer();
    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-sync-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: server.fetchImpl },
    );

    const bundleV1 = makeBundle([makeCase('C-1'), makeCase('C-2'), makeCase('C-3')]);
    const first = await adapter.syncDataset(bundleV1);
    expect(first.status).toBe('SYNCED_CREATED');
    expect(first.createdExamples).toBe(3);
    expect(server.datasets.size).toBe(1);
    expect(server.examples).toHaveLength(3);

    // Repeat sync -> unchanged, zero duplicates
    const second = await adapter.syncDataset(bundleV1);
    expect(second.status).toBe('SYNCED_UNCHANGED');
    expect(second.createdExamples).toBe(0);
    expect(second.skippedExamples).toBe(3);
    expect(server.datasets.size).toBe(1);
    expect(server.examples).toHaveLength(3);

    // Changed expected answer -> new immutable remote dataset version
    const bundleV2 = makeBundle([
      makeCase('C-1', '45 días continuos'),
      makeCase('C-2'),
      makeCase('C-3'),
    ]);
    const third = await adapter.syncDataset(bundleV2);
    expect(third.status).toBe('SYNCED_CREATED');
    expect(third.manifest.remoteDatasetName).not.toBe(first.manifest.remoteDatasetName);
    expect(server.datasets.size).toBe(2);
    expect(server.examples).toHaveLength(6);
  });

  it('recovers cleanly from partial batch failure without duplicating already-synced examples', async () => {
    // 10 cases => 2 batches (5 + 5); fail after first 5 createExample calls
    const server = createStatefulLangSmithServer({ failAfterCalls: 5 });
    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-sync-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: server.fetchImpl },
    );

    const cases = Array.from({ length: 10 }, (_, i) =>
      makeCase(`CASE-${String(i + 1).padStart(2, '0')}`),
    );
    const bundle = makeBundle(cases);

    const partial = await adapter.syncDataset(bundle);
    expect(partial.status).toBe('PARTIAL');
    expect(partial.createdExamples).toBe(5);
    expect(partial.failedCaseIds).toHaveLength(5);
    expect(server.examples).toHaveLength(5);

    // Clear failure and resume sync -> only the 5 remaining examples are uploaded
    const resumedAdapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-sync-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      {
        fetchImplementation: async (input, init) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = (init?.method ?? 'GET').toUpperCase();
          if (new URL(url).pathname.includes('/examples') && method === 'POST') {
            const parts: string[] = [];
            if (init?.body instanceof FormData) {
              const formEntries = (
                init.body as unknown as { entries(): IterableIterator<[string, unknown]> }
              ).entries();
              for (const [k, v] of formEntries) {
                if (typeof v === 'string') parts.push(`${k}=${v}`);
                else if (v && typeof (v as Blob).text === 'function')
                  parts.push(`${k}=${await (v as Blob).text()}`);
              }
            }
            const rawBody = parts.join('\n');
            const idMatches = Array.from(
              rawBody.matchAll(
                /([0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/gi,
              ),
            ).map((m) => m[1]!);
            const uniqueIds = Array.from(new Set(idMatches));
            for (const id of uniqueIds) {
              if (!server.examples.some((e) => e.id === id)) {
                server.examples.push({ id, dataset_id: 'ds-1', inputs: {}, outputs: {} });
              }
            }
            return new Response(
              JSON.stringify({ example_ids: uniqueIds, count: uniqueIds.length }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return server.fetchImpl(input, init);
        },
      },
    );
    const resumed = await resumedAdapter.syncDataset(bundle);
    expect(resumed.status).toBe('SYNCED_CREATED');
    expect(resumed.createdExamples).toBe(5);
    expect(resumed.skippedExamples).toBe(5);
    expect(server.examples).toHaveLength(10);
  }, 25000);

  it.each([
    { label: 'Network unavailable', opts: { throwNetwork: true } },
    { label: 'HTTP 401 invalid credentials', opts: { forceStatus: 401 } },
    { label: 'HTTP 403 forbidden', opts: { forceStatus: 403 } },
  ])(
    'fails safely on %s without mutating canonical data',
    async ({ opts }) => {
      const server = createStatefulLangSmithServer(opts);
      const adapter = new LangSmithDatasetSyncAdapter(
        {
          langsmithDatasetSyncEnabled: true,
          langsmithApiKey: 'ls-sync-secret-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithTimeoutMs: 100,
          langsmithMaxRetries: 0,
        },
        { fetchImplementation: server.fetchImpl },
      );

      const res = await adapter.syncDataset(makeBundle([makeCase('C-1')]));
      expect(res.status).toBe('FAILED');
      expect(res.errorCode).toBe('LANGSMITH_DATASET_SYNC_FAILED');
    },
    45000,
  );

  it('syncs the full canonical kynergy-eval-v1 dataset cleanly with zero tenantId/reviewerRef leakage', async () => {
    const server = createStatefulLangSmithServer();
    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-sync-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: server.fetchImpl },
    );

    const bundle = loadCanonicalKynergyEvalV1Bundle();
    const report = await adapter.syncDataset(bundle);

    expect(report.status).toBe('SYNCED_CREATED');
    expect(report.manifest.caseCount).toBe(100);
    expect(report.createdExamples + report.excludedCaseIds.length).toBe(100);
    expect(report.createdExamples).toBeGreaterThanOrEqual(99);
    expect(server.examples).toHaveLength(report.createdExamples);

    const allPayloads = server.capturedBodies.join('\n');
    expect(allPayloads).not.toContain('tenant-kinergy-main');
    expect(allPayloads).not.toContain('a74eb9bd-bf86-4061-b2b0-caa8badd31bf');
    expect(allPayloads).not.toContain('ls-sync-secret-key');
  });
});
