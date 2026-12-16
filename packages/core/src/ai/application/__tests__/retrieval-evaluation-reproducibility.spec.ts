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
  LoadedDatasetBundle,
  RetrievalOnlyEvaluationOrchestrator,
} from '../evaluation/retrieval-only-orchestrator';

const AUTH: RetrievalAuthContext = {
  tenantId: 'tenant-repro',
  userId: 'repro-user-1',
  roles: ['STAFF'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

function makeChunk(chunkId: string, documentId: string, similarity: number): RetrievedChunk {
  return RetrievedChunk.create({
    id: chunkId,
    chunkId,
    documentId,
    documentVersionId: 'rev-1',
    indexGenerationId: 'gen-1',
    content: `Content ${chunkId}`,
    tokenCount: 10,
    similarity,
    distance: 1 - similarity,
    provenance: RetrievalProvenance.create({
      documentTitle: `Title ${documentId}`,
      documentVersionNumber: 1,
      originalFileName: `${documentId}.md`,
      mimeType: 'text/markdown',
      chunkSequence: 0,
      language: 'es',
    }),
  });
}

function makeReproBundle(): LoadedDatasetBundle {
  return {
    cases: {
      metadata: { datasetId: 'repro-ds', version: '1.0.0', schemaVersion: '1.0.0' },
      cases: [
        {
          caseId: 'R1',
          primaryCategory: 'business_policies',
          category: 'membership_billing',
          language: 'es',
          query: '¿Cuál es el arancel de matrícula?',
          questionStructure: 'direct_factual',
          retrievalChallenge: 'exact_terminology',
          linguisticProfile: 'formal_es',
          riskLevel: 'high',
          expectedAnswerability: 'answerable',
          corpusTier: 'tier1',
          evidenceGroupId: 'grp-r1',
          proposedEvidenceDocumentKeys: ['KYN-DOC-DEMO-02'],
          relatedCaseIds: [],
          partition: 'dev',
          tags: ['biz_cat:business_policies'],
          review: { status: 'draft', reviewerRef: 'pending_human_review' },
        },
        {
          caseId: 'R2',
          primaryCategory: 'unanswerable',
          category: 'out_of_domain',
          language: 'en',
          query: 'What is the underground parking hourly fee?',
          questionStructure: 'direct_factual',
          retrievalChallenge: 'exact_terminology',
          linguisticProfile: 'en',
          riskLevel: 'medium',
          expectedAnswerability: 'unanswerable',
          expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
          corpusTier: 'tier1',
          evidenceGroupId: 'grp-r2',
          proposedEvidenceDocumentKeys: [],
          relatedCaseIds: [],
          partition: 'dev',
          tags: ['biz_cat:unanswerable'],
          review: { status: 'draft', reviewerRef: 'pending_human_review' },
        },
      ],
    } as unknown as LoadedDatasetBundle['cases'],
    relevanceJudgments: {
      metadata: {
        datasetId: 'repro-ds',
        datasetVersion: '1.0.0',
        corpusSnapshot: {
          snapshotId: 'SNAP-REPRO',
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
          caseId: 'R1',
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
              justification: 'Enrollment fee',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          chunkJudgments: [
            {
              chunkId: 'chk-r1',
              documentKey: 'KYN-DOC-DEMO-02',
              documentId: 'doc-2',
              revisionId: 'rev-1',
              revisionNumber: 1,
              sequence: 0,
              grade: 3,
              evidenceLocation: 'seq=0',
              role: 'essential',
              justification: 'Enrollment fee',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          unjudgedCandidates: ['remaining'],
        },
        {
          caseId: 'R2',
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
              justification: 'Not present',
              reviewStatus: 'pending_human_review',
              proposedBy: 'ai_relevance_assessor',
              verifiedBy: null,
            },
          ],
          chunkJudgments: [],
          unjudgedCandidates: ['remaining'],
        },
      ],
    } as unknown as LoadedDatasetBundle['relevanceJudgments'],
    answerCriteria: {
      metadata: {
        datasetId: 'repro-ds',
        datasetVersion: '1.0.0',
        exactStringMatchingProhibited: true,
      },
      answerCases: [
        {
          caseId: 'R1',
          primaryCategory: 'business_policies',
          language: 'es',
          partition: 'dev',
          answerability: { status: 'answerable', abstentionExpected: false },
          generationGroundTruth: {
            expectedFacts: ['$15.000 CLP'],
            requiredClaims: ['$15.000 CLP'],
            prohibitedClaims: ['None'],
            evaluationCriteria: ['States fee'],
          },
          citationGroundTruth: {
            expectedSources: [
              {
                documentKey: 'KYN-DOC-DEMO-02',
                revisionNumber: 1,
                chunkKey: 'chk-r1',
                requirement: 'required',
              },
            ],
            claimEvidenceLinks: [
              { factId: 'F1', claimSummary: '$15.000 CLP', supportingChunkKeys: ['chk-r1'] },
            ],
            requireZeroCitationsOnAbstention: false,
          },
          criteriaChecks: [
            {
              criterionId: 'CR1',
              description: 'States fee',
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
          caseId: 'R2',
          primaryCategory: 'unanswerable',
          language: 'en',
          partition: 'dev',
          answerability: {
            status: 'unanswerable',
            abstentionExpected: true,
            expectedAbstentionReason: 'INSUFFICIENT_EVIDENCE',
          },
          generationGroundTruth: {
            expectedFacts: [],
            requiredClaims: ['Abstains'],
            prohibitedClaims: ['Parking rate'],
            evaluationCriteria: ['Abstains'],
          },
          citationGroundTruth: {
            expectedSources: [],
            claimEvidenceLinks: [],
            requireZeroCitationsOnAbstention: true,
          },
          criteriaChecks: [
            {
              criterionId: 'CR2',
              description: 'Abstains',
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
    },
    manifest: {
      datasetId: 'repro-ds',
      version: '1.0.0',
      schemaVersion: '1.0.0',
      releaseStatus: 'draft_pending_human_review',
      immutable: false,
      corpusSnapshotId: 'SNAP-REPRO',
      caseCount: 2,
      categoryDistribution: { business_policies: 1, unanswerable: 1 },
      partitionDistribution: { dev: 2, val: 0, test: 0 },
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

describe('AI-12.3.7 Reproducibility, Isolation & Unanswerable Semantics', () => {
  it('produces identical ranked outputs, per-case metrics, aggregates, and diagnostics across repeated runs', async () => {
    const saved: EvaluationRunReport[] = [];
    const repo: IEvaluationResultsRepository = {
      saveRunReport: async (r) => {
        saved.push(r);
        return `mem://${r.runId}`;
      },
      findRunReportById: async (id) => saved.find((r) => r.runId === id) ?? null,
    };

    const deterministicUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        const chunks = cmd.query.includes('matrícula')
          ? [makeChunk('chk-other', 'doc-9', 0.91), makeChunk('chk-r1', 'doc-2', 0.82)]
          : [];
        return RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          chunks,
          totalMatches: chunks.length,
          activeGenerationId: 'gen-1',
          executionDurationMs: 10,
        });
      },
    };

    const orch = new RetrievalOnlyEvaluationOrchestrator(
      { loadBundle: async () => makeReproBundle() },
      new RetrievalEvaluationAdapter(deterministicUseCase),
      repo,
    );

    const runCfg = {
      authContext: AUTH,
      partition: 'dev' as const,
      kValues: [5],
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
    };

    const run1 = await orch.executeRetrievalOnlyRun(
      {
        runId: 'repro-1',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'repro-ds',
        config: { searchMode: RetrievalSearchMode.HYBRID, topK: 5, allowDraftCases: true },
      },
      runCfg,
    );
    const run2 = await orch.executeRetrievalOnlyRun(
      {
        runId: 'repro-2',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'repro-ds',
        config: { searchMode: RetrievalSearchMode.HYBRID, topK: 5, allowDraftCases: true },
      },
      runCfg,
    );

    // Identical ranked chunks, per-case metrics, aggregates, and reproducibility hashes
    expect(run1.report.caseResults.map((c) => c.metrics)).toEqual(
      run2.report.caseResults.map((c) => c.metrics),
    );
    expect(run1.report.metricSummaries).toEqual(run2.report.metricSummaries);
    expect(run1.diagnostics.overall).toEqual(run2.diagnostics.overall);
    expect(run1.report.reproducibility.datasetContentHash).toBe(
      run2.report.reproducibility.datasetContentHash,
    );

    // Unanswerable case R2 (|R| = 0) is NOT_APPLICABLE, never counted as recall failure
    const r2Case = run1.report.caseResults.find((c) => c.caseId === 'R2');
    expect(r2Case?.metrics.every((m) => m.value.status === 'NOT_APPLICABLE')).toBe(true);
    const recallAgg = run1.report.metricSummaries.find((m) => m.metricId === 'chunk_recall_at_5');
    expect(recallAgg?.computedCount).toBe(1);
    expect(recallAgg?.notApplicableCount).toBe(1);
  });
});
