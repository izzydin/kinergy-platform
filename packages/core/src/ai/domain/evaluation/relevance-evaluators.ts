import {
  ControlledContextChunk,
  EvaluationContextSnapshot,
  EvaluationLanguage,
  NormalizedGenerationResult,
} from './evaluation-contracts';
import { normalizeSpanishEnglishText } from './deterministic-generation-assertions';

export const RELEVANCE_EVALUATOR_VERSION = '1.0.0';
export const ANSWER_CONTEXT_RELEVANCE_RUBRIC_VERSION = '1.0.0';

export type OrdinalRelevanceScore = 0 | 1 | 2 | 3;
export type RelevanceScoreOrUncertain = OrdinalRelevanceScore | 'NOT_EVALUABLE';

export interface QuestionRequirementSpec {
  readonly criterionId: string;
  readonly description: string;
}

export interface CriterionCoverageAssessment {
  readonly criterionId: string;
  readonly status: 'ADDRESSED' | 'PARTIAL' | 'MISSED' | 'UNCERTAIN';
  readonly note?: string;
}

export interface AnswerRelevanceAssessmentProposal {
  readonly score: RelevanceScoreOrUncertain;
  readonly criteriaAssessed: readonly CriterionCoverageAssessment[];
  readonly detectedAnswerLanguage?: EvaluationLanguage;
  readonly unnecessaryDetailPresent?: boolean;
  readonly overlyBroad?: boolean;
  readonly offTopic?: boolean;
  readonly explanation: string;
  readonly uncertain?: boolean;
  readonly uncertaintyReason?: string;
}

export interface AnswerRelevanceResult {
  readonly caseId: string;
  readonly dimension: 'answer_relevance';
  readonly score: RelevanceScoreOrUncertain;
  readonly rubricVersion: string;
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly criteriaAssessed: readonly CriterionCoverageAssessment[];
  readonly missingRequirements: readonly string[];
  readonly languageMatch: boolean;
  readonly unnecessaryDetailPresent: boolean;
  readonly overlyBroad: boolean;
  readonly offTopic: boolean;
  readonly conciseExplanation: string;
  readonly uncertaintyIndicator: {
    readonly uncertain: boolean;
    readonly reason?: string;
  };
}

export interface ContextRelevanceAssessmentProposal {
  readonly score: RelevanceScoreOrUncertain;
  readonly criteriaAssessed: readonly CriterionCoverageAssessment[];
  readonly relevantChunkKeys: readonly string[];
  readonly irrelevantChunkKeys: readonly string[];
  readonly contradictoryEvidencePresent?: boolean;
  readonly contextFragmented?: boolean;
  readonly enablesDefensibleAnswer: boolean;
  readonly explanation: string;
  readonly uncertain?: boolean;
  readonly uncertaintyReason?: string;
}

export interface ContextConstructionIssues {
  readonly truncatedRelevantChunkIds: readonly string[];
  readonly duplicateChunkCount: number;
  readonly irrelevantChunkCount: number;
  readonly contradictoryEvidencePresent: boolean;
  readonly contextFragmented: boolean;
  readonly metadataOmittedCount: number;
}

export interface ContextRelevanceResult {
  readonly caseId: string;
  readonly dimension: 'context_relevance';
  readonly score: RelevanceScoreOrUncertain;
  readonly rubricVersion: string;
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly criteriaAssessed: readonly CriterionCoverageAssessment[];
  readonly missingRequirements: readonly string[];
  readonly relevantContextRefs: readonly string[];
  readonly enablesDefensibleAnswer: boolean;
  readonly constructionIssues: ContextConstructionIssues;
  readonly conciseExplanation: string;
  readonly uncertaintyIndicator: {
    readonly uncertain: boolean;
    readonly reason?: string;
  };
}

function detectLanguageMismatch(
  expected: EvaluationLanguage,
  answer: string,
  declared?: EvaluationLanguage,
): boolean {
  if (declared) return declared === expected;
  const norm = normalizeSpanishEnglishText(answer);
  const enMarkers = (norm.match(/\b(the|is|are|with|for|and|from|you|can)\b/g) || []).length;
  const esMarkers = (norm.match(/\b(el|la|los|las|para|con|por|una|del|que)\b/g) || []).length;
  if (expected === 'es' && enMarkers >= 3 && esMarkers === 0) return false;
  if (expected === 'en' && esMarkers >= 3 && enMarkers === 0) return false;
  return true;
}

/**
 * Evaluates Answer Relevance independently of factual truth.
 * Uses multi-part question requirements and controlled/judge assessments without exact-string matching.
 */
export function evaluateAnswerRelevance(params: {
  readonly caseId: string;
  readonly expectedLanguage: EvaluationLanguage;
  readonly generation: NormalizedGenerationResult;
  readonly requirements: readonly QuestionRequirementSpec[];
  readonly proposal: AnswerRelevanceAssessmentProposal;
  readonly evaluatorId?: string;
}): AnswerRelevanceResult {
  const { caseId, expectedLanguage, generation, requirements, proposal } = params;
  const evaluatorId = params.evaluatorId ?? 'answer_relevance_evaluator';

  const languageMatch = detectLanguageMismatch(
    expectedLanguage,
    generation.answer,
    proposal.detectedAnswerLanguage,
  );

  const assessedMap = new Map(proposal.criteriaAssessed.map((c) => [c.criterionId, c]));
  const normalizedCriteria: CriterionCoverageAssessment[] = requirements.map((req) => {
    const found = assessedMap.get(req.criterionId);
    return (
      found ?? {
        criterionId: req.criterionId,
        status: 'MISSED',
        note: 'Requirement not addressed in assessment.',
      }
    );
  });

  const missingRequirements = normalizedCriteria
    .filter((c) => c.status === 'MISSED' || c.status === 'PARTIAL')
    .map((c) => c.criterionId);

  let effectiveScore: RelevanceScoreOrUncertain = proposal.score;
  if (proposal.uncertain) {
    effectiveScore = 'NOT_EVALUABLE';
  } else if (!languageMatch && effectiveScore !== 'NOT_EVALUABLE') {
    effectiveScore = 0;
  } else if (
    effectiveScore === 3 &&
    (missingRequirements.length > 0 || proposal.offTopic || proposal.overlyBroad)
  ) {
    // Cap score when multi-part requirements are missing or answer is overly broad/off-topic
    effectiveScore = proposal.offTopic ? 0 : 1;
  }

  return {
    caseId,
    dimension: 'answer_relevance',
    score: effectiveScore,
    rubricVersion: ANSWER_CONTEXT_RELEVANCE_RUBRIC_VERSION,
    evaluatorId,
    evaluatorVersion: RELEVANCE_EVALUATOR_VERSION,
    criteriaAssessed: normalizedCriteria,
    missingRequirements,
    languageMatch,
    unnecessaryDetailPresent: Boolean(proposal.unnecessaryDetailPresent),
    overlyBroad: Boolean(proposal.overlyBroad),
    offTopic: Boolean(proposal.offTopic),
    conciseExplanation: proposal.explanation,
    uncertaintyIndicator: {
      uncertain: Boolean(proposal.uncertain || effectiveScore === 'NOT_EVALUABLE'),
      reason: proposal.uncertaintyReason,
    },
  };
}

/**
 * Evaluates Context Relevance strictly on the effective EvaluationContextSnapshot
 * supplied to the generation model (never the full KB and never recalculating Retrieval Precision/Recall).
 */
export function evaluateContextRelevance(params: {
  readonly caseId: string;
  readonly contextSnapshot: EvaluationContextSnapshot;
  readonly includedChunks: readonly ControlledContextChunk[];
  readonly excludedChunks?: readonly ControlledContextChunk[];
  readonly expectedRelevantChunkKeys?: readonly string[];
  readonly requirements: readonly QuestionRequirementSpec[];
  readonly proposal: ContextRelevanceAssessmentProposal;
  readonly evaluatorId?: string;
}): ContextRelevanceResult {
  const { caseId, contextSnapshot, includedChunks, requirements, proposal } = params;
  const evaluatorId = params.evaluatorId ?? 'context_relevance_evaluator';

  const includedSet = new Set(contextSnapshot.selectedChunkIds);
  const expectedSet = new Set(params.expectedRelevantChunkKeys ?? []);
  const excluded = params.excludedChunks ?? [];

  const truncatedRelevantChunkIds = excluded
    .filter((c) => expectedSet.has(c.chunkKey))
    .map((c) => c.chunkKey);

  // Count duplicates in selectedChunkIds
  const seenSelected = new Set<string>();
  let duplicateChunkCount = 0;
  for (const id of contextSnapshot.selectedChunkIds) {
    if (seenSelected.has(id)) duplicateChunkCount++;
    seenSelected.add(id);
  }

  const metadataOmittedCount = includedChunks.filter(
    (c) => !c.documentTitle.trim() || !c.documentKey.trim(),
  ).length;

  const assessedMap = new Map(proposal.criteriaAssessed.map((c) => [c.criterionId, c]));
  const normalizedCriteria: CriterionCoverageAssessment[] = requirements.map((req) => {
    const found = assessedMap.get(req.criterionId);
    return (
      found ?? {
        criterionId: req.criterionId,
        status: 'MISSED',
        note: 'Requirement evidence missing from supplied context.',
      }
    );
  });

  const missingRequirements = normalizedCriteria
    .filter((c) => c.status === 'MISSED' || c.status === 'PARTIAL')
    .map((c) => c.criterionId);

  const relevantContextRefs = proposal.relevantChunkKeys.filter((k) => includedSet.has(k));

  let effectiveScore: RelevanceScoreOrUncertain = proposal.score;
  if (proposal.uncertain) {
    effectiveScore = 'NOT_EVALUABLE';
  } else if (!proposal.enablesDefensibleAnswer && effectiveScore === 3) {
    effectiveScore = 1;
  }

  return {
    caseId,
    dimension: 'context_relevance',
    score: effectiveScore,
    rubricVersion: ANSWER_CONTEXT_RELEVANCE_RUBRIC_VERSION,
    evaluatorId,
    evaluatorVersion: RELEVANCE_EVALUATOR_VERSION,
    criteriaAssessed: normalizedCriteria,
    missingRequirements,
    relevantContextRefs,
    enablesDefensibleAnswer: proposal.enablesDefensibleAnswer,
    constructionIssues: {
      truncatedRelevantChunkIds,
      duplicateChunkCount,
      irrelevantChunkCount: proposal.irrelevantChunkKeys.filter((k) => includedSet.has(k)).length,
      contradictoryEvidencePresent: Boolean(proposal.contradictoryEvidencePresent),
      contextFragmented: Boolean(proposal.contextFragmented),
      metadataOmittedCount,
    },
    conciseExplanation: proposal.explanation,
    uncertaintyIndicator: {
      uncertain: Boolean(proposal.uncertain || effectiveScore === 'NOT_EVALUABLE'),
      reason: proposal.uncertaintyReason,
    },
  };
}
