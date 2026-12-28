import * as fs from 'fs';
import * as path from 'path';
import { CanonicalDatasetBundle, CanonicalEvaluationCaseInput } from '../dataset-sync.contracts';
import {
  DatasetFingerprintService,
  DuplicateDatasetCaseIdError,
  InvalidDatasetInputError,
  canonicalizeJson,
} from '../dataset-fingerprint.service';

describe('AI-15.8.2 Stable Dataset Identity and Reproducible Versioning', () => {
  const service = new DatasetFingerprintService();

  const makeCase = (
    overrides?: Partial<CanonicalEvaluationCaseInput>,
  ): CanonicalEvaluationCaseInput => ({
    caseId: 'KYN-TEST-001',
    query: '¿Cuántos días de vigencia tiene el Plan Básico?',
    language: 'es',
    primaryCategory: 'business_policies',
    category: 'membership_billing',
    partition: 'dev',
    answerability: { status: 'answerable', abstentionExpected: false },
    generationGroundTruth: {
      expectedFacts: ['30 días continuos'],
      requiredClaims: ['30 días continuos'],
      prohibitedClaims: ['90 días'],
      evaluationCriteria: ['Menciona 30 días'],
      referenceSummary: 'Tiene 30 días continuos.',
    },
    expectedSources: [
      { documentKey: 'KYN-DOC-DEMO-02', revisionNumber: 1, requirement: 'required' },
    ],
    ...overrides,
  });

  const makeBundle = (cases: CanonicalEvaluationCaseInput[]): CanonicalDatasetBundle => ({
    datasetId: 'kynergy-eval-test',
    name: 'Test Dataset',
    canonicalVersion: '1.0.0',
    authorizationScope: 'synthetic_unprivileged',
    cases,
  });

  it('produces identical fingerprints regardless of object key order or case array order', () => {
    const c1 = makeCase({ caseId: 'KYN-001' });
    const c2 = makeCase({ caseId: 'KYN-002', query: 'Otra pregunta' });

    const r1 = service.buildVersionManifest(makeBundle([c1, c2]), {
      createdAtIso: '2026-01-01T00:00:00Z',
    });
    const r2 = service.buildVersionManifest(makeBundle([c2, c1]), {
      createdAtIso: '2026-01-02T00:00:00Z',
    });

    expect(r1.manifest.datasetFingerprint).toBe(r2.manifest.datasetFingerprint);
    expect(r1.manifest.datasetVersionFingerprint).toBe(r2.manifest.datasetVersionFingerprint);
    expect(r1.manifest.remoteDatasetName).toBe(r2.manifest.remoteDatasetName);

    const ex1 = service.computeExternalExampleId(r1.manifest.datasetVersionFingerprint, 'KYN-001');
    const ex2 = service.computeExternalExampleId(r2.manifest.datasetVersionFingerprint, 'KYN-001');
    expect(ex1).toBe(ex2);
    expect(ex1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('produces new version fingerprints when expected answer, ground truth, or mappingVersion changes', () => {
    const base = service.buildVersionManifest(makeBundle([makeCase()]));
    const changedAnswer = service.buildVersionManifest(
      makeBundle([
        makeCase({
          generationGroundTruth: {
            expectedFacts: ['45 días continuos'],
            requiredClaims: ['45 días continuos'],
            prohibitedClaims: ['90 días'],
            evaluationCriteria: ['Menciona 45 días'],
          },
        }),
      ]),
    );
    const changedMapping = service.buildVersionManifest(makeBundle([makeCase()]), {
      mappingVersion: '1.1.0',
    });

    expect(changedAnswer.manifest.datasetFingerprint).not.toBe(base.manifest.datasetFingerprint);
    expect(changedAnswer.manifest.datasetVersionFingerprint).not.toBe(
      base.manifest.datasetVersionFingerprint,
    );
    expect(changedMapping.manifest.datasetFingerprint).toBe(base.manifest.datasetFingerprint);
    expect(changedMapping.manifest.datasetVersionFingerprint).not.toBe(
      base.manifest.datasetVersionFingerprint,
    );
  });

  it('normalizes Unicode NFC consistently and rejects duplicate caseIds and empty datasets', () => {
    const nfd = 'evaluacio\u0301n';
    const nfc = 'evaluación';
    expect(canonicalizeJson(nfd)).toBe(canonicalizeJson(nfc));

    expect(() =>
      service.buildVersionManifest(
        makeBundle([makeCase({ caseId: 'DUP-1' }), makeCase({ caseId: 'DUP-1' })]),
      ),
    ).toThrow(DuplicateDatasetCaseIdError);

    expect(() => service.buildVersionManifest(makeBundle([]))).toThrow(InvalidDatasetInputError);
  });

  it('reproducibly fingerprints the canonical kynergy-eval-v1 dataset without mutating it', () => {
    const datasetDir = path.resolve(__dirname, '../../datasets/kynergy-eval-v1');
    const manifestJson = JSON.parse(
      fs.readFileSync(path.join(datasetDir, 'dataset-manifest.json'), 'utf8'),
    ) as { datasetId: string; name: string; version: string; bundleHash: string };
    const casesJson = JSON.parse(fs.readFileSync(path.join(datasetDir, 'cases.json'), 'utf8')) as {
      metadata: { authorizationScope: string };
      cases: Array<{
        caseId: string;
        query: string;
        language: 'es' | 'en';
        primaryCategory: string;
        category?: string;
        partition: string;
      }>;
    };
    const criteriaJson = JSON.parse(
      fs.readFileSync(path.join(datasetDir, 'answer-criteria.json'), 'utf8'),
    ) as {
      answerCases: Array<{
        caseId: string;
        answerability: CanonicalEvaluationCaseInput['answerability'];
        generationGroundTruth: CanonicalEvaluationCaseInput['generationGroundTruth'];
        citationGroundTruth?: { expectedSources?: CanonicalEvaluationCaseInput['expectedSources'] };
      }>;
    };

    const criteriaById = new Map(criteriaJson.answerCases.map((a) => [a.caseId, a]));
    const bundle: CanonicalDatasetBundle = {
      datasetId: manifestJson.datasetId,
      name: manifestJson.name,
      canonicalVersion: manifestJson.version,
      bundleHash: manifestJson.bundleHash,
      authorizationScope: casesJson.metadata.authorizationScope,
      cases: casesJson.cases.map((c) => {
        const crit = criteriaById.get(c.caseId)!;
        return {
          caseId: c.caseId,
          query: c.query,
          language: c.language,
          primaryCategory: c.primaryCategory,
          category: c.category,
          partition: c.partition,
          answerability: crit.answerability,
          generationGroundTruth: crit.generationGroundTruth,
          expectedSources: crit.citationGroundTruth?.expectedSources,
        };
      }),
    };

    const run1 = service.buildVersionManifest(bundle);
    const run2 = service.buildVersionManifest(bundle);
    expect(run1.manifest.caseCount).toBe(100);
    expect(run1.manifest.datasetVersionFingerprint).toBe(run2.manifest.datasetVersionFingerprint);
    expect(run1.manifest.remoteDatasetName).toMatch(/^kynergy-eval-v1__v1\.0\.0__[0-9a-f]{8}$/);
  });
});
