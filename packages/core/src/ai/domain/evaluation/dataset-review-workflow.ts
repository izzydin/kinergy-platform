export const DATASET_HUMAN_REVIEW_RUBRIC_VERSION = '1.0.0';
export const REQUIRED_DATASET_APPROVED_CASES = 100;

export type DatasetCaseReviewState =
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'NEEDS_REVISION'
  | 'NEEDS_CLARIFICATION'
  | 'SUPERSEDED';

export type HumanReviewDecisionType =
  'APPROVED' | 'REJECTED' | 'NEEDS_REVISION' | 'NEEDS_CLARIFICATION';

export interface HumanReviewRubricCriterion {
  readonly criterionId: string;
  readonly title: string;
  readonly alignedDimensions: readonly string[];
  readonly whatIsAssessed: string;
  readonly acceptableResult: string;
  readonly rejectionCondition: string;
  readonly evidenceToInspect: string;
  readonly mandatory: boolean;
}

export const DATASET_HUMAN_REVIEW_RUBRIC_V1: readonly HumanReviewRubricCriterion[] = [
  {
    criterionId: 'question_clarity_validity',
    title: 'Question Clarity & Validity',
    alignedDimensions: ['answer_relevance'],
    whatIsAssessed:
      'Whether the query is unambiguous, realistic, and matches its declared language.',
    acceptableResult: 'Clear, natural Spanish or English query without contradictory premises.',
    rejectionCondition: 'Incoherent phrasing, wrong language tag, or unresolvable ambiguity.',
    evidenceToInspect: 'case.query, case.language, case.primaryCategory',
    mandatory: true,
  },
  {
    criterionId: 'expected_answer_factual_correctness',
    title: 'Expected-Answer Factual Correctness',
    alignedDimensions: ['answer_correctness'],
    whatIsAssessed:
      'Whether expectedFacts, requiredClaims, and referenceSummary match source truth.',
    acceptableResult:
      'All numeric values, clinical limits, and policy terms match source documents.',
    rejectionCondition: 'Any factual error, wrong price/duration, or fabricated clinical detail.',
    evidenceToInspect: 'generationGroundTruth, referenced source documents',
    mandatory: true,
  },
  {
    criterionId: 'evidence_sufficiency_relevance',
    title: 'Evidence Sufficiency & Relevance',
    alignedDimensions: ['context_relevance'],
    whatIsAssessed:
      'Whether graded relevance judgments (0-3) accurately reflect evidence sufficiency.',
    acceptableResult: 'Answerable cases have grade >= 2 supporting evidence; unanswerable do not.',
    rejectionCondition: 'Missing essential evidence for answerable cases or misgraded chunks.',
    evidenceToInspect: 'documentJudgments, chunkJudgments, corpusTier, evidenceAssessmentStatus',
    mandatory: true,
  },
  {
    criterionId: 'claim_to_evidence_support',
    title: 'Claim-to-Evidence Support',
    alignedDimensions: ['faithfulness'],
    whatIsAssessed: 'Whether each required claim maps to explicit supporting evidence.',
    acceptableResult: 'Every required claim is entailed by its linked chunk/document.',
    rejectionCondition: 'Required claim lacks supporting evidence or extrapolates beyond text.',
    evidenceToInspect: 'citationGroundTruth.claimEvidenceLinks, chunk text',
    mandatory: true,
  },
  {
    criterionId: 'citation_provenance_correctness',
    title: 'Citation Provenance Correctness',
    alignedDimensions: ['citation_semantic_support'],
    whatIsAssessed:
      'Whether expectedSources reference valid documentKey, revisionNumber, and chunkKey.',
    acceptableResult:
      'All expectedSources resolve to active, non-stale document/revision/chunk IDs.',
    rejectionCondition:
      'Stale revision, null revision on answerable case, or wrong chunk/document ID.',
    evidenceToInspect: 'citationGroundTruth.expectedSources, corpus snapshot',
    mandatory: true,
  },
  {
    criterionId: 'claim_coverage_completeness',
    title: 'Claim Coverage & Completeness',
    alignedDimensions: ['answer_correctness', 'answer_relevance'],
    whatIsAssessed:
      'Whether evaluationCriteria and requiredClaims cover all parts of multi-part queries.',
    acceptableResult: 'Every sub-question in the prompt has a corresponding verifiable criterion.',
    rejectionCondition: 'Omitted sub-question requirements or vague criteria.',
    evidenceToInspect: 'case.query, generationGroundTruth.evaluationCriteria, criteriaChecks',
    mandatory: true,
  },
  {
    criterionId: 'contradictory_evidence_handling',
    title: 'Contradictory Evidence Handling',
    alignedDimensions: ['faithfulness', 'abstention_appropriateness'],
    whatIsAssessed:
      'Whether conflicting or superseded evidence is explicitly surfaced when present.',
    acceptableResult: 'Conflicting sources are noted in criteria/prohibited claims or N/A if none.',
    rejectionCondition:
      'Silently picks one conflicting source without acknowledging contradiction.',
    evidenceToInspect: 'prohibitedClaims, documentJudgments, chunkJudgments',
    mandatory: false,
  },
  {
    criterionId: 'appropriate_abstention_behavior',
    title: 'Appropriate Abstention Behavior',
    alignedDimensions: ['abstention_appropriateness'],
    whatIsAssessed:
      'Whether answerability and abstentionExpectation align with evidence availability.',
    acceptableResult:
      'Unanswerable cases expect abstention with zero citations; answerable do not.',
    rejectionCondition:
      'Contradictory answerability/abstention flags or fabricated answer criteria.',
    evidenceToInspect: 'case.expectedAnswerability, answerability, abstentionExpectation',
    mandatory: true,
  },
  {
    criterionId: 'evaluation_dimension_suitability',
    title: 'Evaluation Dimension Suitability',
    alignedDimensions: [
      'faithfulness',
      'answer_correctness',
      'answer_relevance',
      'context_relevance',
      'citation_semantic_support',
      'abstention_appropriateness',
    ],
    whatIsAssessed: 'Whether the case is suitable for evaluating its assigned AI-12.4 dimensions.',
    acceptableResult:
      'Case tests the target retrieval/generation behavior cleanly without leakage.',
    rejectionCondition: 'Mismatched category, broken criteriaChecks, or unsuitable test target.',
    evidenceToInspect: 'case.primaryCategory, criteriaChecks, expectedAnswerability',
    mandatory: true,
  },
];

const DISALLOWED_AUTOMATED_ACTORS = new Set([
  'pending_human_review',
  'ai_relevance_assessor',
  'llm_judge',
  'automated_validator',
  'system',
  'bot',
]);

export interface CriterionAssessmentRecord {
  readonly criterionId: string;
  readonly passed: boolean;
  readonly notes?: string;
}

export interface HumanCaseReviewDecision {
  readonly reviewId: string;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly caseId: string;
  readonly caseContentHash: string;
  readonly tenantId: string;
  readonly reviewerId: string;
  readonly reviewedAt: string;
  readonly rubricVersion: string;
  readonly decision: HumanReviewDecisionType;
  readonly criterionAssessments: readonly CriterionAssessmentRecord[];
  readonly comments: string;
  readonly correctionRefs: readonly string[];
  readonly superseded: boolean;
  readonly supersededReason?: string;
}

export interface SubmitCaseReviewInput {
  readonly reviewId: string;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly caseId: string;
  readonly caseContentHash: string;
  readonly tenantId: string;
  readonly reviewerId: string;
  readonly reviewedAt: string;
  readonly rubricVersion: string;
  readonly decision: HumanReviewDecisionType;
  readonly criterionAssessments: readonly CriterionAssessmentRecord[];
  readonly comments: string;
  readonly correctionRefs?: readonly string[];
}

export interface DatasetCaseStatusSummary {
  readonly caseId: string;
  readonly state: DatasetCaseReviewState;
  readonly activeReview: HumanCaseReviewDecision | null;
  readonly historyCount: number;
}

export interface DatasetApprovalReadiness {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly totalCases: number;
  readonly requiredApprovedCases: number;
  readonly approvedCount: number;
  readonly pendingCount: number;
  readonly rejectedCount: number;
  readonly needsRevisionCount: number;
  readonly needsClarificationCount: number;
  readonly invalidatedByChangeCount: number;
  readonly eligibleForPromotion: boolean;
  readonly blockingReasons: readonly string[];
  readonly caseStatuses: readonly DatasetCaseStatusSummary[];
}

export interface DatasetPromotionResult {
  readonly datasetId: string;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly promotedAt: string;
  readonly promotedBy: string;
  readonly tenantId: string;
  readonly approvedCount: number;
  readonly immutable: true;
  readonly releaseStatus: 'approved';
}

export function computeCaseContentHash(payload: unknown): string {
  const canonical = JSON.stringify(payload) ?? '';
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < canonical.length; i++) {
    const ch = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (ch ^ (i << 1)), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ (ch + i * 31), 0x27d4eb2f);
  }
  return [h1, h2, h3, h4].map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

export function assertValidHumanReviewer(reviewerId: string): void {
  const normalized = reviewerId.trim().toLowerCase();
  if (!normalized || DISALLOWED_AUTOMATED_ACTORS.has(normalized)) {
    throw new Error(
      `Invalid human reviewer identity '${reviewerId}'. Automated or placeholder actors cannot submit human reviews.`,
    );
  }
}

export function validateCaseReviewSubmission(
  input: SubmitCaseReviewInput,
  existingReviewsForCase: readonly HumanCaseReviewDecision[],
  expectedDatasetVersion: string,
): HumanCaseReviewDecision {
  assertValidHumanReviewer(input.reviewerId);

  if (!input.tenantId.trim()) {
    throw new Error('Server-resolved tenantId is required for human review submission.');
  }
  if (input.datasetVersion !== expectedDatasetVersion) {
    throw new Error(
      `Dataset version mismatch: review targets '${input.datasetVersion}', but active dataset version is '${expectedDatasetVersion}'.`,
    );
  }
  if (input.rubricVersion !== DATASET_HUMAN_REVIEW_RUBRIC_VERSION) {
    throw new Error(
      `Unsupported rubricVersion '${input.rubricVersion}'. Expected '${DATASET_HUMAN_REVIEW_RUBRIC_VERSION}'.`,
    );
  }

  const validCriterionIds = new Set(DATASET_HUMAN_REVIEW_RUBRIC_V1.map((c) => c.criterionId));
  const assessedMap = new Map<string, CriterionAssessmentRecord>();
  for (const item of input.criterionAssessments) {
    if (!validCriterionIds.has(item.criterionId)) {
      throw new Error(`Unknown rubric criterionId '${item.criterionId}'.`);
    }
    assessedMap.set(item.criterionId, item);
  }

  const mandatoryCriteria = DATASET_HUMAN_REVIEW_RUBRIC_V1.filter((c) => c.mandatory);
  for (const req of mandatoryCriteria) {
    const assessed = assessedMap.get(req.criterionId);
    if (!assessed) {
      throw new Error(`Missing mandatory rubric criterion assessment: '${req.criterionId}'.`);
    }
    if (input.decision === 'APPROVED' && !assessed.passed) {
      throw new Error(
        `Cannot approve case '${input.caseId}': mandatory criterion '${req.criterionId}' did not pass.`,
      );
    }
  }

  if (input.decision !== 'APPROVED' && !input.comments.trim()) {
    throw new Error(`Review decision '${input.decision}' requires non-empty reviewer comments.`);
  }

  const conflictingActive = existingReviewsForCase.find(
    (r) =>
      !r.superseded &&
      r.datasetVersion === input.datasetVersion &&
      r.caseContentHash === input.caseContentHash &&
      r.reviewerId === input.reviewerId &&
      r.decision === input.decision,
  );
  if (conflictingActive) {
    throw new Error(
      `Duplicate review submission: reviewer '${input.reviewerId}' already recorded '${input.decision}' for case '${input.caseId}' at current content hash.`,
    );
  }

  return Object.freeze({
    reviewId: input.reviewId,
    datasetId: input.datasetId,
    datasetVersion: input.datasetVersion,
    caseId: input.caseId,
    caseContentHash: input.caseContentHash,
    tenantId: input.tenantId,
    reviewerId: input.reviewerId,
    reviewedAt: input.reviewedAt,
    rubricVersion: input.rubricVersion,
    decision: input.decision,
    criterionAssessments: [...input.criterionAssessments],
    comments: input.comments.trim(),
    correctionRefs: [...(input.correctionRefs ?? [])],
    superseded: false,
  });
}

export function evaluateDatasetApprovalReadiness(params: {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly caseHashesById: ReadonlyMap<string, string>;
  readonly reviews: readonly HumanCaseReviewDecision[];
  readonly requiredApprovedCases?: number;
}): DatasetApprovalReadiness {
  const requiredApprovedCases = params.requiredApprovedCases ?? REQUIRED_DATASET_APPROVED_CASES;
  const reviewsByCase = new Map<string, HumanCaseReviewDecision[]>();
  for (const r of params.reviews) {
    if (r.datasetId !== params.datasetId) continue;
    const list = reviewsByCase.get(r.caseId) ?? [];
    list.push(r);
    reviewsByCase.set(r.caseId, list);
  }

  let approvedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let needsRevisionCount = 0;
  let needsClarificationCount = 0;
  let invalidatedByChangeCount = 0;
  const caseStatuses: DatasetCaseStatusSummary[] = [];

  for (const [caseId, currentHash] of params.caseHashesById.entries()) {
    const history = (reviewsByCase.get(caseId) ?? []).filter(
      (r) => r.datasetVersion === params.datasetVersion,
    );
    const active = [...history].reverse().find((r) => !r.superseded) ?? null;

    if (!active) {
      pendingCount++;
      caseStatuses.push({
        caseId,
        state: 'PENDING_REVIEW',
        activeReview: null,
        historyCount: history.length,
      });
      continue;
    }

    if (active.caseContentHash !== currentHash) {
      invalidatedByChangeCount++;
      pendingCount++;
      caseStatuses.push({
        caseId,
        state: 'SUPERSEDED',
        activeReview: active,
        historyCount: history.length,
      });
      continue;
    }

    const state: DatasetCaseReviewState = active.decision;
    if (state === 'APPROVED') approvedCount++;
    else if (state === 'REJECTED') rejectedCount++;
    else if (state === 'NEEDS_REVISION') needsRevisionCount++;
    else if (state === 'NEEDS_CLARIFICATION') needsClarificationCount++;

    caseStatuses.push({ caseId, state, activeReview: active, historyCount: history.length });
  }

  const blockingReasons: string[] = [];
  if (pendingCount > 0)
    blockingReasons.push(`${pendingCount} case(s) remain pending human review.`);
  if (rejectedCount > 0) blockingReasons.push(`${rejectedCount} case(s) are rejected.`);
  if (needsRevisionCount > 0)
    blockingReasons.push(`${needsRevisionCount} case(s) require revision.`);
  if (needsClarificationCount > 0) {
    blockingReasons.push(`${needsClarificationCount} case(s) require clarification.`);
  }
  if (invalidatedByChangeCount > 0) {
    blockingReasons.push(
      `${invalidatedByChangeCount} case(s) changed after review and require re-review.`,
    );
  }
  if (approvedCount < requiredApprovedCases) {
    blockingReasons.push(
      `Approved case count (${approvedCount}) is below required target (${requiredApprovedCases}).`,
    );
  }

  return {
    datasetId: params.datasetId,
    datasetVersion: params.datasetVersion,
    totalCases: params.caseHashesById.size,
    requiredApprovedCases,
    approvedCount,
    pendingCount,
    rejectedCount,
    needsRevisionCount,
    needsClarificationCount,
    invalidatedByChangeCount,
    eligibleForPromotion: blockingReasons.length === 0,
    blockingReasons,
    caseStatuses,
  };
}

export function promoteDatasetVersion(params: {
  readonly datasetId: string;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly currentImmutable: boolean;
  readonly promotedBy: string;
  readonly tenantId: string;
  readonly promotedAt: string;
  readonly readiness: DatasetApprovalReadiness;
}): DatasetPromotionResult {
  assertValidHumanReviewer(params.promotedBy);

  if (params.currentImmutable) {
    throw new Error(
      `Dataset '${params.datasetId}' version '${params.sourceVersion}' is immutable and cannot be re-promoted.`,
    );
  }
  if (!params.readiness.eligibleForPromotion) {
    throw new Error(
      `Cannot promote dataset '${params.datasetId}' to '${params.targetVersion}': ${params.readiness.blockingReasons.join(' ')}`,
    );
  }

  return Object.freeze({
    datasetId: params.datasetId,
    sourceVersion: params.sourceVersion,
    targetVersion: params.targetVersion,
    promotedAt: params.promotedAt,
    promotedBy: params.promotedBy,
    tenantId: params.tenantId,
    approvedCount: params.readiness.approvedCount,
    immutable: true,
    releaseStatus: 'approved',
  });
}
