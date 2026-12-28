import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { loadCanonicalKynergyEvalV1Bundle } from '../../cli/sync-dataset-to-langsmith';
import { CanonicalDatasetBundle, CanonicalEvaluationCaseInput } from '../dataset-sync.contracts';
import { LangSmithDatasetSyncAdapter } from '../langsmith-dataset-sync.adapter';

const ADV_DS_MARKERS = {
  soapNote: 'S: Dolor lumbar O: Edema A: CIE-10 M54.5 DS_ADV_SOAP',
  patientHistory: 'Paciente con historia clínica DS_ADV_HIST',
  email: 'ds.adv.patient@kinergy-test.local',
  phone: '+591-77799888',
  bearer: 'Bearer ds_adv_secret_jwt_token',
  dbDsn: 'postgresql://dsadv:secret@db.internal:5432/kinergy',
  apiKey: 'sk-dsadv-secret-api-key-9999',
  tenantId: 'DS_ADV_TENANT_SECRET_999',
} as const;

describe('AI-15.8.5 Dataset Synchronization Integrity, Idempotency, and Privacy Validation', () => {
  const hashFile = (filePath: string) =>
    createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

  it('preserves one-way ownership and leaves canonical kynergy-eval-v1 and AI-12 results byte-identical', async () => {
    const evalDir = path.resolve(__dirname, '../..');
    const filesToVerify = [
      path.join(evalDir, 'datasets/kynergy-eval-v1/dataset-manifest.json'),
      path.join(evalDir, 'datasets/kynergy-eval-v1/cases.json'),
      path.join(evalDir, 'datasets/kynergy-eval-v1/answer-criteria.json'),
      path.join(evalDir, 'datasets/kynergy-eval-v1/relevance-judgments.json'),
      path.join(evalDir, 'results/ai-12.5.6-qwen3-generation-benchmark.json'),
    ];
    const beforeHashes = filesToVerify.map(hashFile);

    const capturedBodies: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/info')) {
        return new Response(
          JSON.stringify({ instance_flags: { dataset_examples_multipart_enabled: true } }),
          { status: 200 },
        );
      }
      if (url.includes('/datasets') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/datasets') && method === 'POST' && !url.includes('/examples')) {
        return new Response(JSON.stringify({ id: 'ds-imm-1', name: 'snap' }), { status: 200 });
      }
      if (url.includes('/examples') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/examples') && method === 'POST') {
        const parts: string[] = [];
        if (init?.body instanceof FormData) {
          for (const [k, v] of (
            init.body as unknown as { entries(): IterableIterator<[string, unknown]> }
          ).entries()) {
            if (typeof v === 'string') parts.push(`${k}=${v}`);
            else if (v && typeof (v as Blob).text === 'function')
              parts.push(`${k}=${await (v as Blob).text()}`);
          }
        }
        const raw = parts.join('\n');
        capturedBodies.push(raw);
        const ids = Array.from(
          raw.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/gi),
        ).map((m) => m[1]!);
        return new Response(JSON.stringify({ example_ids: Array.from(new Set(ids)) }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ id: 'ex-1', dataset_id: 'ds-imm-1', inputs: {}, outputs: {} }),
        { status: 200 },
      );
    };

    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-int-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const bundle = loadCanonicalKynergyEvalV1Bundle();
    const report = await adapter.syncDataset(bundle);
    expect(report.status).toBe('SYNCED_CREATED');
    expect(report.createdExamples).toBeGreaterThanOrEqual(99);

    const afterHashes = filesToVerify.map(hashFile);
    expect(afterHashes).toEqual(beforeHashes);
  });

  it('rejects adversarial clinical/SOAP/PII/credential markers and prevents outbound leakage', async () => {
    const capturedBodies: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (init?.body && typeof init.body === 'string') capturedBodies.push(init.body);
      if (url.endsWith('/info')) {
        return new Response(
          JSON.stringify({ instance_flags: { dataset_examples_multipart_enabled: true } }),
          { status: 200 },
        );
      }
      if (url.includes('/datasets') && method === 'GET')
        return new Response(JSON.stringify([]), { status: 200 });
      if (url.includes('/datasets') && method === 'POST')
        return new Response(JSON.stringify({ id: 'ds-adv' }), { status: 200 });
      if (url.includes('/examples') && method === 'GET')
        return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ example_ids: [] }), { status: 200 });
    };

    const makeBad = (id: string, query: string): CanonicalEvaluationCaseInput => ({
      caseId: id,
      query,
      language: 'es',
      primaryCategory: 'business_policies',
      partition: 'dev',
      answerability: { status: 'answerable', abstentionExpected: false },
      generationGroundTruth: {
        expectedFacts: ['Fact'],
        requiredClaims: ['Fact'],
        prohibitedClaims: [],
        evaluationCriteria: ['Crit'],
      },
      ...({ tenantId: ADV_DS_MARKERS.tenantId } as Record<string, unknown>),
    });

    const bundle: CanonicalDatasetBundle = {
      datasetId: 'kynergy-adv-ds',
      name: 'Adversarial Dataset',
      canonicalVersion: '1.0.0',
      authorizationScope: 'synthetic_unprivileged',
      cases: [
        makeBad('BAD-SOAP', ADV_DS_MARKERS.soapNote),
        makeBad('BAD-HIST', ADV_DS_MARKERS.patientHistory),
        makeBad('BAD-EMAIL', `Contact ${ADV_DS_MARKERS.email}`),
        makeBad('BAD-PHONE', `Call ${ADV_DS_MARKERS.phone}`),
        makeBad('BAD-BEARER', ADV_DS_MARKERS.bearer),
        makeBad('BAD-DSN', ADV_DS_MARKERS.dbDsn),
        makeBad('BAD-KEY', ADV_DS_MARKERS.apiKey),
      ],
    };

    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithDatasetSyncEnabled: true,
        langsmithApiKey: 'ls-adv-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const report = await adapter.syncDataset(bundle);
    expect(report.excludedCaseIds).toHaveLength(7);
    expect(report.createdExamples).toBe(0);

    const serializedAll = `${capturedBodies.join('\n')}\n${JSON.stringify(report)}`;
    for (const marker of Object.values(ADV_DS_MARKERS)) {
      expect(serializedAll).not.toContain(marker);
    }
  });
});
