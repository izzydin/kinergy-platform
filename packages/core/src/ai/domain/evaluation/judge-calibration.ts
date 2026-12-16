export const JUDGE_CALIBRATION_VERSION = '1.0.0';

export type HumanReviewScore =
  0 | 1 | 2 | 3 | 'INSUFFICIENT_EVIDENCE' | 'AMBIGUOUS' | 'NOT_APPLICABLE' | 'UNABLE_TO_EVALUATE';

export type HumanReviewStatus =
  'PENDING' | 'SUBMITTED' | 'DISAGREEMENT_LOGGED' | 'ADJUDICATED' | 'REJECTED';

export type DisagreementPattern =
  | 'NONE'
  | 'JUDGE_ACCEPTED_UNSUPPORTED_CLAIM'
  | 'JUDGE_REJECTED_SUPPORTED_CLAIM'
  | 'JUDGE_OVERLOOKED_CONTRADICTION'
  | 'JUDGE_REWARDED_FLUENCY'
  | 'JUDGE_MISSED_CITATION_MISMATCH'
  | 'JUDGE_PENALIZED_VALID_ABSTENTION'
  | 'HUMAN_RUBRIC_DIVERGENCE'
  | 'AMBIGUOUS_GROUND_TRUTH'
  | 'INSUFFICIENT_CONTEXT';

export type DisagreementRootCause =
  | 'JUDGE_PROMPT'
  | 'RUBRIC'
  | 'CLAIM_EXTRACTION'
  | 'DATASET_GROUND_TRUTH'
  | 'CONTEXT_REPRESENTATION'
  | 'HUMAN_INCONSISTENCY'
  | 'EVALUATION_IMPLEMENTATION';

export interface AdjudicatedOutcome {
  readonly finalScore: HumanReviewScore;
  readonly adjudicatorRef: string;
  readonly adjudicatedAt: string;
  readonly rationale: string;
}

export interface HumanEvaluationReviewRecord {
  readonly reviewId: string;
  readonly runId: string;
  readonly caseId: string;
  readonly partition: 'dev' | 'val' | 'test';
  readonly dimension: string;
  readonly rubricVersion: string;
  readonly judgePromptVersion: string;
  readonly judgeModel: string;
  readonly automatedScore: 0 | 1 | 2 | 3 | 'NOT_APPLICABLE' | null;
  readonly blindedToJudgeScore: boolean;
  readonly status: HumanReviewStatus;
  readonly reviewerRef: string | null;
  readonly reviewedAt: string | null;
  readonly humanScore: HumanReviewScore | null;
  readonly explanation: string | null;
  readonly disagreementPattern: DisagreementPattern | null;
  readonly rootCause: DisagreementRootCause | null;
  readonly adjudicatedOutcome: AdjudicatedOutcome | null;
}

export function createPendingHumanReview(params: {
  readonly reviewId: string;
  readonly runId: string;
  readonly caseId: string;
  readonly partition: 'dev' | 'val' | 'test';
  readonly dimension: string;
  readonly rubricVersion: string;
  readonly judgePromptVersion: string;
  readonly judgeModel: string;
  readonly automatedScore: 0 | 1 | 2 | 3 | 'NOT_APPLICABLE' | null;
  readonly blindedToJudgeScore?: boolean;
  readonly forJudgeTuning?: boolean;
}): HumanEvaluationReviewRecord {
  if (params.forJudgeTuning && params.partition === 'test') {
    throw new Error('Held-out test partition cannot be used for judge tuning calibration.');
  }
  return Object.freeze({
    reviewId: params.reviewId,
    runId: params.runId,
    caseId: params.caseId,
    partition: params.partition,
    dimension: params.dimension,
    rubricVersion: params.rubricVersion,
    judgePromptVersion: params.judgePromptVersion,
    judgeModel: params.judgeModel,
    automatedScore: params.automatedScore,
    blindedToJudgeScore: params.blindedToJudgeScore ?? true,
    status: 'PENDING',
    reviewerRef: null,
    reviewedAt: null,
    humanScore: null,
    explanation: null,
    disagreementPattern: null,
    rootCause: null,
    adjudicatedOutcome: null,
  });
}

export function submitHumanReview(
  record: HumanEvaluationReviewRecord,
  submission: {
    readonly reviewerRef: string;
    readonly reviewedAt: string;
    readonly humanScore: HumanReviewScore;
    readonly explanation: string;
    readonly disagreementPattern?: DisagreementPattern;
    readonly rootCause?: DisagreementRootCause;
  },
): HumanEvaluationReviewRecord {
  if (record.status === 'ADJUDICATED' || record.status === 'REJECTED') {
    throw new Error(
      `Immutable review '${record.reviewId}' in state '${record.status}' cannot be modified.`,
    );
  }
  if (!submission.reviewerRef.trim() || submission.reviewerRef === 'pending_human_review') {
    throw new Error('Submitted human review requires an authorized non-placeholder reviewerRef.');
  }
  if (!submission.reviewedAt.trim() || !submission.explanation.trim()) {
    throw new Error('Submitted human review requires reviewedAt timestamp and explanation.');
  }

  const hasDisagreement =
    submission.disagreementPattern !== undefined && submission.disagreementPattern !== 'NONE';

  return Object.freeze({
    ...record,
    status: hasDisagreement ? 'DISAGREEMENT_LOGGED' : 'SUBMITTED',
    reviewerRef: submission.reviewerRef,
    reviewedAt: submission.reviewedAt,
    humanScore: submission.humanScore,
    explanation: submission.explanation,
    disagreementPattern: submission.disagreementPattern ?? 'NONE',
    rootCause: submission.rootCause ?? null,
  });
}

export function adjudicateHumanReview(
  record: HumanEvaluationReviewRecord,
  adjudication: AdjudicatedOutcome,
): HumanEvaluationReviewRecord {
  if (record.status !== 'SUBMITTED' && record.status !== 'DISAGREEMENT_LOGGED') {
    throw new Error(`Cannot adjudicate review '${record.reviewId}' from state '${record.status}'.`);
  }
  if (!adjudication.adjudicatorRef.trim() || !adjudication.adjudicatedAt.trim()) {
    throw new Error('Adjudication requires adjudicatorRef and adjudicatedAt.');
  }

  return Object.freeze({
    ...record,
    status: 'ADJUDICATED',
    adjudicatedOutcome: Object.freeze({ ...adjudication }),
  });
}

export interface DimensionCalibrationStats {
  readonly dimension: string;
  readonly totalReviews: number;
  readonly evaluableOrdinalPairs: number;
  readonly nonOrdinalHumanCount: number;
  readonly exactAgreementRate: number | null;
  readonly withinOneAgreementRate: number | null;
  readonly linearWeightedKappa: number | null;
  readonly insufficientSampleWarning: boolean;
  readonly confusionMatrix4x4: readonly (readonly number[])[];
}

export interface JudgeCalibrationSummary {
  readonly calibrationVersion: string;
  readonly totalReviews: number;
  readonly evaluableOrdinalPairs: number;
  readonly exactAgreementRate: number | null;
  readonly withinOneAgreementRate: number | null;
  readonly linearWeightedKappa: number | null;
  readonly insufficientSampleWarning: boolean;
  readonly byDimension: Readonly<Record<string, DimensionCalibrationStats>>;
  readonly disagreementCounts: Readonly<Record<string, number>>;
  readonly rootCauseCounts: Readonly<Record<string, number>>;
}

function isOrdinal0to3(v: unknown): v is 0 | 1 | 2 | 3 {
  return v === 0 || v === 1 || v === 2 || v === 3;
}

function computeStatsForSlice(
  dimension: string,
  records: readonly HumanEvaluationReviewRecord[],
): DimensionCalibrationStats {
  const matrix: number[][] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];

  let evaluableOrdinalPairs = 0;
  let nonOrdinalHumanCount = 0;
  let exactMatches = 0;
  let withinOneMatches = 0;

  for (const r of records) {
    const effectiveHuman = r.adjudicatedOutcome?.finalScore ?? r.humanScore;
    if (effectiveHuman === null) continue;
    if (!isOrdinal0to3(effectiveHuman)) {
      nonOrdinalHumanCount++;
      continue;
    }
    if (!isOrdinal0to3(r.automatedScore)) continue;

    evaluableOrdinalPairs++;
    matrix[effectiveHuman]![r.automatedScore]!++;
    const diff = Math.abs(effectiveHuman - r.automatedScore);
    if (diff === 0) exactMatches++;
    if (diff <= 1) withinOneMatches++;
  }

  const insufficientSampleWarning = evaluableOrdinalPairs < 5;
  let linearWeightedKappa: number | null = null;

  if (!insufficientSampleWarning) {
    // Linear weighted Cohen's kappa over 4x4 ordinal matrix
    let observedWeighted = 0;
    let expectedWeighted = 0;
    const rowSums = [0, 0, 0, 0];
    const colSums = [0, 0, 0, 0];

    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const count = matrix[i]![j]!;
        rowSums[i]! += count;
        colSums[j]! += count;
        const weight = Math.abs(i - j) / 3;
        observedWeighted += weight * (count / evaluableOrdinalPairs);
      }
    }
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const weight = Math.abs(i - j) / 3;
        const expectedProb =
          (rowSums[i]! * colSums[j]!) / (evaluableOrdinalPairs * evaluableOrdinalPairs);
        expectedWeighted += weight * expectedProb;
      }
    }
    if (expectedWeighted > 0) {
      linearWeightedKappa = 1 - observedWeighted / expectedWeighted;
    }
  }

  return {
    dimension,
    totalReviews: records.length,
    evaluableOrdinalPairs,
    nonOrdinalHumanCount,
    exactAgreementRate: evaluableOrdinalPairs > 0 ? exactMatches / evaluableOrdinalPairs : null,
    withinOneAgreementRate:
      evaluableOrdinalPairs > 0 ? withinOneMatches / evaluableOrdinalPairs : null,
    linearWeightedKappa,
    insufficientSampleWarning,
    confusionMatrix4x4: matrix,
  };
}

export function computeJudgeCalibrationSummary(
  records: readonly HumanEvaluationReviewRecord[],
): JudgeCalibrationSummary {
  const overall = computeStatsForSlice('overall', records);
  const byDimGroups = new Map<string, HumanEvaluationReviewRecord[]>();
  const disagreementCounts: Record<string, number> = {};
  const rootCauseCounts: Record<string, number> = {};

  for (const r of records) {
    const list = byDimGroups.get(r.dimension) ?? [];
    list.push(r);
    byDimGroups.set(r.dimension, list);

    if (r.disagreementPattern && r.disagreementPattern !== 'NONE') {
      disagreementCounts[r.disagreementPattern] =
        (disagreementCounts[r.disagreementPattern] ?? 0) + 1;
    }
    if (r.rootCause) {
      rootCauseCounts[r.rootCause] = (rootCauseCounts[r.rootCause] ?? 0) + 1;
    }
  }

  const byDimension: Record<string, DimensionCalibrationStats> = {};
  for (const [dim, list] of byDimGroups.entries()) {
    byDimension[dim] = computeStatsForSlice(dim, list);
  }

  return {
    calibrationVersion: JUDGE_CALIBRATION_VERSION,
    totalReviews: records.length,
    evaluableOrdinalPairs: overall.evaluableOrdinalPairs,
    exactAgreementRate: overall.exactAgreementRate,
    withinOneAgreementRate: overall.withinOneAgreementRate,
    linearWeightedKappa: overall.linearWeightedKappa,
    insufficientSampleWarning: overall.insufficientSampleWarning,
    byDimension,
    disagreementCounts,
    rootCauseCounts,
  };
}
