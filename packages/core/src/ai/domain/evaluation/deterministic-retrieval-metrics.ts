import {
  AggregatedMetricSummary,
  CaseMetricResult,
  EvaluationCase,
  EvaluationContextSnapshot,
  IDeterministicMetricsEngine,
  NormalizedGenerationResult,
  NormalizedRetrievalResult,
  RelevanceGrade,
} from './evaluation-contracts';

export const RETRIEVAL_METRICS_ENGINE_VERSION = '1.0.0';

export type RetrievalEvaluationLevel = 'document' | 'chunk';

export interface GradedJudgmentEntry {
  readonly id: string;
  readonly grade: RelevanceGrade;
}

export interface RetrievalMetricComputationInput {
  readonly level: RetrievalEvaluationLevel;
  readonly k: number;
  readonly retrievedIds: readonly string[];
  readonly judgments: readonly GradedJudgmentEntry[];
  readonly binaryRelevanceThreshold?: 1 | 2 | 3;
  readonly incompleteGroundTruth?: boolean;
  readonly incompleteReason?: string;
}

interface DeduplicatedRankedIds {
  readonly ids: readonly string[];
  readonly duplicateCount: number;
}

function deduplicatePreservingOrder(ids: readonly string[]): DeduplicatedRankedIds {
  const seen = new Set<string>();
  const unique: string[] = [];
  let duplicateCount = 0;

  for (const id of ids) {
    if (seen.has(id)) {
      duplicateCount++;
      continue;
    }
    seen.add(id);
    unique.push(id);
  }

  return { ids: unique, duplicateCount };
}

function isValidGrade(grade: number): grade is RelevanceGrade {
  return grade === 0 || grade === 1 || grade === 2 || grade === 3;
}

function makeFailedMetric(metricId: string, name: string, message: string): CaseMetricResult {
  return {
    metricId,
    name,
    category: 'RETRIEVAL',
    version: RETRIEVAL_METRICS_ENGINE_VERSION,
    scale: { min: 0, max: 1 },
    directionality: 'HIGHER_IS_BETTER',
    value: {
      status: 'FAILED',
      error: {
        code: 'METRIC_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message,
        component: 'DeterministicRetrievalMetricsEngine',
        retryable: false,
        occurredAt: '1970-01-01T00:00:00.000Z',
      },
    },
    evidenceRefs: [],
  };
}

function makeNotApplicableMetric(
  metricId: string,
  name: string,
  reason: string,
  explanation: string,
): CaseMetricResult {
  return {
    metricId,
    name,
    category: 'RETRIEVAL',
    version: RETRIEVAL_METRICS_ENGINE_VERSION,
    scale: { min: 0, max: 1 },
    directionality: 'HIGHER_IS_BETTER',
    value: { status: 'NOT_APPLICABLE', reason },
    explanation,
    evidenceRefs: [],
  };
}

function computeDCG(grades: readonly number[]): number {
  let dcg = 0;
  for (let i = 0; i < grades.length; i++) {
    const rel = grades[i] ?? 0;
    if (rel > 0) {
      const gain = Math.pow(2, rel) - 1;
      const discount = 1 / Math.log2(i + 2); // position = i + 1, log2(position + 1) = log2(i + 2)
      dcg += gain * discount;
    }
  }
  return dcg;
}

function computePercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  const clamped = Math.max(0, Math.min(sorted.length - 1, idx));
  return sorted[clamped] ?? 0;
}

/**
 * Pure, deterministic calculation of Precision@K, Recall@K, MRR@K, and NDCG@K
 * at a single evaluation level ('document' or 'chunk').
 */
export function computeRetrievalMetricsAtK(
  input: RetrievalMetricComputationInput,
): readonly CaseMetricResult[] {
  const levelPrefix = input.level === 'document' ? 'doc' : 'chunk';
  const threshold = input.binaryRelevanceThreshold ?? 2;
  const k = input.k;

  const metricDefs = [
    { id: `${levelPrefix}_precision_at_${k}`, name: `${input.level} Precision@${k}` },
    { id: `${levelPrefix}_recall_at_${k}`, name: `${input.level} Recall@${k}` },
    { id: `${levelPrefix}_mrr_at_${k}`, name: `${input.level} MRR@${k}` },
    { id: `${levelPrefix}_ndcg_at_${k}`, name: `${input.level} NDCG@${k}` },
  ] as const;

  if (!Number.isInteger(k) || k <= 0) {
    return metricDefs.map((m) =>
      makeFailedMetric(
        m.id,
        m.name,
        `Invalid K value: ${String(k)}. K must be a positive integer.`,
      ),
    );
  }

  for (const j of input.judgments) {
    if (!isValidGrade(j.grade)) {
      return metricDefs.map((m) =>
        makeFailedMetric(
          m.id,
          m.name,
          `Invalid relevance grade ${String(j.grade)} for id '${j.id}'. Allowed values: 0, 1, 2, 3.`,
        ),
      );
    }
  }

  if (input.incompleteGroundTruth) {
    const reason = input.incompleteReason ?? 'INCOMPLETE_GROUND_TRUTH';
    return metricDefs.map((m) =>
      makeNotApplicableMetric(
        m.id,
        m.name,
        reason,
        `level=${input.level} k=${k} threshold=${threshold} excluded=incomplete_ground_truth`,
      ),
    );
  }

  const gradeById = new Map<string, RelevanceGrade>();
  for (const j of input.judgments) {
    const prev = gradeById.get(j.id);
    if (prev === undefined || j.grade > prev) {
      gradeById.set(j.id, j.grade);
    }
  }

  const { ids: dedupIds, duplicateCount } = deduplicatePreservingOrder(input.retrievedIds);
  const topKIds = dedupIds.slice(0, k);

  const binaryRelevantSet = new Set<string>();
  const positiveIdealGrades: number[] = [];

  for (const [id, grade] of gradeById.entries()) {
    if (grade >= threshold) {
      binaryRelevantSet.add(id);
    }
    if (grade > 0) {
      positiveIdealGrades.push(grade);
    }
  }

  let binaryHitsInTopK = 0;
  let firstRelevantRank = 0;
  let unjudgedInTopK = 0;
  const retrievedGradesInTopK: number[] = [];

  for (let i = 0; i < topKIds.length; i++) {
    const id = topKIds[i]!;
    const grade = gradeById.get(id);
    if (grade === undefined) {
      unjudgedInTopK++;
      retrievedGradesInTopK.push(0);
    } else {
      retrievedGradesInTopK.push(grade);
      if (grade >= threshold) {
        binaryHitsInTopK++;
        if (firstRelevantRank === 0) {
          firstRelevantRank = i + 1;
        }
      }
    }
  }

  const metaNote = `level=${input.level} k=${k} threshold=${threshold} relevantSetSize=${binaryRelevantSet.size} resultSetSize=${dedupIds.length} duplicatesRemoved=${duplicateCount} unjudgedInTopK=${unjudgedInTopK}`;
  const evidenceRefs = topKIds.filter((id) => binaryRelevantSet.has(id));

  // Binary metrics: Precision@K, Recall@K, MRR@K
  let precisionResult: CaseMetricResult;
  let recallResult: CaseMetricResult;
  let mrrResult: CaseMetricResult;

  if (binaryRelevantSet.size === 0) {
    precisionResult = makeNotApplicableMetric(
      metricDefs[0].id,
      metricDefs[0].name,
      'NO_RELEVANT_GROUND_TRUTH',
      metaNote,
    );
    recallResult = makeNotApplicableMetric(
      metricDefs[1].id,
      metricDefs[1].name,
      'NO_RELEVANT_GROUND_TRUTH',
      metaNote,
    );
    mrrResult = makeNotApplicableMetric(
      metricDefs[2].id,
      metricDefs[2].name,
      'NO_RELEVANT_GROUND_TRUTH',
      metaNote,
    );
  } else {
    // Fixed denominator K even when fewer than K results are returned
    const precisionScore = binaryHitsInTopK / k;
    const recallScore = binaryHitsInTopK / binaryRelevantSet.size;
    const mrrScore = firstRelevantRank > 0 ? 1 / firstRelevantRank : 0;

    precisionResult = {
      metricId: metricDefs[0].id,
      name: metricDefs[0].name,
      category: 'RETRIEVAL',
      version: RETRIEVAL_METRICS_ENGINE_VERSION,
      scale: { min: 0, max: 1 },
      directionality: 'HIGHER_IS_BETTER',
      value: { status: 'COMPUTED', score: precisionScore },
      explanation: metaNote,
      evidenceRefs,
    };
    recallResult = {
      metricId: metricDefs[1].id,
      name: metricDefs[1].name,
      category: 'RETRIEVAL',
      version: RETRIEVAL_METRICS_ENGINE_VERSION,
      scale: { min: 0, max: 1 },
      directionality: 'HIGHER_IS_BETTER',
      value: { status: 'COMPUTED', score: recallScore },
      explanation: metaNote,
      evidenceRefs,
    };
    mrrResult = {
      metricId: metricDefs[2].id,
      name: metricDefs[2].name,
      category: 'RETRIEVAL',
      version: RETRIEVAL_METRICS_ENGINE_VERSION,
      scale: { min: 0, max: 1 },
      directionality: 'HIGHER_IS_BETTER',
      value: { status: 'COMPUTED', score: mrrScore },
      explanation: metaNote,
      evidenceRefs: firstRelevantRank > 0 ? [topKIds[firstRelevantRank - 1]!] : [],
    };
  }

  // Graded metric: NDCG@K
  let ndcgResult: CaseMetricResult;
  const sortedIdeal = [...positiveIdealGrades].sort((a, b) => b - a).slice(0, k);
  const idcg = computeDCG(sortedIdeal);

  if (idcg === 0) {
    ndcgResult = makeNotApplicableMetric(
      metricDefs[3].id,
      metricDefs[3].name,
      'ZERO_IDCG_NO_POSITIVE_RELEVANCE',
      metaNote,
    );
  } else {
    const dcg = computeDCG(retrievedGradesInTopK);
    const ndcgScore = Math.min(1, dcg / idcg);
    ndcgResult = {
      metricId: metricDefs[3].id,
      name: metricDefs[3].name,
      category: 'RETRIEVAL',
      version: RETRIEVAL_METRICS_ENGINE_VERSION,
      scale: { min: 0, max: 1 },
      directionality: 'HIGHER_IS_BETTER',
      value: { status: 'COMPUTED', score: ndcgScore },
      explanation: `${metaNote} dcg=${dcg.toFixed(6)} idcg=${idcg.toFixed(6)}`,
      evidenceRefs: topKIds.filter((id) => (gradeById.get(id) ?? 0) > 0),
    };
  }

  return [precisionResult, recallResult, mrrResult, ndcgResult];
}

/**
 * Aggregates CaseMetricResult[] by metricId strictly over COMPUTED values.
 * NOT_APPLICABLE and FAILED results are counted separately and never converted to 0.
 */
export function aggregateRetrievalMetrics(
  results: readonly CaseMetricResult[],
): readonly AggregatedMetricSummary[] {
  const grouped = new Map<
    string,
    {
      name: string;
      category: CaseMetricResult['category'];
      directionality: CaseMetricResult['directionality'];
      scores: number[];
      notApplicableCount: number;
      failedCount: number;
    }
  >();

  for (const r of results) {
    let entry = grouped.get(r.metricId);
    if (!entry) {
      entry = {
        name: r.name,
        category: r.category,
        directionality: r.directionality,
        scores: [],
        notApplicableCount: 0,
        failedCount: 0,
      };
      grouped.set(r.metricId, entry);
    }

    if (r.value.status === 'COMPUTED') {
      entry.scores.push(r.value.score);
    } else if (r.value.status === 'NOT_APPLICABLE') {
      entry.notApplicableCount++;
    } else {
      entry.failedCount++;
    }
  }

  const summaries: AggregatedMetricSummary[] = [];
  for (const [metricId, entry] of grouped.entries()) {
    const sorted = [...entry.scores].sort((a, b) => a - b);
    const computedCount = sorted.length;
    const mean = computedCount > 0 ? sorted.reduce((acc, v) => acc + v, 0) / computedCount : null;

    summaries.push({
      metricId,
      name: entry.name,
      category: entry.category,
      directionality: entry.directionality,
      computedCount,
      notApplicableCount: entry.notApplicableCount,
      failedCount: entry.failedCount,
      mean,
      min: computedCount > 0 ? (sorted[0] ?? null) : null,
      max: computedCount > 0 ? (sorted[computedCount - 1] ?? null) : null,
      p50: computedCount > 0 ? computePercentile(sorted, 50) : null,
      p95: computedCount > 0 ? computePercentile(sorted, 95) : null,
    });
  }

  return summaries;
}

/**
 * Deterministic implementation of IDeterministicMetricsEngine for retrieval evaluation.
 */
export class DeterministicRetrievalMetricsEngine implements IDeterministicMetricsEngine {
  constructor(
    private readonly options: {
      readonly kValues?: readonly number[];
      readonly binaryRelevanceThreshold?: 1 | 2 | 3;
    } = {},
  ) {}

  public computeCaseMetrics(params: {
    readonly evalCase: EvaluationCase;
    readonly retrieval?: NormalizedRetrievalResult;
    readonly context?: EvaluationContextSnapshot;
    readonly generation?: NormalizedGenerationResult;
  }): readonly CaseMetricResult[] {
    if (!params.retrieval || params.evalCase.evaluationType === 'generation') {
      return [];
    }

    const kValues = this.options.kValues ?? [5];
    const threshold = this.options.binaryRelevanceThreshold ?? 2;
    const chunkJudgments: GradedJudgmentEntry[] =
      params.evalCase.retrievalGroundTruth.judgments.map((j) => ({
        id: j.chunkKey,
        grade: j.grade,
      }));
    const retrievedChunkIds = params.retrieval.chunks.map((c) => c.chunkId);

    const results: CaseMetricResult[] = [];
    for (const k of kValues) {
      results.push(
        ...computeRetrievalMetricsAtK({
          level: 'chunk',
          k,
          retrievedIds: retrievedChunkIds,
          judgments: chunkJudgments,
          binaryRelevanceThreshold: threshold,
        }),
      );
    }
    return results;
  }

  public aggregateMetrics(
    results: readonly CaseMetricResult[],
  ): readonly AggregatedMetricSummary[] {
    return aggregateRetrievalMetrics(results);
  }
}
