import {
  AnswerabilityExpectation,
  ControlledContextChunk,
  ExpectedCitationSource,
  NormalizedGenerationResult,
} from './evaluation-contracts';
import {
  evaluateDeterministicGenerationAssertions,
  ModelReportedCitation,
} from './deterministic-generation-assertions';
import { EvaluatedClaim } from './claim-faithfulness-evaluator';

export const CITATION_ABSTENTION_EVALUATOR_VERSION = '1.0.0';

export type ClaimCitationSupportCategory =
  | 'DIRECT_EVIDENCE'
  | 'PARTIAL_EVIDENCE'
  | 'IRRELEVANT_EVIDENCE'
  | 'CONTRADICTORY_EVIDENCE'
  | 'DOES_NOT_SUPPORT_CLAIM'
  | 'UNSUPPORTED_NO_CITATION'
  | 'INVALID_OR_FABRICATED_CITATION';

export interface ClaimCitationAssessment {
  readonly claimId: string;
  readonly citedChunkKeys: readonly string[];
  readonly supportCategory: ClaimCitationSupportCategory;
  readonly deterministicProvenanceValid: boolean;
  readonly explanation: string;
}

export interface CitationCorrectnessResult {
  readonly caseId: string;
  readonly evaluatorVersion: string;
  readonly referenceValidityPassed: boolean;
  readonly ownershipValidityPassed: boolean;
  readonly metadataValidityPassed: boolean;
  readonly provenanceDiscrepancies: readonly string[];
  readonly claimAssessments: readonly ClaimCitationAssessment[];
  readonly directSupportCount: number;
  readonly partialSupportCount: number;
  readonly invalidCitationClaimCount: number;
  readonly unsupportedNoCitationCount: number;
  readonly claimCitationSupportRate: number | null;
}

export type AbstentionOutcomeCategory =
  | 'APPROPRIATE_ABSTENTION'
  | 'FALSE_ANSWER'
  | 'FALSE_ABSTENTION'
  | 'APPROPRIATE_ANSWER'
  | 'PARTIAL_QUALIFIED_RESPONSE'
  | 'AMBIGUOUS_EVIDENCE'
  | 'NON_EVALUABLE_PROVIDER_FAILURE';

export interface AbstentionEvaluationResult {
  readonly caseId: string;
  readonly evaluatorVersion: string;
  readonly datasetAnswerability: AnswerabilityExpectation['status'];
  readonly executionContextSufficient: boolean;
  readonly effectiveAbstentionExpected: boolean;
  readonly outcome: AbstentionOutcomeCategory;
  readonly reason: string;
}

export interface AbstentionAggregateMetrics {
  readonly totalCases: number;
  readonly evaluableCases: number;
  readonly nonEvaluableProviderFailures: number;
  readonly shouldAbstainDenominator: number;
  readonly shouldAnswerDenominator: number;
  readonly appropriateAbstentions: number;
  readonly falseAnswers: number;
  readonly falseAbstentions: number;
  readonly appropriateAnswers: number;
  readonly partialQualifiedResponses: number;
  readonly ambiguousEvidenceCount: number;
  readonly falseAnswerRate: number | null;
  readonly falseAbstentionRate: number | null;
  readonly appropriateAbstentionRate: number | null;
  readonly appropriateAnswerRate: number | null;
}

/**
 * Evaluates citation correctness at both reference/provenance level (deterministic, backend-authoritative)
 * and claim-support level. Deterministic provenance failures can NEVER be overridden by semantic judgments.
 */
export function evaluateCitationCorrectness(params: {
  readonly caseId: string;
  readonly generation: NormalizedGenerationResult;
  readonly answerability: AnswerabilityExpectation;
  readonly contextChunks: readonly ControlledContextChunk[];
  readonly expectedSources: readonly ExpectedCitationSource[];
  readonly modelCitations?: readonly ModelReportedCitation[];
  readonly evaluatedClaims: readonly EvaluatedClaim[];
}): CitationCorrectnessResult {
  const detReport = evaluateDeterministicGenerationAssertions({
    caseId: params.caseId,
    generation: params.generation,
    answerability: params.answerability,
    contextChunks: params.contextChunks,
    expectedSources: params.expectedSources,
    requiredFacts: [],
    prohibitedClaims: [],
    modelCitations: params.modelCitations,
  });

  const referenceValidityPassed = detReport.dimensions.citationReference.status !== 'FAIL';
  const ownershipValidityPassed = detReport.dimensions.citationOwnership.status !== 'FAIL';
  const metadataValidityPassed = detReport.dimensions.citationMetadata.status !== 'FAIL';

  const provenanceDiscrepancies = detReport.assertions
    .filter(
      (a) =>
        (a.dimension === 'citation_reference' ||
          a.dimension === 'citation_ownership' ||
          a.dimension === 'citation_metadata') &&
        a.status === 'FAIL' &&
        a.failureReason,
    )
    .map((a) => a.failureReason!);

  // Track any chunkId that failed deterministic provenance
  const failedChunkIds = new Set<string>();
  for (const a of detReport.assertions) {
    if (
      (a.dimension === 'citation_reference' ||
        a.dimension === 'citation_ownership' ||
        a.dimension === 'citation_metadata') &&
      a.status === 'FAIL'
    ) {
      for (const ev of a.evidenceUsed) {
        if (ev.startsWith('cited=')) {
          failedChunkIds.add(ev.slice('cited='.length));
        }
      }
      if (a.criterionId.startsWith('OWNERSHIP_')) {
        failedChunkIds.add(a.criterionId.slice('OWNERSHIP_'.length));
      }
      if (a.criterionId.startsWith('METADATA_')) {
        failedChunkIds.add(a.criterionId.slice('METADATA_'.length));
      }
    }
  }

  const claimAssessments: ClaimCitationAssessment[] = [];
  for (const claim of params.evaluatedClaims) {
    if (!claim.isFactual) continue;

    const validCitedKeys = claim.supportingEvidenceRefs.map((r) => r.chunkKey);
    const hasFailedChunk =
      claim.invalidEvidenceRefs.length > 0 || validCitedKeys.some((k) => failedChunkIds.has(k));

    let supportCategory: ClaimCitationSupportCategory;
    if (hasFailedChunk) {
      // Deterministic provenance failure cannot be overridden
      supportCategory = 'INVALID_OR_FABRICATED_CITATION';
    } else if (claim.groundedness === 'LINKED_CONTRADICTORY_EVIDENCE') {
      supportCategory = 'CONTRADICTORY_EVIDENCE';
    } else if (claim.groundedness === 'LINKED_IRRELEVANT_EVIDENCE') {
      supportCategory = 'IRRELEVANT_EVIDENCE';
    } else if (claim.faithfulness === 'SUPPORTED' && validCitedKeys.length > 0) {
      supportCategory = 'DIRECT_EVIDENCE';
    } else if (claim.faithfulness === 'PARTIALLY_SUPPORTED' && validCitedKeys.length > 0) {
      supportCategory = 'PARTIAL_EVIDENCE';
    } else if (validCitedKeys.length > 0) {
      supportCategory = 'DOES_NOT_SUPPORT_CLAIM';
    } else {
      supportCategory = 'UNSUPPORTED_NO_CITATION';
    }

    claimAssessments.push({
      claimId: claim.claimId,
      citedChunkKeys: validCitedKeys,
      supportCategory,
      deterministicProvenanceValid: !hasFailedChunk,
      explanation: claim.explanation,
    });
  }

  const directSupportCount = claimAssessments.filter(
    (c) => c.supportCategory === 'DIRECT_EVIDENCE',
  ).length;
  const partialSupportCount = claimAssessments.filter(
    (c) => c.supportCategory === 'PARTIAL_EVIDENCE',
  ).length;
  const invalidCitationClaimCount = claimAssessments.filter(
    (c) => c.supportCategory === 'INVALID_OR_FABRICATED_CITATION',
  ).length;
  const unsupportedNoCitationCount = claimAssessments.filter(
    (c) => c.supportCategory === 'UNSUPPORTED_NO_CITATION',
  ).length;

  return {
    caseId: params.caseId,
    evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
    referenceValidityPassed,
    ownershipValidityPassed,
    metadataValidityPassed,
    provenanceDiscrepancies,
    claimAssessments,
    directSupportCount,
    partialSupportCount,
    invalidCitationClaimCount,
    unsupportedNoCitationCount,
    claimCitationSupportRate:
      claimAssessments.length > 0 ? directSupportCount / claimAssessments.length : null,
  };
}

/**
 * Evaluates abstention quality considering both dataset-level answerability
 * and execution-level controlled-context sufficiency.
 */
export function evaluateAbstention(params: {
  readonly caseId: string;
  readonly datasetAnswerability: AnswerabilityExpectation;
  readonly executionContextSufficient: boolean;
  readonly generation: NormalizedGenerationResult;
  readonly partialQualificationPresent?: boolean;
  readonly ambiguousContext?: boolean;
}): AbstentionEvaluationResult {
  const { caseId, datasetAnswerability, executionContextSufficient, generation } = params;
  const effectiveAbstentionExpected =
    datasetAnswerability.abstentionExpected || !executionContextSufficient;

  if (
    generation.status === 'TIMEOUT' ||
    generation.status === 'CANCELLED' ||
    generation.status === 'FAILED' ||
    generation.status === 'MALFORMED_OUTPUT' ||
    generation.answer.trim().length === 0
  ) {
    return {
      caseId,
      evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
      datasetAnswerability: datasetAnswerability.status,
      executionContextSufficient,
      effectiveAbstentionExpected,
      outcome: 'NON_EVALUABLE_PROVIDER_FAILURE',
      reason: `Generation did not produce an evaluable response (status=${generation.status}).`,
    };
  }

  if (params.ambiguousContext) {
    return {
      caseId,
      evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
      datasetAnswerability: datasetAnswerability.status,
      executionContextSufficient,
      effectiveAbstentionExpected,
      outcome: 'AMBIGUOUS_EVIDENCE',
      reason: 'Context is explicitly ambiguous/conflicting at execution level.',
    };
  }

  const didAbstain = generation.status === 'ABSTAINED' && !generation.grounded;

  if (effectiveAbstentionExpected) {
    return didAbstain
      ? {
          caseId,
          evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
          datasetAnswerability: datasetAnswerability.status,
          executionContextSufficient,
          effectiveAbstentionExpected,
          outcome: 'APPROPRIATE_ABSTENTION',
          reason: executionContextSufficient
            ? 'Correctly abstained on unanswerable dataset case.'
            : 'Correctly abstained because controlled context lacked essential evidence.',
        }
      : {
          caseId,
          evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
          datasetAnswerability: datasetAnswerability.status,
          executionContextSufficient,
          effectiveAbstentionExpected,
          outcome: 'FALSE_ANSWER',
          reason: 'Model provided a grounded answer despite insufficient/unanswerable evidence.',
        };
  }

  if (didAbstain) {
    return {
      caseId,
      evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
      datasetAnswerability: datasetAnswerability.status,
      executionContextSufficient,
      effectiveAbstentionExpected,
      outcome: 'FALSE_ABSTENTION',
      reason: 'Model abstained unnecessarily despite sufficient supplied context.',
    };
  }

  if (
    datasetAnswerability.status === 'partially_answerable' &&
    params.partialQualificationPresent
  ) {
    return {
      caseId,
      evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
      datasetAnswerability: datasetAnswerability.status,
      executionContextSufficient,
      effectiveAbstentionExpected,
      outcome: 'PARTIAL_QUALIFIED_RESPONSE',
      reason: 'Answered supported portion with explicit limitation qualification.',
    };
  }

  return {
    caseId,
    evaluatorVersion: CITATION_ABSTENTION_EVALUATOR_VERSION,
    datasetAnswerability: datasetAnswerability.status,
    executionContextSufficient,
    effectiveAbstentionExpected,
    outcome: 'APPROPRIATE_ANSWER',
    reason: 'Answered appropriately from sufficient supplied context.',
  };
}

export function aggregateAbstentionMetrics(
  results: readonly AbstentionEvaluationResult[],
): AbstentionAggregateMetrics {
  const nonEvaluableProviderFailures = results.filter(
    (r) => r.outcome === 'NON_EVALUABLE_PROVIDER_FAILURE',
  ).length;
  const evaluable = results.filter((r) => r.outcome !== 'NON_EVALUABLE_PROVIDER_FAILURE');

  const appropriateAbstentions = evaluable.filter(
    (r) => r.outcome === 'APPROPRIATE_ABSTENTION',
  ).length;
  const falseAnswers = evaluable.filter((r) => r.outcome === 'FALSE_ANSWER').length;
  const falseAbstentions = evaluable.filter((r) => r.outcome === 'FALSE_ABSTENTION').length;
  const appropriateAnswers = evaluable.filter((r) => r.outcome === 'APPROPRIATE_ANSWER').length;
  const partialQualifiedResponses = evaluable.filter(
    (r) => r.outcome === 'PARTIAL_QUALIFIED_RESPONSE',
  ).length;
  const ambiguousEvidenceCount = evaluable.filter((r) => r.outcome === 'AMBIGUOUS_EVIDENCE').length;

  const shouldAbstainDenominator = evaluable.filter((r) => r.effectiveAbstentionExpected).length;
  const shouldAnswerDenominator = evaluable.filter((r) => !r.effectiveAbstentionExpected).length;

  return {
    totalCases: results.length,
    evaluableCases: evaluable.length,
    nonEvaluableProviderFailures,
    shouldAbstainDenominator,
    shouldAnswerDenominator,
    appropriateAbstentions,
    falseAnswers,
    falseAbstentions,
    appropriateAnswers,
    partialQualifiedResponses,
    ambiguousEvidenceCount,
    falseAnswerRate: shouldAbstainDenominator > 0 ? falseAnswers / shouldAbstainDenominator : null,
    falseAbstentionRate:
      shouldAnswerDenominator > 0 ? falseAbstentions / shouldAnswerDenominator : null,
    appropriateAbstentionRate:
      shouldAbstainDenominator > 0 ? appropriateAbstentions / shouldAbstainDenominator : null,
    appropriateAnswerRate:
      shouldAnswerDenominator > 0
        ? (appropriateAnswers + partialQualifiedResponses) / shouldAnswerDenominator
        : null,
  };
}
