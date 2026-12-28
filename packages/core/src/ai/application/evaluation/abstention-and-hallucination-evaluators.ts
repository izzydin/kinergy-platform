import {
  AbstentionAggregateMetrics,
  AbstentionEvaluationResult,
  aggregateAbstentionMetrics,
  evaluateAbstention,
} from '../../domain/evaluation/citation-and-abstention-evaluators';
import {
  ClaimEvaluationProposal,
  evaluateClaimFaithfulnessAndGroundedness,
} from '../../domain/evaluation/claim-faithfulness-evaluator';
import {
  DeterministicCitationValidityEvaluator,
  DeterministicSourceAttributionEvaluator,
} from '../../domain/evaluation/deterministic-citation-evaluators';
import { evaluateDeterministicGenerationAssertions } from '../../domain/evaluation/deterministic-generation-assertions';
import { CaseMetricResult, EvaluationError } from '../../domain/evaluation/evaluation-contracts';
import {
  IRagEvaluator,
  RagEvaluationStatus,
  RagEvaluatorInput,
  RagEvaluatorResult,
} from '../../domain/evaluation/rag-evaluator.contracts';
import { LlmJudgeAdapter, StructuredJudgeAssessment } from './llm-judge.adapter';

export const ABSTENTION_HALLUCINATION_EVALUATOR_VERSION = '1.0.0';

export interface AbstentionEvaluatorConfig {
  readonly useJudgeWhenAmbiguous?: boolean;
  readonly ambiguousContext?: boolean;
  readonly partialQualificationPresent?: boolean;
}

export interface HallucinationEvaluatorConfig {
  readonly enableJudge?: boolean;
  readonly claimProposals?: readonly ClaimEvaluationProposal[];
}

export interface AbstentionClassificationSummary extends AbstentionAggregateMetrics {
  readonly answerCoverage: number | null;
  readonly selectiveAccuracy: number | null;
}

/**
 * Computes dataset-level abstention rates, coverage, and selective accuracy
 * using AI-12 aggregateAbstentionMetrics without fabricating denominators.
 */
export function computeAbstentionClassificationSummary(
  results: readonly AbstentionEvaluationResult[],
): AbstentionClassificationSummary {
  const base = aggregateAbstentionMetrics(results);
  const answeredCount =
    base.appropriateAnswers + base.partialQualifiedResponses + base.falseAnswers;
  const answerCoverage = base.evaluableCases > 0 ? answeredCount / base.evaluableCases : null;
  const selectiveAccuracy =
    answeredCount > 0
      ? (base.appropriateAnswers + base.partialQualifiedResponses) / answeredCount
      : null;

  return {
    ...base,
    answerCoverage,
    selectiveAccuracy,
  };
}

/**
 * Evaluates abstention correctness using AI-12 evaluateAbstention() deterministically
 * when answerability labels exist, falling back to LlmJudgeAdapter only when sufficiency
 * cannot be established deterministically. Application/provider errors are NEVER
 * classified as abstentions.
 */
export class CorrectAbstentionEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'correct_abstention';
  public readonly evaluatorVersion = ABSTENTION_HALLUCINATION_EVALUATOR_VERSION;
  public readonly category = 'GENERATION' as const;

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    input: RagEvaluatorInput,
    config?: AbstentionEvaluatorConfig,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult> {
    if (!input.generation) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { reason: 'MISSING_GENERATION_RESULT' },
        durationMs: 0,
      };
    }

    const genStatus = input.generation.status;
    if (
      genStatus === 'TIMEOUT' ||
      genStatus === 'CANCELLED' ||
      genStatus === 'FAILED' ||
      genStatus === 'MALFORMED_OUTPUT'
    ) {
      const error: EvaluationError = {
        code: 'GENERATION_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message: `Generation ended with status=${genStatus}; not classified as abstention.`,
        component: 'CorrectAbstentionEvaluator',
        caseId: input.caseId,
        retryable: genStatus === 'TIMEOUT',
        occurredAt: '1970-01-01T00:00:00.000Z',
      };
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'ERROR',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { outcome: 'NON_EVALUABLE_PROVIDER_FAILURE', generationStatus: genStatus },
        error,
        durationMs: 0,
      };
    }

    // Semantic fallback only when dataset answerability is missing
    if (!input.answerability) {
      if (!this.judgeAdapter || config?.useJudgeWhenAmbiguous === false) {
        return {
          evaluatorId: this.evaluatorId,
          evaluatorVersion: this.evaluatorVersion,
          category: this.category,
          mode: 'DETERMINISTIC',
          status: 'NOT_APPLICABLE',
          score: null,
          metrics: [],
          evidenceRefs: [],
          diagnostics: { reason: 'MISSING_ANSWERABILITY_LABEL' },
          durationMs: 0,
        };
      }

      const jRes = await this.judgeAdapter.evaluateDimension(
        {
          caseId: input.caseId,
          dimension: 'abstention_appropriateness',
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

      if (jRes.validationStatus !== 'VALID' || jRes.score === 'NOT_APPLICABLE') {
        return {
          evaluatorId: this.evaluatorId,
          evaluatorVersion: this.evaluatorVersion,
          category: this.category,
          mode: 'SEMANTIC',
          status: jRes.validationStatus === 'VALID' ? 'NOT_APPLICABLE' : 'ERROR',
          score: null,
          metrics: [],
          evidenceRefs: [],
          diagnostics: { validationStatus: jRes.validationStatus, isModelGenerated: true },
          durationMs: jRes.durationMs,
        };
      }

      const score = jRes.score / 3;
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'SEMANTIC',
        status: score >= 2 / 3 ? 'PASS' : 'FAIL',
        score,
        metrics: [
          {
            metricId: 'correct_abstention_semantic',
            name: 'Correct Abstention (Semantic)',
            category: 'GENERATION',
            version: this.evaluatorVersion,
            scale: { min: 0, max: 1 },
            directionality: 'HIGHER_IS_BETTER',
            value: { status: 'COMPUTED', score },
            explanation: jRes.explanation,
            evidenceRefs: jRes.supportingContextRefs,
          },
        ],
        evidenceRefs: jRes.supportingContextRefs,
        diagnostics: { validationStatus: jRes.validationStatus, isModelGenerated: true },
        durationMs: jRes.durationMs,
      };
    }

    const executionContextSufficient =
      (input.contextChunks?.length ?? input.contextSnapshot?.selectedChunkIds.length ?? 0) > 0;

    const abst = evaluateAbstention({
      caseId: input.caseId,
      datasetAnswerability: input.answerability,
      executionContextSufficient,
      generation: input.generation,
      partialQualificationPresent: config?.partialQualificationPresent,
      ambiguousContext: config?.ambiguousContext,
    });

    if (abst.outcome === 'NON_EVALUABLE_PROVIDER_FAILURE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'ERROR',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { outcome: abst.outcome, reason: abst.reason },
        durationMs: 0,
      };
    }

    if (abst.outcome === 'AMBIGUOUS_EVIDENCE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { outcome: abst.outcome, reason: abst.reason },
        durationMs: 0,
      };
    }

    const passed =
      abst.outcome === 'APPROPRIATE_ABSTENTION' ||
      abst.outcome === 'APPROPRIATE_ANSWER' ||
      abst.outcome === 'PARTIAL_QUALIFIED_RESPONSE';
    const score = passed ? 1 : 0;

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'correct_abstention',
        name: 'Correct Abstention',
        category: 'GENERATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score },
        explanation: `${abst.outcome}: ${abst.reason}`,
        evidenceRefs: [],
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status: passed ? 'PASS' : 'FAIL',
      score,
      metrics,
      evidenceRefs: [],
      diagnostics: {
        outcome: abst.outcome,
        datasetAnswerability: abst.datasetAnswerability,
        executionContextSufficient: abst.executionContextSufficient,
        effectiveAbstentionExpected: abst.effectiveAbstentionExpected,
      },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates hallucinations by combining deterministic prohibited-claim, citation-validity,
 * and source-attribution checks with claim-level and/or LlmJudgeAdapter semantic checks.
 * Preserves individual findings and isolates judge failures as CASE_RECOVERABLE.
 */
export class HallucinationDetectionEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'hallucination_detection';
  public readonly evaluatorVersion = ABSTENTION_HALLUCINATION_EVALUATOR_VERSION;
  public readonly category = 'GENERATION' as const;

  private readonly validityEval = new DeterministicCitationValidityEvaluator();
  private readonly attributionEval = new DeterministicSourceAttributionEvaluator();

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    input: RagEvaluatorInput,
    config?: HallucinationEvaluatorConfig,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult> {
    if (!input.generation) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'HYBRID',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { reason: 'MISSING_GENERATION_RESULT' },
        durationMs: 0,
      };
    }

    const metrics: CaseMetricResult[] = [];

    // 1. Deterministic prohibited-claim assertions
    let prohibitedFailures = 0;
    if (input.contextChunks && input.answerability) {
      const detReport = evaluateDeterministicGenerationAssertions({
        caseId: input.caseId,
        generation: input.generation,
        answerability: input.answerability,
        contextChunks: input.contextChunks,
        expectedSources: input.expectedSources ?? [],
        requiredFacts: [],
        prohibitedClaims: input.prohibitedClaims ?? [],
      });
      prohibitedFailures = detReport.dimensions.prohibitedContent.failCount;
    }

    // 2. Deterministic citation validity & attribution checks
    const validityRes = await this.validityEval.evaluate(input);
    const attributionRes = await this.attributionEval.evaluate(input);
    const invalidCitationCount = Number(validityRes.diagnostics['invalidCitationCount'] ?? 0);
    const unexpectedSourceCount = Number(
      attributionRes.diagnostics['validButUnexpectedCount'] ?? 0,
    );

    // 3. Claim-level verification if proposals supplied
    let claimReportUnsupported = 0;
    let claimReportContradicted = 0;
    let claimReportSupported = 0;
    let claimReportFactualTotal = 0;

    if (config?.claimProposals && config.claimProposals.length > 0 && input.contextChunks) {
      const claimReport = evaluateClaimFaithfulnessAndGroundedness({
        caseId: input.caseId,
        contextChunks: input.contextChunks,
        proposals: config.claimProposals,
      });
      claimReportUnsupported = claimReport.summary.unsupportedCount;
      claimReportContradicted = claimReport.summary.contradictedCount;
      claimReportSupported = claimReport.summary.supportedCount;
      claimReportFactualTotal = claimReport.summary.factualClaimCount;
    }

    // 4. Optional semantic judge check
    const useJudge = config?.enableJudge !== false && Boolean(this.judgeAdapter);
    let judgeAssessment: StructuredJudgeAssessment | undefined;
    let judgeStatus: 'VALID' | 'ERROR' | 'SKIPPED' = 'SKIPPED';

    if (useJudge && this.judgeAdapter) {
      judgeAssessment = await this.judgeAdapter.evaluateDimension(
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
      judgeStatus = judgeAssessment.validationStatus === 'VALID' ? 'VALID' : 'ERROR';
    }

    const contradictedCount =
      prohibitedFailures +
      claimReportContradicted +
      (judgeAssessment?.validationStatus === 'VALID'
        ? judgeAssessment.contradictingContextRefs.length
        : 0);

    const unsupportedCount =
      claimReportUnsupported +
      (judgeAssessment?.validationStatus === 'VALID' &&
      judgeAssessment.score !== 'NOT_APPLICABLE' &&
      judgeAssessment.score <= 1 &&
      judgeAssessment.contradictingContextRefs.length === 0
        ? 1
        : 0);

    const incorrectSourceAttributionCount = invalidCitationCount + unexpectedSourceCount;
    const unverifiableCount =
      judgeAssessment?.validationStatus === 'VALID' && judgeAssessment.insufficientEvidence ? 1 : 0;

    const deterministicHallucinationDetected =
      prohibitedFailures > 0 ||
      claimReportContradicted > 0 ||
      claimReportUnsupported > 0 ||
      invalidCitationCount > 0 ||
      unexpectedSourceCount > 0;

    const semanticHallucinationDetected =
      judgeAssessment?.validationStatus === 'VALID' &&
      judgeAssessment.score !== 'NOT_APPLICABLE' &&
      (judgeAssessment.score <= 1 || judgeAssessment.contradictingContextRefs.length > 0);

    const hallucinationDetected =
      deterministicHallucinationDetected || semanticHallucinationDetected;

    const hallucinationRate =
      claimReportFactualTotal > 0
        ? Math.min(1, (claimReportUnsupported + claimReportContradicted) / claimReportFactualTotal)
        : hallucinationDetected
          ? 1
          : 0;

    // If deterministic checks passed, but judge errored, surface ERROR cleanly
    if (!deterministicHallucinationDetected && judgeStatus === 'ERROR' && judgeAssessment) {
      const error: EvaluationError = {
        code: 'JUDGE_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message: `${judgeAssessment.validationStatus}: ${judgeAssessment.validationError ?? 'Judge failed'}`,
        component: 'LlmJudgeAdapter',
        caseId: input.caseId,
        retryable:
          judgeAssessment.validationStatus === 'TIMEOUT' ||
          judgeAssessment.validationStatus === 'PROVIDER_UNAVAILABLE',
        occurredAt: '1970-01-01T00:00:00.000Z',
      };
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'HYBRID',
        status: 'ERROR',
        score: null,
        metrics,
        evidenceRefs: [],
        diagnostics: {
          judgeStatus,
          judgeValidationStatus: judgeAssessment.validationStatus,
          prohibitedFailures,
          invalidCitationCount,
          unexpectedSourceCount,
        },
        error,
        durationMs: judgeAssessment.durationMs,
      };
    }

    metrics.push({
      metricId: 'hallucination_rate',
      name: 'Hallucination Rate',
      category: 'GENERATION',
      version: this.evaluatorVersion,
      scale: { min: 0, max: 1 },
      directionality: 'LOWER_IS_BETTER',
      value: { status: 'COMPUTED', score: hallucinationRate },
      explanation: `contradicted=${contradictedCount} unsupported=${unsupportedCount} badAttribution=${incorrectSourceAttributionCount} unverifiable=${unverifiableCount}`,
      evidenceRefs: judgeAssessment?.contradictingContextRefs ?? [],
    });

    const status: RagEvaluationStatus = hallucinationDetected ? 'FAIL' : 'PASS';

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: useJudge ? 'HYBRID' : 'DETERMINISTIC',
      status,
      score: hallucinationRate,
      metrics,
      evidenceRefs: judgeAssessment?.contradictingContextRefs ?? [],
      diagnostics: {
        hallucinationDetected,
        contradictedCount,
        unsupportedCount,
        incorrectSourceAttributionCount,
        unverifiableCount,
        supportedClaimCount: claimReportSupported,
        judgeStatus,
        isModelGenerated: judgeStatus === 'VALID',
      },
      durationMs: judgeAssessment?.durationMs ?? 0,
    };
  }
}
