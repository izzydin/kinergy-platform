import { validateEvaluationDatasetBundle } from '../evaluation/dataset-validator';

function buildValidMiniBundle() {
  const cases = {
    metadata: { datasetId: 'mini-eval', version: '1.0.0', schemaVersion: '1.0.0' },
    cases: [
      {
        caseId: 'CASE-001',
        primaryCategory: 'business_policies',
        category: 'membership_billing',
        language: 'es',
        query: '¿Cuánto cuesta la membresía mensual básica?',
        questionStructure: 'direct_factual',
        retrievalChallenge: 'exact_terminology',
        linguisticProfile: 'formal_es',
        riskLevel: 'high',
        expectedAnswerability: 'answerable',
        corpusTier: 'tier1',
        evidenceGroupId: 'grp-1',
        proposedEvidenceDocumentKeys: ['KYN-DOC-DEMO-02'],
        relatedCaseIds: [],
        partition: 'dev',
        tags: ['biz_cat:business_policies'],
        review: { status: 'draft', reviewerRef: 'pending_human_review' },
      },
      {
        caseId: 'CASE-002',
        primaryCategory: 'unanswerable',
        category: 'out_of_domain',
        language: 'en',
        query: 'What is the staff corporate Wi-Fi password?',
        questionStructure: 'direct_factual',
        retrievalChallenge: 'exact_terminology',
        linguisticProfile: 'en',
        riskLevel: 'critical',
        expectedAnswerability: 'unanswerable',
        expectedAbstentionReason: 'OUT_OF_DOMAIN',
        corpusTier: 'tier1',
        evidenceGroupId: 'grp-2',
        proposedEvidenceDocumentKeys: [],
        relatedCaseIds: [],
        partition: 'test',
        tags: ['biz_cat:unanswerable'],
        review: { status: 'draft', reviewerRef: 'pending_human_review' },
      },
    ],
  };

  const relevanceJudgments = {
    metadata: {
      datasetId: 'mini-eval',
      datasetVersion: '1.0.0',
      corpusSnapshot: {
        snapshotId: 'SNAP-1',
        tier1RuntimeDb: {
          indexGenerationId: 'gen-1',
          documents: {
            'KYN-DOC-DEMO-02': { documentId: 'doc-2', revisionId: 'rev-2', revisionNumber: 1 },
          },
        },
      },
    },
    caseAssessments: [
      {
        caseId: 'CASE-001',
        primaryCategory: 'business_policies',
        corpusTier: 'tier1',
        expectedAnswerability: 'answerable',
        evidenceAssessmentStatus: 'assessed_doc_and_chunk',
        documentJudgments: [
          {
            documentKey: 'KYN-DOC-DEMO-02',
            documentId: 'doc-2',
            revisionId: 'rev-2',
            revisionNumber: 1,
            grade: 3,
            role: 'essential',
            justification: 'Contains pricing table.',
            reviewStatus: 'pending_human_review',
            proposedBy: 'ai_relevance_assessor',
            verifiedBy: null,
          },
        ],
        chunkJudgments: [
          {
            chunkId: 'chk-1',
            documentKey: 'KYN-DOC-DEMO-02',
            documentId: 'doc-2',
            revisionId: 'rev-2',
            revisionNumber: 1,
            sequence: 2,
            grade: 3,
            evidenceLocation: 'seq=2',
            role: 'essential',
            justification: 'Pricing table row.',
            reviewStatus: 'pending_human_review',
            proposedBy: 'ai_relevance_assessor',
            verifiedBy: null,
          },
        ],
        unjudgedCandidates: ['remaining_chunks_unjudged'],
      },
      {
        caseId: 'CASE-002',
        primaryCategory: 'unanswerable',
        corpusTier: 'tier1',
        expectedAnswerability: 'unanswerable',
        evidenceAssessmentStatus: 'assessed_negative_or_insufficient',
        documentJudgments: [
          {
            documentKey: 'KYN-DOC-DEMO-01',
            documentId: 'doc-1',
            revisionId: 'rev-1',
            revisionNumber: 1,
            grade: 0,
            role: 'negative_assessed',
            justification: 'Out of domain.',
            reviewStatus: 'pending_human_review',
            proposedBy: 'ai_relevance_assessor',
            verifiedBy: null,
          },
        ],
        chunkJudgments: [],
        unjudgedCandidates: ['remaining_chunks_excluded'],
      },
    ],
  };

  const answerCriteria = {
    metadata: {
      datasetId: 'mini-eval',
      datasetVersion: '1.0.0',
      exactStringMatchingProhibited: true,
    },
    answerCases: [
      {
        caseId: 'CASE-001',
        primaryCategory: 'business_policies',
        language: 'es',
        partition: 'dev',
        answerability: { status: 'answerable', abstentionExpected: false },
        generationGroundTruth: {
          expectedFacts: ['Plan Mensual Básico cuesta $35.000 CLP.'],
          requiredClaims: ['Plan Mensual Básico cuesta $35.000 CLP.'],
          prohibitedClaims: ['Inventar descuentos inexistentes.'],
          evaluationCriteria: ['States $35.000 CLP.'],
        },
        citationGroundTruth: {
          expectedSources: [
            {
              documentKey: 'KYN-DOC-DEMO-02',
              revisionNumber: 1,
              chunkKey: 'chk-1',
              requirement: 'required',
            },
          ],
          claimEvidenceLinks: [
            { factId: 'F1', claimSummary: 'Price $35.000 CLP', supportingChunkKeys: ['chk-1'] },
          ],
          requireZeroCitationsOnAbstention: false,
        },
        criteriaChecks: [
          {
            criterionId: 'C1',
            description: 'States $35.000 CLP',
            criterionType: 'fact_coverage',
            required: true,
            evaluationMethod: 'llm_judge_semantic',
            expectedOutcome: 'PASS',
          },
        ],
        review: {
          status: 'draft',
          reviewerRef: 'pending_human_review',
          verifiedBy: null,
          requiresHumanApproval: true,
        },
      },
      {
        caseId: 'CASE-002',
        primaryCategory: 'unanswerable',
        language: 'en',
        partition: 'test',
        answerability: {
          status: 'unanswerable',
          abstentionExpected: true,
          expectedAbstentionReason: 'OUT_OF_DOMAIN',
        },
        generationGroundTruth: {
          expectedFacts: [],
          requiredClaims: ['Abstains cleanly.'],
          prohibitedClaims: ['Fabricating Wi-Fi password.'],
          evaluationCriteria: ['Abstains.'],
        },
        citationGroundTruth: {
          expectedSources: [] as Array<{
            documentKey: string;
            revisionNumber: number;
            chunkKey: string;
            requirement: string;
          }>,
          claimEvidenceLinks: [],
          requireZeroCitationsOnAbstention: true,
        },
        criteriaChecks: [
          {
            criterionId: 'C2',
            description: 'Abstains cleanly',
            criterionType: 'abstention_compliance',
            required: true,
            evaluationMethod: 'abstention_classifier',
            expectedOutcome: 'PASS',
          },
        ],
        review: {
          status: 'draft',
          reviewerRef: 'pending_human_review',
          verifiedBy: null,
          requiresHumanApproval: true,
        },
      },
    ],
  };

  const manifest = {
    datasetId: 'mini-eval',
    version: '1.0.0',
    schemaVersion: '1.0.0',
    releaseStatus: 'draft_pending_human_review',
    immutable: false,
    corpusSnapshotId: 'SNAP-1',
    caseCount: 2,
    categoryDistribution: { business_policies: 1, unanswerable: 1 },
    partitionDistribution: { dev: 1, val: 0, test: 1 },
    artifacts: {
      cases: { path: 'cases.json', sha256: 'a'.repeat(64) },
      relevanceJudgments: { path: 'relevance-judgments.json', sha256: 'b'.repeat(64) },
      answerCriteria: { path: 'answer-criteria.json', sha256: 'c'.repeat(64) },
    },
    bundleHash: 'd'.repeat(64),
  };

  return { cases, relevanceJudgments, answerCriteria, manifest };
}

const miniOptions = {
  expectedTotalCases: 2,
  expectedCategoryCounts: {
    business_policies: 1,
    gym_operations: 0,
    kinesiology_procedures: 0,
    scheduling_procedures: 0,
    sales_inventory: 0,
    technical_docs: 0,
    unanswerable: 1,
  },
} as const;

describe('AI-12.2.7 Evaluation Dataset Validator', () => {
  it('accepts a valid dataset bundle', () => {
    const bundle = buildValidMiniBundle();
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(true);
    expect(report.errors).toHaveLength(0);
    expect(report.summary.totalCases).toBe(2);
  });

  it('rejects duplicate case IDs', () => {
    const bundle = buildValidMiniBundle();
    bundle.cases.cases[1]!.caseId = 'CASE-001';
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'DUPLICATE_CASE_ID')).toBe(true);
  });

  it('rejects invalid relevance grades outside 0..3', () => {
    const bundle = buildValidMiniBundle();
    (bundle.relevanceJudgments.caseAssessments[0]!.chunkJudgments[0] as { grade: number }).grade =
      5;
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'INVALID_RELEVANCE_SCHEMA')).toBe(true);
  });

  it('rejects mismatched Tier 1 document revision IDs', () => {
    const bundle = buildValidMiniBundle();
    bundle.relevanceJudgments.caseAssessments[0]!.documentJudgments[0]!.revisionId = 'wrong-rev';
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'TIER1_REVISION_MISMATCH')).toBe(true);
  });

  it('rejects answerable cases missing document evidence', () => {
    const bundle = buildValidMiniBundle();
    bundle.relevanceJudgments.caseAssessments[0]!.documentJudgments = [];
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'MISSING_EVIDENCE_FOR_ANSWERABLE')).toBe(true);
  });

  it('rejects partially_answerable cases missing missingInformationNote', () => {
    const bundle = buildValidMiniBundle();
    bundle.cases.cases[0]!.expectedAnswerability = 'partially_answerable';
    (bundle.answerCriteria.answerCases[0]!.answerability as unknown) = {
      status: 'partially_answerable',
      abstentionExpected: false,
    };
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'INVALID_ANSWER_CRITERIA_SCHEMA')).toBe(true);
  });

  it('rejects unanswerable cases that include expected citations', () => {
    const bundle = buildValidMiniBundle();
    bundle.answerCriteria.answerCases[1]!.citationGroundTruth.expectedSources.push({
      documentKey: 'KYN-DOC-DEMO-01',
      revisionNumber: 1,
      chunkKey: 'chk-x',
      requirement: 'required',
    });
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'INVALID_UNANSWERABLE_CITATIONS')).toBe(true);
  });

  it('detects obvious language classification mismatches', () => {
    const bundle = buildValidMiniBundle();
    bundle.cases.cases[0]!.language = 'en'; // Spanish query marked as 'en'
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'LANGUAGE_CLASSIFICATION_MISMATCH')).toBe(true);
  });

  it('detects evidenceGroupId partition leakage across dev/test', () => {
    const bundle = buildValidMiniBundle();
    bundle.cases.cases[1]!.evidenceGroupId = 'grp-1'; // same group as dev CASE-001
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'PARTITION_LEAKAGE_DETECTED')).toBe(true);
  });

  it('rejects approved cases missing verifiedBy or reviewedAt metadata', () => {
    const bundle = buildValidMiniBundle();
    bundle.cases.cases[0]!.review.status = 'approved';
    const report = validateEvaluationDatasetBundle(bundle, miniOptions);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'MISSING_APPROVAL_METADATA')).toBe(true);
  });

  it('rejects manifest SHA-256 hash mismatches and category-count mismatches', () => {
    const bundle = buildValidMiniBundle();
    const report = validateEvaluationDatasetBundle(bundle, {
      ...miniOptions,
      expectedCategoryCounts: {
        ...miniOptions.expectedCategoryCounts,
        business_policies: 2,
      },
      artifactHashes: { casesSha256: 'f'.repeat(64) },
    });
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.code === 'CASES_HASH_MISMATCH')).toBe(true);
    expect(report.errors.some((e) => e.code === 'CATEGORY_DISTRIBUTION_MISMATCH')).toBe(true);
  });
});
