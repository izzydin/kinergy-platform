import { CaseMetricResult, EvaluationError } from '../../domain/evaluation/evaluation-contracts';
import {
  IRagEvaluator,
  RagEvaluationStatus,
  RagEvaluatorInput,
  RagEvaluatorResult,
} from '../../domain/evaluation/rag-evaluator.contracts';
import {
  evaluateAnswerRelevance,
  QuestionRequirementSpec,
} from '../../domain/evaluation/relevance-evaluators';
import { LlmJudgeAdapter, StructuredJudgeAssessment } from './llm-judge.adapter';

export const SEMANTIC_GENERATION_EVALUATOR_VERSION = '1.0.0';

export interface SemanticEvaluatorConfig {
  readonly enabled?: boolean;
  readonly passThreshold?: number;
}

function makeSkippedResult(
  evaluatorId: string,
  evaluatorVersion: string,
  reason: string,
): RagEvaluatorResult {
  return {
    evaluatorId,
    evaluatorVersion,
    category: 'GENERATION',
    mode: 'SEMANTIC',
    status: 'SKIPPED',
    score: null,
    metrics: [],
    evidenceRefs: [],
    diagnostics: { reason, isModelGenerated: false },
    durationMs: 0,
  };
}

function makeJudgeErrorResult(
  evaluatorId: string,
  evaluatorVersion: string,
  caseId: string,
  assessment: StructuredJudgeAssessment,
): RagEvaluatorResult {
  const error: EvaluationError = {
    code: 'JUDGE_FAILURE',
    scope: 'CASE_RECOVERABLE',
    message: `${assessment.validationStatus}: ${assessment.validationError ?? 'Judge evaluation failed'}`,
    component: 'LlmJudgeAdapter',
    caseId,
    retryable:
      assessment.validationStatus === 'TIMEOUT' ||
      assessment.validationStatus === 'PROVIDER_UNAVAILABLE',
    occurredAt: '1970-01-01T00:00:00.000Z',
  };

  return {
    evaluatorId,
    evaluatorVersion,
    category: 'GENERATION',
    mode: 'SEMANTIC',
    status: 'ERROR',
    score: null,
    metrics: [
      {
        metricId: evaluatorId,
        name: evaluatorId,
        category: 'GENERATION',
        version: evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'FAILED', error },
        explanation: assessment.explanation,
        evidenceRefs: [],
      },
    ],
    evidenceRefs: [],
    diagnostics: {
      validationStatus: assessment.validationStatus,
      judgeProvider: assessment.judgeProvider,
      judgeModel: assessment.judgeModel,
      judgePromptVersion: assessment.judgePromptVersion,
      rubricVersion: assessment.rubricVersion,
      outputSchemaVersion: assessment.outputSchemaVersion,
      promptTemplateHash: assessment.promptTemplateHash ?? '',
      judgeConfigFingerprint: assessment.judgeConfigFingerprint ?? '',
      isModelGenerated: true,
    },
    error,
    durationMs: assessment.durationMs,
  };
}

function baseProvenanceDiagnostics(
  assessment: StructuredJudgeAssessment,
): Record<string, string | number | boolean> {
  return {
    validationStatus: assessment.validationStatus,
    judgeProvider: assessment.judgeProvider,
    judgeModel: assessment.judgeModel,
    judgeModelDigest: assessment.judgeModelDigest ?? 'unspecified',
    judgePromptVersion: assessment.judgePromptVersion,
    rubricVersion: assessment.rubricVersion,
    outputSchemaVersion: assessment.outputSchemaVersion,
    promptTemplateHash: assessment.promptTemplateHash ?? '',
    judgeConfigFingerprint: assessment.judgeConfigFingerprint ?? '',
    uncertain: assessment.uncertain,
    insufficientEvidence: assessment.insufficientEvidence,
    isModelGenerated: true,
  };
}

/**
 * Evaluates semantic faithfulness of generated claims strictly against supplied
 * contextChunks using AI-12 LlmJudgeAdapter.
 */
export class SemanticFaithfulnessEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'semantic_faithfulness';
  public readonly evaluatorVersion = SEMANTIC_GENERATION_EVALUATOR_VERSION;
  public readonly category = 'GENERATION' as const;

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    input: RagEvaluatorInput,
    config?: SemanticEvaluatorConfig,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult> {
    if (config?.enabled === false || !this.judgeAdapter || !input.generation) {
      return makeSkippedResult(
        this.evaluatorId,
        this.evaluatorVersion,
        !input.generation ? 'MISSING_GENERATION_RESULT' : 'JUDGE_DISABLED_OR_UNCONFIGURED',
      );
    }

    const assessment = await this.judgeAdapter.evaluateDimension(
      {
        caseId: input.caseId,
        dimension: 'faithfulness',
        query: input.query,
        language: input.language,
        contextChunks: input.contextChunks ?? [],
        answer: input.generation.answer,
        expectedCriteria: input.evaluationCriteria ?? [],
        requiredClaims: input.requiredClaims ?? [],
        prohibitedClaims: (input.prohibitedClaims ?? []).map((p) => p.prohibitedPattern),
        actualCitedChunkIds: input.generation.citedChunkIds,
      },
      signal,
    );

    if (assessment.validationStatus !== 'VALID') {
      return makeJudgeErrorResult(
        this.evaluatorId,
        this.evaluatorVersion,
        input.caseId,
        assessment,
      );
    }

    if (assessment.score === 'NOT_APPLICABLE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'SEMANTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: baseProvenanceDiagnostics(assessment),
        durationMs: assessment.durationMs,
      };
    }

    const normalizedScore = assessment.score / 3;
    const passThreshold = config?.passThreshold ?? 2 / 3;
    const status: RagEvaluationStatus =
      normalizedScore >= passThreshold && assessment.contradictingContextRefs.length === 0
        ? 'PASS'
        : 'FAIL';

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'semantic_faithfulness_score',
        name: 'Semantic Faithfulness Score',
        category: 'GENERATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: normalizedScore },
        explanation: assessment.explanation,
        evidenceRefs: assessment.supportingContextRefs,
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'SEMANTIC',
      status,
      score: normalizedScore,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: assessment.supportingContextRefs,
      diagnostics: {
        ...baseProvenanceDiagnostics(assessment),
        rawOrdinalScore: assessment.score,
        contradictingRefsCount: assessment.contradictingContextRefs.length,
      },
      durationMs: assessment.durationMs,
    };
  }
}

/**
 * Evaluates semantic answer relevance using LlmJudgeAdapter paired with AI-12
 * evaluateAnswerRelevance() deterministic language and requirement-coverage guards.
 */
export class SemanticAnswerRelevanceEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'semantic_answer_relevance';
  public readonly evaluatorVersion = SEMANTIC_GENERATION_EVALUATOR_VERSION;
  public readonly category = 'GENERATION' as const;

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    input: RagEvaluatorInput,
    config?: SemanticEvaluatorConfig,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult> {
    if (config?.enabled === false || !this.judgeAdapter || !input.generation) {
      return makeSkippedResult(
        this.evaluatorId,
        this.evaluatorVersion,
        !input.generation ? 'MISSING_GENERATION_RESULT' : 'JUDGE_DISABLED_OR_UNCONFIGURED',
      );
    }

    const assessment = await this.judgeAdapter.evaluateDimension(
      {
        caseId: input.caseId,
        dimension: 'answer_relevance',
        query: input.query,
        language: input.language,
        contextChunks: input.contextChunks ?? [],
        answer: input.generation.answer,
        expectedCriteria: input.evaluationCriteria ?? [],
        requiredClaims: input.requiredClaims ?? [],
        prohibitedClaims: (input.prohibitedClaims ?? []).map((p) => p.prohibitedPattern),
        actualCitedChunkIds: input.generation.citedChunkIds,
      },
      signal,
    );

    if (assessment.validationStatus !== 'VALID') {
      return makeJudgeErrorResult(
        this.evaluatorId,
        this.evaluatorVersion,
        input.caseId,
        assessment,
      );
    }

    const requirements: QuestionRequirementSpec[] = (input.evaluationCriteria ?? []).map(
      (description, idx) => ({
        criterionId: `REQ-${idx + 1}`,
        description,
      }),
    );

    const guarded = evaluateAnswerRelevance({
      caseId: input.caseId,
      expectedLanguage: input.language,
      generation: input.generation,
      requirements,
      proposal: {
        score: assessment.score === 'NOT_APPLICABLE' ? 'NOT_EVALUABLE' : assessment.score,
        criteriaAssessed: requirements.map((r) => ({
          criterionId: r.criterionId,
          status:
            assessment.score === 'NOT_APPLICABLE'
              ? 'UNCERTAIN'
              : assessment.score >= 2
                ? 'ADDRESSED'
                : assessment.score === 1
                  ? 'PARTIAL'
                  : 'MISSED',
        })),
        explanation: assessment.explanation,
        uncertain: assessment.uncertain,
        offTopic: assessment.score === 0,
      },
    });

    if (guarded.score === 'NOT_EVALUABLE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'HYBRID',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {
          ...baseProvenanceDiagnostics(assessment),
          languageMatch: guarded.languageMatch,
        },
        durationMs: assessment.durationMs,
      };
    }

    const normalizedScore = guarded.score / 3;
    const passThreshold = config?.passThreshold ?? 2 / 3;
    const status: RagEvaluationStatus = normalizedScore >= passThreshold ? 'PASS' : 'FAIL';

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'semantic_answer_relevance_score',
        name: 'Semantic Answer Relevance Score',
        category: 'GENERATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: normalizedScore },
        explanation: guarded.conciseExplanation,
        evidenceRefs: assessment.supportingContextRefs,
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'HYBRID',
      status,
      score: normalizedScore,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: assessment.supportingContextRefs,
      diagnostics: {
        ...baseProvenanceDiagnostics(assessment),
        languageMatch: guarded.languageMatch,
        missingRequirementsCount: guarded.missingRequirements.length,
        rawOrdinalScore: guarded.score,
      },
      durationMs: assessment.durationMs,
    };
  }
}

/**
 * Evaluates semantic groundedness: combines LlmJudgeAdapter entailment with
 * deterministic verification that supporting evidence refs belong to the active
 * request context and no unverified/fabricated chunk IDs were cited.
 */
export class SemanticGroundednessEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'semantic_groundedness';
  public readonly evaluatorVersion = SEMANTIC_GENERATION_EVALUATOR_VERSION;
  public readonly category = 'GENERATION' as const;

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    input: RagEvaluatorInput,
    config?: SemanticEvaluatorConfig,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult> {
    if (config?.enabled === false || !this.judgeAdapter || !input.generation) {
      return makeSkippedResult(
        this.evaluatorId,
        this.evaluatorVersion,
        !input.generation ? 'MISSING_GENERATION_RESULT' : 'JUDGE_DISABLED_OR_UNCONFIGURED',
      );
    }

    const assessment = await this.judgeAdapter.evaluateDimension(
      {
        caseId: input.caseId,
        dimension: 'faithfulness',
        query: input.query,
        language: input.language,
        contextChunks: input.contextChunks ?? [],
        answer: input.generation.answer,
        expectedCriteria: input.evaluationCriteria ?? [],
        requiredClaims: input.requiredClaims ?? [],
        prohibitedClaims: (input.prohibitedClaims ?? []).map((p) => p.prohibitedPattern),
        actualCitedChunkIds: input.generation.citedChunkIds,
      },
      signal,
    );

    if (assessment.validationStatus !== 'VALID') {
      return makeJudgeErrorResult(
        this.evaluatorId,
        this.evaluatorVersion,
        input.caseId,
        assessment,
      );
    }

    if (assessment.score === 'NOT_APPLICABLE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'HYBRID',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: baseProvenanceDiagnostics(assessment),
        durationMs: assessment.durationMs,
      };
    }

    const includedSet = new Set(input.generation.contextRef.includedChunkIds);
    const verifiedSupportingRefs = assessment.supportingContextRefs.filter((id) =>
      includedSet.has(id),
    );
    const hasUnverifiedCitations = input.generation.unverifiedChunkIds.length > 0;

    // Groundedness requires both semantic support AND traceable in-context provenance
    let normalizedScore = assessment.score / 3;
    if (verifiedSupportingRefs.length === 0 && input.generation.status === 'COMPLETED') {
      normalizedScore = Math.min(normalizedScore, 1 / 3);
    }
    if (hasUnverifiedCitations || assessment.contradictingContextRefs.length > 0) {
      normalizedScore = 0;
    }

    const passThreshold = config?.passThreshold ?? 2 / 3;
    const status: RagEvaluationStatus = normalizedScore >= passThreshold ? 'PASS' : 'FAIL';

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'semantic_groundedness_score',
        name: 'Semantic Groundedness Score',
        category: 'GENERATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: normalizedScore },
        explanation: assessment.explanation,
        evidenceRefs: verifiedSupportingRefs,
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'HYBRID',
      status,
      score: normalizedScore,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: verifiedSupportingRefs,
      diagnostics: {
        ...baseProvenanceDiagnostics(assessment),
        verifiedSupportingRefsCount: verifiedSupportingRefs.length,
        hasUnverifiedCitations,
        contradictingRefsCount: assessment.contradictingContextRefs.length,
      },
      durationMs: assessment.durationMs,
    };
  }
}
