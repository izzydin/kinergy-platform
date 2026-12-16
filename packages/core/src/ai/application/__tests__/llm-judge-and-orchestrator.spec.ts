import {
  ControlledContextChunk,
  EvaluationRunReport,
  IEvaluationResultsRepository,
} from '../../domain/evaluation/evaluation-contracts';
import {
  LLMProviderUnavailableException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import { RAGConstructedContext } from '../../domain/models/rag-constructed-context.model';
import { RAGEvidenceChunk } from '../../domain/models/rag-evidence-chunk.model';
import { StructuredGenerationResult } from '../../domain/models/structured-generation-result.model';
import { ILLMProviderPort } from '../../ports/outbound/llm-provider.port';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';
import { GenerationEvaluationAdapter } from '../evaluation/generation-evaluation.adapter';
import { GenerationOnlyEvaluationOrchestrator } from '../evaluation/generation-only-orchestrator';
import {
  JUDGE_OUTPUT_SCHEMA_VERSION,
  JUDGE_PROMPT_VERSION,
  JudgeEvaluationPackage,
  LlmJudgeAdapter,
} from '../evaluation/llm-judge.adapter';
import {
  IRetrievalDatasetBundleLoader,
  LoadedDatasetBundle,
} from '../evaluation/retrieval-only-orchestrator';

const AUTH: RetrievalAuthContext = {
  tenantId: 'tenant-judge-test',
  userId: 'judge-tester',
  roles: ['ADMIN'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

const CHUNK_1: ControlledContextChunk = {
  chunkKey: 'chk-1',
  documentKey: 'KYN-DOC-DEMO-02',
  documentTitle: 'Políticas de Membresía',
  revisionNumber: 1,
  content: 'Plan Mensual Básico cuesta $35.000 CLP.',
};

function makePkg(overrides: Partial<JudgeEvaluationPackage> = {}): JudgeEvaluationPackage {
  return {
    caseId: 'C1',
    dimension: 'faithfulness',
    query: '¿Cuánto cuesta el Plan Mensual Básico?',
    language: 'es',
    contextChunks: [CHUNK_1],
    answer: 'El Plan Mensual Básico cuesta $35.000 CLP.',
    expectedCriteria: ['States $35.000 CLP'],
    requiredClaims: ['$35.000 CLP'],
    prohibitedClaims: [],
    actualCitedChunkIds: ['chk-1'],
    claimTexts: ['CLM-1'],
    ...overrides,
  };
}

function makeLlm(fn: (attempt: number) => Promise<string>): ILLMProviderPort {
  let count = 0;
  return {
    generateText: async () => {
      count++;
      const text = await fn(count);
      return {
        text,
        promptTokens: 150,
        completionTokens: 45,
        modelIdentifier: 'qwen3-judge-8b',
        finishReason: 'stop',
      };
    },
    generateStream: async function* () {
      yield '';
    },
    getModelIdentifier: () => 'qwen3-judge-8b',
    checkHealth: async () => ({ isHealthy: true, model: 'qwen3-judge-8b', latencyMs: 1 }),
  };
}

describe('AI-12.4.7 LlmJudgeAdapter & GenerationOnlyEvaluationOrchestrator', () => {
  it('validates structured judge output, propagates prompt/rubric/model metadata, and retries malformed JSON once', async () => {
    const adapter = new LlmJudgeAdapter(
      makeLlm(async (attempt) => {
        if (attempt === 1) return 'not-valid-json{';
        return JSON.stringify({
          caseId: 'C1',
          dimension: 'faithfulness',
          score: 3,
          explanation: 'Price $35.000 CLP is directly supported by chk-1.',
          evaluatedClaimRefs: ['CLM-1'],
          supportingContextRefs: ['chk-1'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        });
      }),
      {
        judgeProvider: 'ollama',
        judgeModel: 'qwen3-judge-8b',
        judgeModelDigest: 'sha256:judge123',
        temperature: 0.0,
        maxTokens: 512,
        timeoutMs: 10000,
        maxRetries: 1,
      },
    );

    const res = await adapter.evaluateDimension(makePkg());
    expect(res.validationStatus).toBe('VALID');
    expect(res.score).toBe(3);
    expect(res.judgePromptVersion).toBe(JUDGE_PROMPT_VERSION);
    expect(res.rubricVersion).toBe('1.0.0');
    expect(res.outputSchemaVersion).toBe(JUDGE_OUTPUT_SCHEMA_VERSION);
    expect(res.judgeModel).toBe('qwen3-judge-8b');
    expect(res.judgeModelDigest).toBe('sha256:judge123');
  });

  it('rejects invalid scores, foreign context refs, foreign claim refs, timeouts, and provider unavailable', async () => {
    const badScore = new LlmJudgeAdapter(
      makeLlm(async () =>
        JSON.stringify({
          caseId: 'C1',
          dimension: 'faithfulness',
          score: 99,
          explanation: 'Invalid score',
          evaluatedClaimRefs: [],
          supportingContextRefs: ['chk-1'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        }),
      ),
    );
    expect((await badScore.evaluateDimension(makePkg())).validationStatus).toBe(
      'SCHEMA_VALIDATION_FAILED',
    );

    const foreignCtx = new LlmJudgeAdapter(
      makeLlm(async () =>
        JSON.stringify({
          caseId: 'C1',
          dimension: 'faithfulness',
          score: 3,
          explanation: 'Hallucinated chunk',
          evaluatedClaimRefs: ['CLM-1'],
          supportingContextRefs: ['chk-invented'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        }),
      ),
    );
    expect((await foreignCtx.evaluateDimension(makePkg())).validationStatus).toBe(
      'INVALID_REFERENCE',
    );

    const foreignClaim = new LlmJudgeAdapter(
      makeLlm(async () =>
        JSON.stringify({
          caseId: 'C1',
          dimension: 'faithfulness',
          score: 3,
          explanation: 'Unknown claim',
          evaluatedClaimRefs: ['CLM-UNKNOWN'],
          supportingContextRefs: ['chk-1'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        }),
      ),
    );
    expect((await foreignClaim.evaluateDimension(makePkg())).validationStatus).toBe(
      'INVALID_REFERENCE',
    );

    const timeoutJudge = new LlmJudgeAdapter(
      makeLlm(async () => {
        throw new ProviderTimeoutException('Judge timed out');
      }),
    );
    const tOut = await timeoutJudge.evaluateDimension(makePkg());
    expect(tOut.validationStatus).toBe('TIMEOUT');
    expect(tOut.score).toBe('NOT_APPLICABLE');

    const unavailJudge = new LlmJudgeAdapter(
      makeLlm(async () => {
        throw new LLMProviderUnavailableException('Judge offline');
      }),
    );
    expect((await unavailJudge.evaluateDimension(makePkg())).validationStatus).toBe(
      'PROVIDER_UNAVAILABLE',
    );
  });

  it('preserves deterministic assertions and citation/abstention results when judge times out in orchestrator', async () => {
    const bundle: LoadedDatasetBundle = {
      cases: {
        metadata: { datasetId: 'mini-gen', version: '1.0.0', schemaVersion: '1.0.0' },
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
          datasetId: 'mini-gen',
          datasetVersion: '1.0.0',
          corpusSnapshot: {
            snapshotId: 'SNAP-1',
            tier1RuntimeDb: {
              indexGenerationId: 'gen-1',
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
            chunkJudgments: [],
            unjudgedCandidates: ['remaining'],
          },
        ],
      } as unknown as LoadedDatasetBundle['relevanceJudgments'],
      answerCriteria: {
        metadata: {
          datasetId: 'mini-gen',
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
              expectedFacts: ['$35.000 CLP'],
              requiredClaims: ['$35.000 CLP'],
              prohibitedClaims: ['None'],
              evaluationCriteria: ['States $35.000 CLP'],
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
                { factId: 'F1', claimSummary: '$35.000 CLP', supportingChunkKeys: ['chk-1'] },
              ],
              requireZeroCitationsOnAbstention: false,
            },
            criteriaChecks: [
              {
                criterionId: 'CR1',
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
        ],
      },
      manifest: {
        datasetId: 'mini-gen',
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

    const genAdapter = new GenerationEvaluationAdapter(
      {
        buildContext: async (cmd) =>
          RAGConstructedContext.create({
            formattedContext:
              '<evidence id="chk-1">Plan Mensual Básico cuesta $35.000 CLP.</evidence>',
            includedChunks: cmd.evidenceChunks.map((x) => x as RAGEvidenceChunk),
            excludedChunks: [],
            totalContextTokens: 80,
            evidenceTokens: 40,
            historyTokens: 0,
            systemPromptTokens: 40,
            budgetRemaining: 4016,
            omittedChunkCount: 0,
          }),
      },
      {
        generateGroundedAnswer: async () =>
          StructuredGenerationResult.create({
            rawText: '{}',
            answer: 'Cuesta $35.000 CLP.',
            grounded: true,
            citedChunkIds: ['chk-1'],
            confidence: 'high',
            modelIdentifier: 'qwen3:4b',
            promptTokens: 80,
            completionTokens: 12,
            promptVersion: 'kinergy-rag-v1.0.0',
            finishReason: 'stop',
          }),
      },
    );

    const failingJudge = new LlmJudgeAdapter(
      makeLlm(async () => {
        throw new ProviderTimeoutException('Judge timed out');
      }),
    );

    const saved: EvaluationRunReport[] = [];
    const repo: IEvaluationResultsRepository = {
      saveRunReport: async (r) => {
        saved.push(r);
        return `mem://${r.runId}`;
      },
      findRunReportById: async (id) => saved.find((r) => r.runId === id) ?? null,
    };

    const loader: IRetrievalDatasetBundleLoader = { loadBundle: async () => bundle };
    const orch = new GenerationOnlyEvaluationOrchestrator(loader, genAdapter, repo, failingJudge);

    const res = await orch.executeGenerationOnlyRun(
      {
        runId: 'gen-orch-1',
        mode: 'GENERATION_ONLY',
        datasetId: 'mini-gen',
        config: { allowDraftCases: true, enableJudge: true },
      },
      {
        authContext: AUTH,
        partition: 'dev',
        controlledContextsByCaseId: { C1: { chunks: [CHUNK_1] } },
        judgeDimensions: ['faithfulness'],
        expectedTotalCases: 1,
        expectedCategoryCounts: {
          business_policies: 1,
          gym_operations: 0,
          kinesiology_procedures: 0,
          scheduling_procedures: 0,
          sales_inventory: 0,
          technical_docs: 0,
          unanswerable: 0,
        },
      },
    );

    expect(res.report.status).toBe('COMPLETED');
    // Deterministic citation & abstention metrics preserved despite judge timeout!
    const citMetric = res.report.caseResults[0]?.metrics.find(
      (m) => m.metricId === 'citation_provenance_validity',
    );
    expect(citMetric?.value).toEqual({ status: 'COMPUTED', score: 1 });
    const judgeMetric = res.report.caseResults[0]?.metrics.find(
      (m) => m.metricId === 'judge_faithfulness',
    );
    expect(judgeMetric?.value.status).toBe('FAILED');
    expect(res.caseDetails[0]?.judgeAssessments[0]?.validationStatus).toBe('TIMEOUT');
  });
});
