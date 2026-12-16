import {
  EvaluationRunReport,
  IEvaluationResultsRepository,
} from '../../domain/evaluation/evaluation-contracts';
import { RetrievalSearchMode } from '../../domain/enums/retrieval-search-mode.enum';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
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
  formatExperimentComparisonMarkdown,
  freezeExperimentSnapshot,
  RetrievalExperimentRunner,
} from '../evaluation/retrieval-experiments';
import {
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
    similarity: 0.85,
    distance: 0.15,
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

function makeMiniBundle(): LoadedDatasetBundle {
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
          review: { status: 'draft', reviewerRef: 'pending_human_review' },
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
            status: 'draft',
            reviewerRef: 'pending_human_review',
            verifiedBy: null,
            requiresHumanApproval: true,
          },
        },
      ],
    },
    manifest: {
      datasetId: 'mini-ds',
      version: '1.0.0',
      schemaVersion: '1.0.0',
      releaseStatus: 'draft_pending_human_review',
      immutable: false,
      corpusSnapshotId: 'SNAP-1',
      caseCount: 1,
      categoryDistribution: { business_policies: 1 },
      partitionDistribution: { dev: 1, val: 0, test: 0 },
      artifacts: {
        cases: { path: 'cases.json', sha256: 'a'.repeat(64) },
        relevanceJudgments: { path: 'relevance-judgments.json', sha256: 'b'.repeat(64) },
        answerCriteria: { path: 'answer-criteria.json', sha256: 'c'.repeat(64) },
      },
      bundleHash: 'd'.repeat(64),
    } as unknown as LoadedDatasetBundle['manifest'],
    artifactHashes: {
      casesSha256: 'a'.repeat(64),
      relevanceJudgmentsSha256: 'b'.repeat(64),
      answerCriteriaSha256: 'c'.repeat(64),
    },
  };
}

describe('AI-12.3.6 RetrievalExperimentRunner', () => {
  it('freezes immutable experiment snapshots', () => {
    const snap = freezeExperimentSnapshot({
      experimentId: 'exp-hyb',
      label: 'Hybrid RRF',
      strategy: 'HYBRID',
      topK: 5,
    });
    expect(Object.isFrozen(snap)).toBe(true);
    expect(snap.searchMode).toBe('HYBRID');
    expect(snap.rrfConstant).toBe(60);
    expect(snap.rerankerEnabled).toBe(false);
  });

  it('rejects held-out test partition for TUNING_OR_EXPLORATION', async () => {
    const runner = new RetrievalExperimentRunner(
      new RetrievalOnlyEvaluationOrchestrator(
        { loadBundle: async () => makeMiniBundle() },
        new RetrievalEvaluationAdapter({ execute: jest.fn() }),
        { saveRunReport: async () => 'mem://1', findRunReportById: async () => null },
      ),
    );

    await expect(
      runner.runComparison({
        comparisonId: 'comp-blocked',
        purpose: 'TUNING_OR_EXPLORATION',
        datasetId: 'mini-ds',
        partition: 'test',
        kValues: [5],
        authContext: AUTH,
        experiments: [{ experimentId: 'e1', label: 'Sem', strategy: 'SEMANTIC', topK: 5 }],
      }),
    ).rejects.toThrow(/Held-out partition/);
  });

  it('compares SEMANTIC vs HYBRID on identical dataset/snapshot and computes pairwise deltas', async () => {
    const saved: EvaluationRunReport[] = [];
    const repo: IEvaluationResultsRepository = {
      saveRunReport: async (r) => {
        saved.push(r);
        return `mem://${r.runId}`;
      },
      findRunReportById: async (id) => saved.find((r) => r.runId === id) ?? null,
    };

    const useCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        // SEMANTIC misses chk-1 (returns chk-miss); HYBRID finds chk-1
        const chunk =
          cmd.searchMode === RetrievalSearchMode.HYBRID
            ? makeChunk('chk-1', 'doc-2')
            : makeChunk('chk-miss', 'doc-other');
        return RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: cmd.searchMode === RetrievalSearchMode.HYBRID ? 30 : 15,
        });
      },
    };

    const orch = new RetrievalOnlyEvaluationOrchestrator(
      { loadBundle: async () => makeMiniBundle() },
      new RetrievalEvaluationAdapter(useCase),
      repo,
    );
    const runner = new RetrievalExperimentRunner(orch);

    const comparison = await runner.runComparison({
      comparisonId: 'comp-1',
      purpose: 'TUNING_OR_EXPLORATION',
      datasetId: 'mini-ds',
      partition: 'dev',
      kValues: [5],
      authContext: AUTH,
      allowDraftCases: true,
      expectedTotalCases: 1,
      expectedCategoryCounts: { business_policies: 1 },
      experiments: [
        { experimentId: 'exp_sem', label: 'Semantic', strategy: 'SEMANTIC', topK: 5 },
        { experimentId: 'exp_hyb', label: 'Hybrid RRF', strategy: 'HYBRID', topK: 5 },
      ],
    });

    expect(comparison.runs).toHaveLength(2);
    expect(comparison.runs[0]?.runId).toBe('comp-1__exp_sem');
    expect(comparison.runs[1]?.runId).toBe('comp-1__exp_hyb');
    expect(comparison.runs[0]?.chunkMacroMeans['chunk_ndcg_at_5']).toBe(0);
    expect(comparison.runs[1]?.chunkMacroMeans['chunk_ndcg_at_5']).toBe(1);

    expect(comparison.pairwiseDeltas[0]?.metricDeltas['chunk_ndcg_at_5']).toBe(1);
    expect(comparison.pairwiseDeltas[0]?.caseComparisons.improvedCaseIds).toEqual(['C1']);

    const md = formatExperimentComparisonMarkdown(comparison);
    expect(md).toContain('exp_sem');
    expect(md).toContain('exp_hyb');
  });
});
