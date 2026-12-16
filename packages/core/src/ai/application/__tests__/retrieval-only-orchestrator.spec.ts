import {
  EvaluationRunReport,
  IEvaluationResultsRepository,
} from '../../domain/evaluation/evaluation-contracts';
import { RetrievalSearchMode } from '../../domain/enums/retrieval-search-mode.enum';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import { RetrievalProviderException } from '../../domain/exceptions/retrieval.exceptions';
import { RetrievalResult } from '../../domain/models/retrieval-result.model';
import { RetrievedChunk } from '../../domain/models/retrieved-chunk.model';
import { RetrievalCriteria } from '../../domain/value-objects/retrieval-criteria.vo';
import { RetrievalProvenance } from '../../domain/value-objects/retrieval-provenance.vo';
import { RetrievalQuery } from '../../domain/value-objects/retrieval-query.vo';
import {
  ISemanticSearchUseCase,
  RetrievalAuthContext,
} from '../../ports/inbound/semantic-search.use-case';
import { RetrievalEvaluationAdapter } from '../evaluation/retrieval-evaluation.adapter';
import {
  IRetrievalDatasetBundleLoader,
  LoadedDatasetBundle,
  RetrievalOnlyEvaluationOrchestrator,
} from '../evaluation/retrieval-only-orchestrator';

const AUTH: RetrievalAuthContext = {
  tenantId: 'tenant-eval',
  userId: 'eval-user-1',
  roles: ['STAFF'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

function makeChunk(chunkId: string, documentId: string): RetrievedChunk {
  return RetrievedChunk.create({
    id: chunkId,
    chunkId,
    documentId,
    documentVersionId: 'rev-1',
    indexGenerationId: 'gen-1',
    content: `Chunk ${chunkId}`,
    tokenCount: 10,
    similarity: 0.9,
    distance: 0.1,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Doc',
      documentVersionNumber: 1,
      originalFileName: 'doc.md',
      mimeType: 'text/markdown',
      chunkSequence: 0,
      language: 'es',
    }),
  });
}

function makeMiniBundle(approved = true): LoadedDatasetBundle {
  const status = approved ? 'approved' : 'draft';
  return {
    cases: {
      metadata: { datasetId: 'mini-ds', version: '1.0.0', schemaVersion: '1.0.0' },
      cases: [
        {
          caseId: 'C1',
          primaryCategory: 'business_policies',
          category: 'membership_billing',
          language: 'es',
          query: '¿Cuánto cuesta el Plan Mensual Básico?',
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
          review: { status, reviewerRef: approved ? 'rev_1' : 'pending_human_review' },
        },
        {
          caseId: 'C2',
          primaryCategory: 'gym_operations',
          category: 'gym_operations',
          language: 'en',
          query: 'What are the weekday gym operating hours?',
          questionStructure: 'direct_factual',
          retrievalChallenge: 'exact_terminology',
          linguisticProfile: 'en',
          riskLevel: 'medium',
          expectedAnswerability: 'answerable',
          corpusTier: 'tier1',
          evidenceGroupId: 'grp-2',
          proposedEvidenceDocumentKeys: ['KYN-DOC-DEMO-01'],
          relatedCaseIds: [],
          partition: 'dev',
          tags: ['biz_cat:gym_operations'],
          review: { status, reviewerRef: approved ? 'rev_1' : 'pending_human_review' },
        },
      ],
    } as unknown as LoadedDatasetBundle['cases'],
    relevanceJudgments: {
      metadata: {
        datasetId: 'mini-ds',
        datasetVersion: '1.0.0',
        corpusSnapshot: {
          snapshotId: 'SNAP-1',
          tier1RuntimeDb: {
            indexGenerationId: 'gen-1',
            embeddingModel: 'bge-m3:latest',
            documents: {
              'KYN-DOC-DEMO-01': { documentId: 'doc-1', revisionId: 'rev-1', revisionNumber: 1 },
              'KYN-DOC-DEMO-02': { documentId: 'doc-2', revisionId: 'rev-1', revisionNumber: 1 },
            },
          },
        },
      },
      caseAssessments: [
        {
          caseId: 'C1',
          primaryCategory: 'business_policies',
          corpusTier: 'tier1',
          expectedAnswerability: 'answerable',
          evidenceAssessmentStatus: 'assessed_doc_and_chunk',
          documentJudgments: [
            {
              documentKey: 'KYN-DOC-DEMO-02',
              documentId: 'doc-2',
              revisionId: 'rev-1',
              revisionNumber: 1,
              grade: 3,
              role: 'essential',
              justification: 'Pricing',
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
              revisionId: 'rev-1',
              revisionNumber: 1,
              sequence: 0,
              grade: 3,
              evidenceLocation: 'seq=0',
              role: 'essential',
              justification: 'Pricing',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          unjudgedCandidates: ['remaining'],
        },
        {
          caseId: 'C2',
          primaryCategory: 'gym_operations',
          corpusTier: 'tier1',
          expectedAnswerability: 'answerable',
          evidenceAssessmentStatus: 'assessed_doc_and_chunk',
          documentJudgments: [
            {
              documentKey: 'KYN-DOC-DEMO-01',
              documentId: 'doc-1',
              revisionId: 'rev-1',
              revisionNumber: 1,
              grade: 3,
              role: 'essential',
              justification: 'Hours',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          chunkJudgments: [
            {
              chunkId: 'chk-2',
              documentKey: 'KYN-DOC-DEMO-01',
              documentId: 'doc-1',
              revisionId: 'rev-1',
              revisionNumber: 1,
              sequence: 0,
              grade: 3,
              evidenceLocation: 'seq=0',
              role: 'essential',
              justification: 'Hours',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          unjudgedCandidates: ['remaining'],
        },
      ],
    } as unknown as LoadedDatasetBundle['relevanceJudgments'],
    answerCriteria: {
      metadata: {
        datasetId: 'mini-ds',
        datasetVersion: '1.0.0',
        exactStringMatchingProhibited: true,
      },
      answerCases: [
        {
          caseId: 'C1',
          primaryCategory: 'business_policies',
          language: 'es',
          partition: 'dev',
          answerability: { status: 'answerable', abstentionExpected: false },
          generationGroundTruth: {
            expectedFacts: ['Fact 1'],
            requiredClaims: ['Fact 1'],
            prohibitedClaims: ['None'],
            evaluationCriteria: ['Crit 1'],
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
              { factId: 'F1', claimSummary: 'Fact 1', supportingChunkKeys: ['chk-1'] },
            ],
            requireZeroCitationsOnAbstention: false,
          },
          criteriaChecks: [
            {
              criterionId: 'CR1',
              description: 'Fact 1',
              criterionType: 'fact_coverage',
              required: true,
              evaluationMethod: 'llm_judge_semantic',
              expectedOutcome: 'PASS',
            },
          ],
          review: {
            status,
            reviewerRef: approved ? 'rev_1' : 'pending_human_review',
            verifiedBy: approved ? 'rev_1' : null,
            reviewedAt: approved ? '2026-12-15T00:00:00Z' : undefined,
            requiresHumanApproval: true,
          },
        },
        {
          caseId: 'C2',
          primaryCategory: 'gym_operations',
          language: 'en',
          partition: 'dev',
          answerability: { status: 'answerable', abstentionExpected: false },
          generationGroundTruth: {
            expectedFacts: ['Fact 2'],
            requiredClaims: ['Fact 2'],
            prohibitedClaims: ['None'],
            evaluationCriteria: ['Crit 2'],
          },
          citationGroundTruth: {
            expectedSources: [
              {
                documentKey: 'KYN-DOC-DEMO-01',
                revisionNumber: 1,
                chunkKey: 'chk-2',
                requirement: 'required',
              },
            ],
            claimEvidenceLinks: [
              { factId: 'F2', claimSummary: 'Fact 2', supportingChunkKeys: ['chk-2'] },
            ],
            requireZeroCitationsOnAbstention: false,
          },
          criteriaChecks: [
            {
              criterionId: 'CR2',
              description: 'Fact 2',
              criterionType: 'fact_coverage',
              required: true,
              evaluationMethod: 'llm_judge_semantic',
              expectedOutcome: 'PASS',
            },
          ],
          review: {
            status,
            reviewerRef: approved ? 'rev_1' : 'pending_human_review',
            verifiedBy: approved ? 'rev_1' : null,
            reviewedAt: approved ? '2026-12-15T00:00:00Z' : undefined,
            requiresHumanApproval: true,
          },
        },
      ],
    },
    manifest: {
      datasetId: 'mini-ds',
      version: '1.0.0',
      releaseStatus: approved ? 'approved' : 'draft_pending_human_review',
      corpusSnapshotId: 'SNAP-1',
      bundleHash: 'd'.repeat(64),
      categoryDistribution: { business_policies: 1, gym_operations: 1 },
    },
    artifactHashes: {
      casesSha256: 'a'.repeat(64),
      relevanceJudgmentsSha256: 'b'.repeat(64),
      answerCriteriaSha256: 'c'.repeat(64),
    },
  };
}

function makeInMemoryRepo(shouldFail = false): {
  repo: IEvaluationResultsRepository;
  saved: EvaluationRunReport[];
} {
  const saved: EvaluationRunReport[] = [];
  return {
    saved,
    repo: {
      saveRunReport: async (report) => {
        if (shouldFail) throw new Error('Disk full');
        saved.push(report);
        return `mem://${report.runId}`;
      },
      findRunReportById: async (runId) => saved.find((r) => r.runId === runId) ?? null,
    },
  };
}

describe('AI-12.3.5 RetrievalOnlyEvaluationOrchestrator', () => {
  it('executes retrieval-only run end-to-end on approved dataset without generation or judge dependencies', async () => {
    const bundle = makeMiniBundle(true);
    // Align approved case review metadata
    (bundle.cases.cases[0]! as { review: Record<string, string> }).review = {
      status: 'approved',
      reviewerRef: 'rev_1',
      verifiedBy: 'rev_1',
      reviewedAt: '2026-12-15T00:00:00Z',
    };
    (bundle.cases.cases[1]! as { review: Record<string, string> }).review = {
      status: 'approved',
      reviewerRef: 'rev_1',
      verifiedBy: 'rev_1',
      reviewedAt: '2026-12-15T00:00:00Z',
    };

    const loader: IRetrievalDatasetBundleLoader = { loadBundle: async () => bundle };
    const useCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        const isC1 = cmd.query.includes('Plan Mensual');
        return RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          chunks: [makeChunk(isC1 ? 'chk-1' : 'chk-2', isC1 ? 'doc-2' : 'doc-1')],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 25,
        });
      },
    };
    // Ensure validator accepts mini bundle Tier1 docs
    (
      bundle.relevanceJudgments.metadata.corpusSnapshot.tier1RuntimeDb as { documents?: unknown }
    ).documents = {
      'KYN-DOC-DEMO-01': { documentId: 'doc-1', revisionId: 'rev-1', revisionNumber: 1 },
      'KYN-DOC-DEMO-02': { documentId: 'doc-2', revisionId: 'rev-1', revisionNumber: 1 },
    };
    (
      bundle.manifest as {
        schemaVersion?: string;
        immutable?: boolean;
        caseCount?: number;
        partitionDistribution?: unknown;
        artifacts?: unknown;
      }
    ).schemaVersion = '1.0.0';
    (bundle.manifest as { immutable?: boolean }).immutable = true;
    (bundle.manifest as { caseCount?: number }).caseCount = 2;
    (bundle.manifest as { partitionDistribution?: unknown }).partitionDistribution = {
      dev: 2,
      val: 0,
      test: 0,
    };
    (bundle.manifest as { artifacts?: unknown }).artifacts = {
      cases: { path: 'cases.json', sha256: 'a'.repeat(64) },
      relevanceJudgments: { path: 'relevance-judgments.json', sha256: 'b'.repeat(64) },
      answerCriteria: { path: 'answer-criteria.json', sha256: 'c'.repeat(64) },
    };

    const { repo, saved } = makeInMemoryRepo();
    const orchestrator = new RetrievalOnlyEvaluationOrchestrator(
      loader,
      new RetrievalEvaluationAdapter(useCase),
      repo,
    );

    const res = await orchestrator.executeRetrievalOnlyRun(
      {
        runId: 'run-ok-1',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { searchMode: RetrievalSearchMode.HYBRID, topK: 5 },
      },
      {
        authContext: AUTH,
        partition: 'dev',
        kValues: [5],
        concurrency: 2,
        codeRevision: 'abc1234',
        expectedTotalCases: 2,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 1,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
    );

    expect(res.report.status).toBe('COMPLETED');
    expect(res.report.summary.passedCases).toBe(2);
    expect(res.report.reproducibility.generationModel).toBe('NONE_RETRIEVAL_ONLY');
    expect(res.report.reproducibility.codeRevision).toBe('abc1234');
    expect(saved).toHaveLength(1);
    expect(res.diagnostics.overall.counts.evaluated).toBe(2);
  });

  it('rejects draft dataset when allowDraftCases is not enabled and rejects hash mismatches', async () => {
    const bundle = makeMiniBundle(false);
    (
      bundle.relevanceJudgments.metadata.corpusSnapshot.tier1RuntimeDb as { documents?: unknown }
    ).documents = {
      'KYN-DOC-DEMO-01': { documentId: 'doc-1', revisionId: 'rev-1', revisionNumber: 1 },
      'KYN-DOC-DEMO-02': { documentId: 'doc-2', revisionId: 'rev-1', revisionNumber: 1 },
    };
    (
      bundle.manifest as {
        schemaVersion?: string;
        immutable?: boolean;
        caseCount?: number;
        partitionDistribution?: unknown;
        artifacts?: unknown;
      }
    ).schemaVersion = '1.0.0';
    (bundle.manifest as { immutable?: boolean }).immutable = false;
    (bundle.manifest as { caseCount?: number }).caseCount = 2;
    (bundle.manifest as { partitionDistribution?: unknown }).partitionDistribution = {
      dev: 2,
      val: 0,
      test: 0,
    };
    (bundle.manifest as { artifacts?: unknown }).artifacts = {
      cases: { path: 'cases.json', sha256: 'a'.repeat(64) },
      relevanceJudgments: { path: 'relevance-judgments.json', sha256: 'b'.repeat(64) },
      answerCriteria: { path: 'answer-criteria.json', sha256: 'c'.repeat(64) },
    };

    const loader: IRetrievalDatasetBundleLoader = { loadBundle: async () => bundle };
    const { repo } = makeInMemoryRepo();
    const orchestrator = new RetrievalOnlyEvaluationOrchestrator(
      loader,
      new RetrievalEvaluationAdapter({ execute: jest.fn() }),
      repo,
    );

    const draftFail = await orchestrator.executeRetrievalOnlyRun(
      {
        runId: 'run-draft-reject',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { topK: 5 },
      },
      {
        authContext: AUTH,
        expectedTotalCases: 2,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 1,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
    );
    expect(draftFail.report.status).toBe('FAILED');
    expect(draftFail.report.runErrors[0]?.code).toBe('INVALID_DATASET');

    // Hash mismatch
    (bundle.artifactHashes as { casesSha256: string }).casesSha256 = 'f'.repeat(64);
    const hashFail = await orchestrator.executeRetrievalOnlyRun(
      {
        runId: 'run-hash-fail',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { topK: 5, allowDraftCases: true },
      },
      { authContext: AUTH },
    );
    expect(hashFail.report.status).toBe('FAILED');
    expect(hashFail.report.runErrors.some((e) => e.message.includes('CASES_HASH_MISMATCH'))).toBe(
      true,
    );
  });

  it('handles partial case timeouts (PARTIAL_COMPLETED), cancellation, and persistence failure', async () => {
    const bundle = makeMiniBundle(false);
    (
      bundle.relevanceJudgments.metadata.corpusSnapshot.tier1RuntimeDb as { documents?: unknown }
    ).documents = {
      'KYN-DOC-DEMO-01': { documentId: 'doc-1', revisionId: 'rev-1', revisionNumber: 1 },
      'KYN-DOC-DEMO-02': { documentId: 'doc-2', revisionId: 'rev-1', revisionNumber: 1 },
    };
    (
      bundle.manifest as {
        schemaVersion?: string;
        immutable?: boolean;
        caseCount?: number;
        partitionDistribution?: unknown;
        artifacts?: unknown;
      }
    ).schemaVersion = '1.0.0';
    (bundle.manifest as { immutable?: boolean }).immutable = false;
    (bundle.manifest as { caseCount?: number }).caseCount = 2;
    (bundle.manifest as { partitionDistribution?: unknown }).partitionDistribution = {
      dev: 2,
      val: 0,
      test: 0,
    };
    (bundle.manifest as { artifacts?: unknown }).artifacts = {
      cases: { path: 'cases.json', sha256: 'a'.repeat(64) },
      relevanceJudgments: { path: 'relevance-judgments.json', sha256: 'b'.repeat(64) },
      answerCriteria: { path: 'answer-criteria.json', sha256: 'c'.repeat(64) },
    };
    const loader: IRetrievalDatasetBundleLoader = { loadBundle: async () => bundle };

    const partialUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        if (cmd.query.includes('Plan Mensual')) {
          return RetrievalResult.empty(
            RetrievalQuery.create({
              query: cmd.query,
              criteria: RetrievalCriteria.create({
                tenantId: cmd.authContext.tenantId,
                allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
              }),
            }),
            'gen-1',
            10,
          );
        }
        throw new RetrievalProviderException('Timed out', true);
      },
    };

    const { repo } = makeInMemoryRepo();
    const orch = new RetrievalOnlyEvaluationOrchestrator(
      loader,
      new RetrievalEvaluationAdapter(partialUseCase),
      repo,
    );

    const partialRes = await orch.executeRetrievalOnlyRun(
      {
        runId: 'run-partial',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { topK: 5, allowDraftCases: true },
      },
      {
        authContext: AUTH,
        expectedTotalCases: 2,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 1,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
    );
    expect(partialRes.report.status).toBe('PARTIAL_COMPLETED');
    expect(partialRes.report.summary.passedCases).toBe(1);
    expect(partialRes.report.summary.errorCases).toBe(1);

    // Cancellation
    const ac = new AbortController();
    ac.abort();
    const cancelRes = await orch.executeRetrievalOnlyRun(
      {
        runId: 'run-cancel',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { topK: 5, allowDraftCases: true },
      },
      {
        authContext: AUTH,
        expectedTotalCases: 2,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 1,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
      ac.signal,
    );
    expect(cancelRes.report.status).toBe('CANCELLED');

    // Persistence failure
    const { repo: failRepo } = makeInMemoryRepo(true);
    const persistFailOrch = new RetrievalOnlyEvaluationOrchestrator(
      loader,
      new RetrievalEvaluationAdapter(partialUseCase),
      failRepo,
    );
    const persistFailRes = await persistFailOrch.executeRetrievalOnlyRun(
      {
        runId: 'run-persist-fail',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'mini-ds',
        config: { topK: 5, allowDraftCases: true },
      },
      {
        authContext: AUTH,
        expectedTotalCases: 2,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 1,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
    );
    expect(persistFailRes.report.status).toBe('FAILED');
    expect(persistFailRes.report.runErrors.some((e) => e.code === 'PERSISTENCE_FAILURE')).toBe(
      true,
    );
  });
});
