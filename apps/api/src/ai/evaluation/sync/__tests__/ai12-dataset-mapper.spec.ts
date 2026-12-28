import { Ai12DatasetMapperService } from '../ai12-dataset-mapper.service';
import { DatasetFingerprintService } from '../dataset-fingerprint.service';
import { CanonicalDatasetBundle, CanonicalEvaluationCaseInput } from '../dataset-sync.contracts';
import { LangSmithDatasetSyncAdapter } from '../langsmith-dataset-sync.adapter';

describe('AI-15.8.3 Dataset Integration Adapter & Mapping Foundation', () => {
  const mapper = new Ai12DatasetMapperService();
  const fp = new DatasetFingerprintService();

  const validCase = (id = 'KYN-MAP-001'): CanonicalEvaluationCaseInput => ({
    caseId: id,
    query: '¿Cuál es el horario de kinesiología?',
    language: 'es',
    primaryCategory: 'scheduling_procedures',
    partition: 'dev',
    answerability: { status: 'answerable', abstentionExpected: false },
    generationGroundTruth: {
      expectedFacts: ['Lunes a viernes de 08:00 a 20:00'],
      requiredClaims: ['Lunes a viernes de 08:00 a 20:00'],
      prohibitedClaims: ['Atención 24 horas'],
      evaluationCriteria: ['Indica horario correcto'],
    },
    expectedSources: [
      { documentKey: 'KYN-DOC-DEMO-03', revisionNumber: 1, requirement: 'required' },
    ],
  });

  const makeBundle = (
    cases: CanonicalEvaluationCaseInput[],
    authorizationScope = 'synthetic_unprivileged',
  ): CanonicalDatasetBundle => ({
    datasetId: 'kynergy-eval-v1',
    name: 'Test Bundle',
    canonicalVersion: '1.0.0',
    authorizationScope,
    cases,
  });

  it('maps valid cases deterministically and strips unknown/prohibited source fields', () => {
    const dirtyCase = {
      ...validCase('KYN-MAP-001'),
      tenantId: 'tenant-secret',
      reviewerRef: 'reviewer-uuid-secret',
      unknownExtra: 'should-not-appear',
    } as unknown as CanonicalEvaluationCaseInput;

    const bundle = makeBundle([dirtyCase]);
    const { manifest } = fp.buildVersionManifest(bundle);
    const res = mapper.mapAndValidate(bundle, manifest.datasetVersionFingerprint);

    expect(res.excludedCases).toHaveLength(0);
    expect(res.eligibleExamples).toHaveLength(1);
    const serialized = JSON.stringify(res.eligibleExamples[0]);
    expect(serialized).toContain('KYN-MAP-001');
    expect(serialized).not.toContain('tenant-secret');
    expect(serialized).not.toContain('reviewer-uuid-secret');
    expect(serialized).not.toContain('should-not-appear');
  });

  it('rejects missing ground truth, prohibited secrets, oversized examples, and non-synthetic scopes', () => {
    const missingGt = {
      ...validCase('KYN-BAD-GT'),
      generationGroundTruth: {
        expectedFacts: [],
        requiredClaims: [],
        prohibitedClaims: [],
        evaluationCriteria: [],
      },
    };
    const secretCase = validCase('KYN-SECRET');
    const withSecret: CanonicalEvaluationCaseInput = {
      ...secretCase,
      query: 'Token sk-secretkey1234567890 leaked',
    };
    const oversizedCase: CanonicalEvaluationCaseInput = {
      ...validCase('KYN-BIG'),
      query: 'x'.repeat(40_000),
    };

    const bundle = makeBundle([missingGt, withSecret, oversizedCase, validCase('KYN-OK')]);
    const { manifest } = fp.buildVersionManifest(bundle);
    const res = mapper.mapAndValidate(bundle, manifest.datasetVersionFingerprint);

    expect(res.eligibleExamples.map((e) => e.caseId)).toEqual(['KYN-OK']);
    expect(res.excludedCases).toEqual([
      { caseId: 'KYN-BAD-GT', reason: 'EMPTY_GROUND_TRUTH_FOR_ANSWERABLE_CASE' },
      { caseId: 'KYN-SECRET', reason: 'PROHIBITED_SECRET_CONTENT' },
      { caseId: 'KYN-BIG', reason: 'EXAMPLE_SIZE_EXCEEDED' },
    ]);

    const nonSynth = mapper.mapAndValidate(
      makeBundle([validCase('KYN-PROD')], 'production_clinical'),
      manifest.datasetVersionFingerprint,
    );
    expect(nonSynth.eligibleExamples).toHaveLength(0);
    expect(nonSynth.excludedCases[0]?.reason).toBe('UNAPPROVED_AUTHORIZATION_SCOPE');
  });

  it('remains independently disabled by default even when langsmithEnabled=true, and supports dryRun', async () => {
    let fetchCalled = false;
    const fetchImpl: typeof fetch = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    const adapter = new LangSmithDatasetSyncAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-key',
        langsmithDatasetSyncEnabled: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const bundle = makeBundle([validCase('KYN-001')]);
    const skipped = await adapter.syncDataset(bundle);
    expect(skipped.status).toBe('SKIPPED_DISABLED');
    expect(fetchCalled).toBe(false);

    const dryRun = await adapter.syncDataset(bundle, { dryRun: true });
    expect(dryRun.status).toBe('DRY_RUN_PLANNED');
    expect(dryRun.manifest.eligibleCount).toBe(1);
    expect(fetchCalled).toBe(false);
  });
});
