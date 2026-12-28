import { CaseMetricResult, EvaluationError, RelevanceGrade } from './evaluation-contracts';
import {
  computeRetrievalMetricsAtK,
  GradedJudgmentEntry,
  RETRIEVAL_METRICS_ENGINE_VERSION,
} from './deterministic-retrieval-metrics';
import {
  IRagEvaluator,
  RagEvaluationStatus,
  RagEvaluatorInput,
  RagEvaluatorResult,
} from './rag-evaluator.contracts';

export const DETERMINISTIC_CONTEXT_PRECISION_VERSION = '1.0.0';
export const DETERMINISTIC_CONTEXT_RELEVANCE_VERSION = '1.0.0';

export interface DeterministicRetrievalEvaluatorConfig {
  readonly k?: number;
  readonly level?: 'chunk' | 'document';
  readonly binaryRelevanceThreshold?: 1 | 2 | 3;
  readonly passThreshold?: number;
}

export interface DeterministicContextEvaluatorConfig {
  readonly binaryRelevanceThreshold?: 1 | 2 | 3;
  readonly passThreshold?: number;
}

function isValidGrade(grade: number): grade is RelevanceGrade {
  return grade === 0 || grade === 1 || grade === 2 || grade === 3;
}

function deduplicateOrder(ids: readonly string[]): {
  readonly unique: readonly string[];
  readonly duplicatesRemoved: number;
} {
  const seen = new Set<string>();
  const unique: string[] = [];
  let duplicatesRemoved = 0;
  for (const id of ids) {
    if (seen.has(id)) {
      duplicatesRemoved++;
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return { unique, duplicatesRemoved };
}

function buildJudgmentMap(
  judgments: readonly GradedJudgmentEntry[],
  threshold: 1 | 2 | 3,
):
  | {
      readonly ok: true;
      readonly gradeById: Map<string, RelevanceGrade>;
      readonly binaryRelevantSet: Set<string>;
    }
  | { readonly ok: false; readonly errorMessage: string } {
  const gradeById = new Map<string, RelevanceGrade>();
  for (const j of judgments) {
    if (!isValidGrade(j.grade)) {
      return {
        ok: false,
        errorMessage: `Invalid relevance grade ${String(j.grade)} for id '${j.id}'. Allowed values: 0, 1, 2, 3.`,
      };
    }
    const prev = gradeById.get(j.id);
    if (prev === undefined || j.grade > prev) {
      gradeById.set(j.id, j.grade);
    }
  }
  const binaryRelevantSet = new Set<string>();
  for (const [id, grade] of gradeById.entries()) {
    if (grade >= threshold) {
      binaryRelevantSet.add(id);
    }
  }
  return { ok: true, gradeById, binaryRelevantSet };
}

function makeEvaluatorError(component: string, caseId: string, message: string): EvaluationError {
  return {
    code: 'METRIC_FAILURE',
    scope: 'CASE_RECOVERABLE',
    message,
    component,
    caseId,
    retryable: false,
    occurredAt: '1970-01-01T00:00:00.000Z',
  };
}

function countOmittedMetadata(input: RagEvaluatorInput): number {
  if (!input.contextChunks) return 0;
  return input.contextChunks.filter((c) => !c.documentTitle.trim() || !c.documentKey.trim()).length;
}

/**
 * Wraps AI-12's canonical computeRetrievalMetricsAtK (Precision@K, Recall@K, MRR@K, NDCG@K)
 * into the AI-15.9 IRagEvaluator contract without duplicating or altering AI-12 formulas.
 */
export class DeterministicRetrievalMetricsEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_retrieval_metrics';
  public readonly evaluatorVersion = RETRIEVAL_METRICS_ENGINE_VERSION;
  public readonly category = 'RETRIEVAL' as const;

  public async evaluate(
    input: RagEvaluatorInput,
    config?: DeterministicRetrievalEvaluatorConfig,
  ): Promise<RagEvaluatorResult> {
    const level = config?.level ?? 'chunk';
    const k = config?.k ?? 5;
    const threshold = config?.binaryRelevanceThreshold ?? 2;
    const judgments = level === 'document' ? input.documentJudgments : input.retrievalJudgments;

    if (!input.retrieval || !judgments) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {
          reason: !input.retrieval ? 'MISSING_RETRIEVAL_RESULT' : 'MISSING_JUDGMENTS',
          level,
          k,
        },
        durationMs: 0,
      };
    }

    const retrievedIds =
      level === 'document'
        ? input.retrieval.chunks.map((c) => c.documentId)
        : input.retrieval.chunks.map((c) => c.chunkId);

    const metrics = computeRetrievalMetricsAtK({
      level,
      k,
      retrievedIds,
      judgments,
      binaryRelevanceThreshold: threshold,
    });

    const failedMetric = metrics.find((m) => m.value.status === 'FAILED');
    if (failedMetric && failedMetric.value.status === 'FAILED') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'ERROR',
        score: null,
        metrics,
        evidenceRefs: [],
        diagnostics: { level, k, threshold },
        error: failedMetric.value.error,
        durationMs: 0,
      };
    }

    const computedScores = metrics
      .map((m) => (m.value.status === 'COMPUTED' ? m.value.score : null))
      .filter((s): s is number => s !== null);

    if (computedScores.length === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics,
        evidenceRefs: [],
        diagnostics: { level, k, threshold, reason: 'NO_RELEVANT_GROUND_TRUTH' },
        durationMs: 0,
      };
    }

    const ndcgMetric = metrics.find((m) => m.metricId.includes('_ndcg_at_'));
    const primaryScore =
      ndcgMetric && ndcgMetric.value.status === 'COMPUTED'
        ? ndcgMetric.value.score
        : (computedScores[0] ?? 0);

    const passThreshold = config?.passThreshold;
    const status: RagEvaluationStatus =
      passThreshold !== undefined && primaryScore < passThreshold ? 'FAIL' : 'PASS';

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status,
      score: primaryScore,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: Array.from(new Set(metrics.flatMap((m) => m.evidenceRefs))),
      diagnostics: { level, k, threshold, retrievedCount: retrievedIds.length },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates deterministic Context Precision over EvaluationContextSnapshot.selectedChunkIds.
 * Distinct from Precision@K: operates on the constructed prompt evidence window (post-budget)
 * using rank-weighted precision, contamination rate, and budget-truncation loss.
 */
export class DeterministicContextPrecisionEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_context_precision';
  public readonly evaluatorVersion = DETERMINISTIC_CONTEXT_PRECISION_VERSION;
  public readonly category = 'RETRIEVAL' as const;

  public async evaluate(
    input: RagEvaluatorInput,
    config?: DeterministicContextEvaluatorConfig,
  ): Promise<RagEvaluatorResult> {
    const threshold = config?.binaryRelevanceThreshold ?? 2;

    if (!input.contextSnapshot || !input.retrievalJudgments) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {
          reason: !input.contextSnapshot ? 'MISSING_CONTEXT_SNAPSHOT' : 'MISSING_JUDGMENTS',
        },
        durationMs: 0,
      };
    }

    const parsed = buildJudgmentMap(input.retrievalJudgments, threshold);
    if (!parsed.ok) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'ERROR',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { threshold },
        error: makeEvaluatorError(
          'DeterministicContextPrecisionEvaluator',
          input.caseId,
          parsed.errorMessage,
        ),
        durationMs: 0,
      };
    }

    if (parsed.binaryRelevantSet.size === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [
          {
            metricId: 'context_precision_weighted',
            name: 'Weighted Context Precision',
            category: 'CONTEXT',
            version: this.evaluatorVersion,
            scale: { min: 0, max: 1 },
            directionality: 'HIGHER_IS_BETTER',
            value: { status: 'NOT_APPLICABLE', reason: 'NO_RELEVANT_GROUND_TRUTH' },
            evidenceRefs: [],
          },
        ],
        evidenceRefs: [],
        diagnostics: { threshold, relevantSetSize: 0 },
        durationMs: 0,
      };
    }

    const { unique: selectedUnique, duplicatesRemoved } = deduplicateOrder(
      input.contextSnapshot.selectedChunkIds,
    );
    const { unique: excludedUnique } = deduplicateOrder(input.contextSnapshot.excludedChunkIds);

    let hits = 0;
    let precisionSum = 0;
    let unjudgedCount = 0;
    const relevantIncluded: string[] = [];

    for (let i = 0; i < selectedUnique.length; i++) {
      const id = selectedUnique[i]!;
      const grade = parsed.gradeById.get(id);
      if (grade === undefined) {
        unjudgedCount++;
      } else if (grade >= threshold) {
        hits++;
        precisionSum += hits / (i + 1);
        relevantIncluded.push(id);
      }
    }

    const weightedContextPrecision = hits > 0 ? precisionSum / hits : 0;
    const contaminationRate =
      selectedUnique.length > 0 ? (selectedUnique.length - hits) / selectedUnique.length : 0;
    const truncatedRelevant = excludedUnique.filter((id) => parsed.binaryRelevantSet.has(id));
    const truncationLossRate = truncatedRelevant.length / parsed.binaryRelevantSet.size;
    const metadataOmittedCount = countOmittedMetadata(input);

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'context_precision_weighted',
        name: 'Weighted Context Precision',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: weightedContextPrecision },
        explanation: `selected=${selectedUnique.length} hits=${hits} duplicatesRemoved=${duplicatesRemoved} unjudged=${unjudgedCount}`,
        evidenceRefs: relevantIncluded,
      },
      {
        metricId: 'context_contamination_rate',
        name: 'Context Contamination Rate',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'LOWER_IS_BETTER',
        value: { status: 'COMPUTED', score: contaminationRate },
        evidenceRefs: selectedUnique.filter((id) => !parsed.binaryRelevantSet.has(id)),
      },
      {
        metricId: 'context_truncation_loss_rate',
        name: 'Context Truncation Loss Rate',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'LOWER_IS_BETTER',
        value: { status: 'COMPUTED', score: truncationLossRate },
        evidenceRefs: truncatedRelevant,
      },
    ];

    const passThreshold = config?.passThreshold;
    const status: RagEvaluationStatus =
      selectedUnique.length === 0 ||
      (passThreshold !== undefined && weightedContextPrecision < passThreshold)
        ? 'FAIL'
        : 'PASS';

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status,
      score: weightedContextPrecision,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: relevantIncluded,
      diagnostics: {
        selectedCount: selectedUnique.length,
        duplicatesRemoved,
        relevantHits: hits,
        unjudgedCount,
        truncatedRelevantCount: truncatedRelevant.length,
        metadataOmittedCount,
      },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates deterministic Context Relevance using ground-truth chunk relevance labels
 * over EvaluationContextSnapshot.selectedChunkIds. Semantic answer sufficiency remains
 * separate in LlmJudgeAdapter / evaluateContextRelevance.
 */
export class DeterministicContextRelevanceEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_context_relevance';
  public readonly evaluatorVersion = DETERMINISTIC_CONTEXT_RELEVANCE_VERSION;
  public readonly category = 'RETRIEVAL' as const;

  public async evaluate(
    input: RagEvaluatorInput,
    config?: DeterministicContextEvaluatorConfig,
  ): Promise<RagEvaluatorResult> {
    const threshold = config?.binaryRelevanceThreshold ?? 2;

    if (!input.contextSnapshot || !input.retrievalJudgments) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'SKIPPED',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: {
          reason: !input.contextSnapshot ? 'MISSING_CONTEXT_SNAPSHOT' : 'MISSING_JUDGMENTS',
        },
        durationMs: 0,
      };
    }

    const parsed = buildJudgmentMap(input.retrievalJudgments, threshold);
    if (!parsed.ok) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'ERROR',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { threshold },
        error: makeEvaluatorError(
          'DeterministicContextRelevanceEvaluator',
          input.caseId,
          parsed.errorMessage,
        ),
        durationMs: 0,
      };
    }

    if (parsed.binaryRelevantSet.size === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [
          {
            metricId: 'context_ground_truth_coverage',
            name: 'Context Ground-Truth Coverage',
            category: 'CONTEXT',
            version: this.evaluatorVersion,
            scale: { min: 0, max: 1 },
            directionality: 'HIGHER_IS_BETTER',
            value: { status: 'NOT_APPLICABLE', reason: 'NO_RELEVANT_GROUND_TRUTH' },
            evidenceRefs: [],
          },
        ],
        evidenceRefs: [],
        diagnostics: { threshold, relevantSetSize: 0 },
        durationMs: 0,
      };
    }

    const { unique: selectedUnique, duplicatesRemoved } = deduplicateOrder(
      input.contextSnapshot.selectedChunkIds,
    );

    let relevantIncludedCount = 0;
    let maxGrade = 0;
    let unlabeledCount = 0;
    const relevantIncluded: string[] = [];

    for (const id of selectedUnique) {
      const grade = parsed.gradeById.get(id);
      if (grade === undefined) {
        unlabeledCount++;
      } else {
        if (grade > maxGrade) maxGrade = grade;
        if (grade >= threshold) {
          relevantIncludedCount++;
          relevantIncluded.push(id);
        }
      }
    }

    const coverage = relevantIncludedCount / parsed.binaryRelevantSet.size;
    const normalizedMaxGrade = maxGrade / 3;
    const unlabeledRatio = selectedUnique.length > 0 ? unlabeledCount / selectedUnique.length : 0;
    const missingExpectedCount = parsed.binaryRelevantSet.size - relevantIncludedCount;

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'context_ground_truth_coverage',
        name: 'Context Ground-Truth Coverage',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: coverage },
        explanation: `relevantIncluded=${relevantIncludedCount}/${parsed.binaryRelevantSet.size} unlabeled=${unlabeledCount}`,
        evidenceRefs: relevantIncluded,
      },
      {
        metricId: 'context_max_relevance_grade',
        name: 'Context Max Relevance Grade (Normalized)',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: normalizedMaxGrade },
        evidenceRefs: relevantIncluded,
      },
      {
        metricId: 'context_unlabeled_ratio',
        name: 'Context Unlabeled Ratio',
        category: 'CONTEXT',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'LOWER_IS_BETTER',
        value: { status: 'COMPUTED', score: unlabeledRatio },
        evidenceRefs: [],
      },
    ];

    const passThreshold = config?.passThreshold;
    const status: RagEvaluationStatus =
      selectedUnique.length === 0 || (passThreshold !== undefined && coverage < passThreshold)
        ? 'FAIL'
        : 'PASS';

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status,
      score: coverage,
      passedThreshold: passThreshold,
      metrics,
      evidenceRefs: relevantIncluded,
      diagnostics: {
        selectedCount: selectedUnique.length,
        duplicatesRemoved,
        relevantIncludedCount,
        missingExpectedCount,
        unlabeledCount,
        maxGrade,
      },
      durationMs: 0,
    };
  }
}
