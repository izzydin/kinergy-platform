import { ControlledContextChunk } from './evaluation-contracts';

export const CLAIM_FAITHFULNESS_EVALUATOR_VERSION = '1.0.0';

export type ClaimClassification =
  | 'factual'
  | 'numerical'
  | 'procedural'
  | 'recommendation'
  | 'opinion'
  | 'conversational'
  | 'uncertainty_abstention';

export type ClaimFaithfulnessStatus =
  | 'SUPPORTED'
  | 'PARTIALLY_SUPPORTED'
  | 'CONTRADICTED'
  | 'UNSUPPORTED'
  | 'INSUFFICIENT_EVIDENCE'
  | 'NOT_APPLICABLE_NON_FACTUAL';

export type ClaimGroundednessStatus =
  | 'TRACEABLE_SUPPORTED'
  | 'SUPPORTED_INCOMPLETE_LINKAGE'
  | 'UNSUPPORTED'
  | 'LINKED_IRRELEVANT_EVIDENCE'
  | 'LINKED_CONTRADICTORY_EVIDENCE'
  | 'INVALID_OR_FOREIGN_SOURCE'
  | 'NOT_APPLICABLE_NON_FACTUAL';

export interface ClaimEvidenceReference {
  readonly chunkKey: string;
  readonly documentKey: string;
  readonly revisionNumber: number;
  readonly pageNumber?: number;
  readonly sectionPath?: readonly string[];
  readonly evidenceSpan?: string;
}

export interface ClaimEvaluationProposal {
  readonly claimId: string;
  readonly claimText: string;
  readonly classification: ClaimClassification;
  readonly answerSpan?: { readonly start: number; readonly end: number };
  readonly faithfulness: ClaimFaithfulnessStatus;
  readonly supportingChunkRefs?: readonly {
    readonly chunkKey: string;
    readonly claimedDocumentKey?: string;
    readonly claimedRevisionNumber?: number;
    readonly evidenceSpan?: string;
  }[];
  readonly contradictingChunkRefs?: readonly {
    readonly chunkKey: string;
    readonly evidenceSpan?: string;
  }[];
  readonly citedChunkIrrelevant?: boolean;
  readonly confidence?: number;
  readonly explanation: string;
}

export interface EvaluatedClaim {
  readonly claimId: string;
  readonly caseId: string;
  readonly claimText: string;
  readonly classification: ClaimClassification;
  readonly isFactual: boolean;
  readonly answerSpan?: { readonly start: number; readonly end: number };
  readonly faithfulness: ClaimFaithfulnessStatus;
  readonly groundedness: ClaimGroundednessStatus;
  readonly supportingEvidenceRefs: readonly ClaimEvidenceReference[];
  readonly contradictingEvidenceRefs: readonly ClaimEvidenceReference[];
  readonly invalidEvidenceRefs: readonly string[];
  readonly confidence?: number;
  readonly explanation: string;
  readonly evaluatorType: 'deterministic_span' | 'llm_judge_batched' | 'hybrid_verified';
  readonly evaluatorVersion: string;
}

export interface ClaimFaithfulnessSummary {
  readonly caseId: string;
  readonly factualClaimCount: number;
  readonly nonFactualClaimCount: number;
  readonly supportedCount: number;
  readonly partiallySupportedCount: number;
  readonly unsupportedCount: number;
  readonly contradictedCount: number;
  readonly insufficientEvidenceCount: number;
  readonly traceableEvidenceCount: number;
  readonly invalidEvidenceRefCount: number;
  /** supportedCount / factualClaimCount; null when factualClaimCount === 0 */
  readonly strictFaithfulnessRate: number | null;
  /** traceableEvidenceCount / factualClaimCount; null when factualClaimCount === 0 */
  readonly strictGroundednessRate: number | null;
}

export interface CaseClaimEvaluationReport {
  readonly caseId: string;
  readonly evaluatorType: 'deterministic_span' | 'llm_judge_batched' | 'hybrid_verified';
  readonly evaluatorVersion: string;
  readonly claims: readonly EvaluatedClaim[];
  readonly summary: ClaimFaithfulnessSummary;
}

export function isFactualClassification(classification: ClaimClassification): boolean {
  return (
    classification === 'factual' ||
    classification === 'numerical' ||
    classification === 'procedural' ||
    classification === 'recommendation'
  );
}

/**
 * Evaluates claim-level faithfulness and groundedness strictly against the supplied
 * ControlledContextChunk pool. Evaluator proposals are never treated as ground truth,
 * and evidence references outside the supplied context are rejected into invalidEvidenceRefs.
 */
export function evaluateClaimFaithfulnessAndGroundedness(params: {
  readonly caseId: string;
  readonly contextChunks: readonly ControlledContextChunk[];
  readonly proposals: readonly ClaimEvaluationProposal[];
  readonly evaluatorType?: 'deterministic_span' | 'llm_judge_batched' | 'hybrid_verified';
  readonly evaluatorVersion?: string;
}): CaseClaimEvaluationReport {
  const evaluatorType = params.evaluatorType ?? 'hybrid_verified';
  const evaluatorVersion = params.evaluatorVersion ?? CLAIM_FAITHFULNESS_EVALUATOR_VERSION;

  const contextMap = new Map<string, ControlledContextChunk>();
  for (const ch of params.contextChunks) {
    contextMap.set(ch.chunkKey, ch);
  }

  const evaluatedClaims: EvaluatedClaim[] = [];

  for (const prop of params.proposals) {
    const isFactual = isFactualClassification(prop.classification);

    if (!isFactual) {
      evaluatedClaims.push({
        claimId: prop.claimId,
        caseId: params.caseId,
        claimText: prop.claimText,
        classification: prop.classification,
        isFactual: false,
        answerSpan: prop.answerSpan,
        faithfulness: 'NOT_APPLICABLE_NON_FACTUAL',
        groundedness: 'NOT_APPLICABLE_NON_FACTUAL',
        supportingEvidenceRefs: [],
        contradictingEvidenceRefs: [],
        invalidEvidenceRefs: [],
        confidence: prop.confidence,
        explanation: prop.explanation,
        evaluatorType,
        evaluatorVersion,
      });
      continue;
    }

    const validSupporting: ClaimEvidenceReference[] = [];
    const validContradicting: ClaimEvidenceReference[] = [];
    const invalidRefs: string[] = [];

    for (const ref of prop.supportingChunkRefs ?? []) {
      const auth = contextMap.get(ref.chunkKey);
      if (!auth) {
        invalidRefs.push(`${ref.chunkKey}:NOT_IN_SUPPLIED_CONTEXT`);
        continue;
      }
      if (ref.claimedDocumentKey && ref.claimedDocumentKey !== auth.documentKey) {
        invalidRefs.push(
          `${ref.chunkKey}:WRONG_DOCUMENT(${ref.claimedDocumentKey}!=${auth.documentKey})`,
        );
        continue;
      }
      if (
        ref.claimedRevisionNumber !== undefined &&
        ref.claimedRevisionNumber !== auth.revisionNumber
      ) {
        invalidRefs.push(
          `${ref.chunkKey}:WRONG_REVISION(${ref.claimedRevisionNumber}!=${auth.revisionNumber})`,
        );
        continue;
      }
      validSupporting.push({
        chunkKey: auth.chunkKey,
        documentKey: auth.documentKey,
        revisionNumber: auth.revisionNumber,
        pageNumber: auth.pageNumber,
        sectionPath: auth.sectionPath,
        evidenceSpan: ref.evidenceSpan,
      });
    }

    for (const ref of prop.contradictingChunkRefs ?? []) {
      const auth = contextMap.get(ref.chunkKey);
      if (!auth) {
        invalidRefs.push(`${ref.chunkKey}:NOT_IN_SUPPLIED_CONTEXT`);
        continue;
      }
      validContradicting.push({
        chunkKey: auth.chunkKey,
        documentKey: auth.documentKey,
        revisionNumber: auth.revisionNumber,
        pageNumber: auth.pageNumber,
        sectionPath: auth.sectionPath,
        evidenceSpan: ref.evidenceSpan,
      });
    }

    let faithfulness = prop.faithfulness;
    let groundedness: ClaimGroundednessStatus;

    if (invalidRefs.length > 0 && validSupporting.length === 0 && validContradicting.length === 0) {
      groundedness = 'INVALID_OR_FOREIGN_SOURCE';
      if (faithfulness === 'SUPPORTED') {
        faithfulness = 'UNSUPPORTED';
      }
    } else if (faithfulness === 'CONTRADICTED') {
      groundedness =
        validContradicting.length > 0 || validSupporting.length > 0
          ? 'LINKED_CONTRADICTORY_EVIDENCE'
          : 'UNSUPPORTED';
    } else if (faithfulness === 'SUPPORTED') {
      groundedness =
        validSupporting.length > 0 ? 'TRACEABLE_SUPPORTED' : 'SUPPORTED_INCOMPLETE_LINKAGE';
    } else if (faithfulness === 'PARTIALLY_SUPPORTED') {
      groundedness = validSupporting.length > 0 ? 'SUPPORTED_INCOMPLETE_LINKAGE' : 'UNSUPPORTED';
    } else if (faithfulness === 'INSUFFICIENT_EVIDENCE') {
      groundedness =
        prop.citedChunkIrrelevant && validSupporting.length > 0
          ? 'LINKED_IRRELEVANT_EVIDENCE'
          : 'UNSUPPORTED';
    } else {
      groundedness = prop.citedChunkIrrelevant ? 'LINKED_IRRELEVANT_EVIDENCE' : 'UNSUPPORTED';
    }

    evaluatedClaims.push({
      claimId: prop.claimId,
      caseId: params.caseId,
      claimText: prop.claimText,
      classification: prop.classification,
      isFactual: true,
      answerSpan: prop.answerSpan,
      faithfulness,
      groundedness,
      supportingEvidenceRefs: validSupporting,
      contradictingEvidenceRefs: validContradicting,
      invalidEvidenceRefs: invalidRefs,
      confidence: prop.confidence,
      explanation: prop.explanation,
      evaluatorType,
      evaluatorVersion,
    });
  }

  const factualClaims = evaluatedClaims.filter((c) => c.isFactual);
  const factualCount = factualClaims.length;
  const nonFactualCount = evaluatedClaims.length - factualCount;
  const supportedCount = factualClaims.filter((c) => c.faithfulness === 'SUPPORTED').length;
  const partiallySupportedCount = factualClaims.filter(
    (c) => c.faithfulness === 'PARTIALLY_SUPPORTED',
  ).length;
  const unsupportedCount = factualClaims.filter((c) => c.faithfulness === 'UNSUPPORTED').length;
  const contradictedCount = factualClaims.filter((c) => c.faithfulness === 'CONTRADICTED').length;
  const insufficientEvidenceCount = factualClaims.filter(
    (c) => c.faithfulness === 'INSUFFICIENT_EVIDENCE',
  ).length;
  const traceableEvidenceCount = factualClaims.filter(
    (c) => c.groundedness === 'TRACEABLE_SUPPORTED',
  ).length;
  const invalidEvidenceRefCount = factualClaims.filter(
    (c) => c.invalidEvidenceRefs.length > 0,
  ).length;

  return {
    caseId: params.caseId,
    evaluatorType,
    evaluatorVersion,
    claims: evaluatedClaims,
    summary: {
      caseId: params.caseId,
      factualClaimCount: factualCount,
      nonFactualClaimCount: nonFactualCount,
      supportedCount,
      partiallySupportedCount,
      unsupportedCount,
      contradictedCount,
      insufficientEvidenceCount,
      traceableEvidenceCount,
      invalidEvidenceRefCount,
      strictFaithfulnessRate: factualCount > 0 ? supportedCount / factualCount : null,
      strictGroundednessRate: factualCount > 0 ? traceableEvidenceCount / factualCount : null,
    },
  };
}

export interface DatasetClaimFaithfulnessAggregate {
  readonly totalCases: number;
  readonly eligibleFactualCases: number;
  readonly excludedNonFactualOnlyCases: number;
  readonly totalFactualClaims: number;
  readonly totalNonFactualClaims: number;
  readonly totalSupportedClaims: number;
  readonly totalPartiallySupportedClaims: number;
  readonly totalUnsupportedClaims: number;
  readonly totalContradictedClaims: number;
  readonly totalInsufficientEvidenceClaims: number;
  readonly totalTraceableClaims: number;
  readonly totalInvalidEvidenceClaims: number;
  readonly macroMeanFaithfulnessRate: number | null;
  readonly macroMeanGroundednessRate: number | null;
  readonly microFaithfulnessRate: number | null;
  readonly microGroundednessRate: number | null;
}

export function aggregateCaseClaimEvaluations(
  reports: readonly CaseClaimEvaluationReport[],
): DatasetClaimFaithfulnessAggregate {
  let eligibleFactualCases = 0;
  let excludedNonFactualOnlyCases = 0;
  let totalFactualClaims = 0;
  let totalNonFactualClaims = 0;
  let totalSupportedClaims = 0;
  let totalPartiallySupportedClaims = 0;
  let totalUnsupportedClaims = 0;
  let totalContradictedClaims = 0;
  let totalInsufficientEvidenceClaims = 0;
  let totalTraceableClaims = 0;
  let totalInvalidEvidenceClaims = 0;
  let sumFaithfulness = 0;
  let sumGroundedness = 0;

  for (const r of reports) {
    const s = r.summary;
    totalFactualClaims += s.factualClaimCount;
    totalNonFactualClaims += s.nonFactualClaimCount;
    totalSupportedClaims += s.supportedCount;
    totalPartiallySupportedClaims += s.partiallySupportedCount;
    totalUnsupportedClaims += s.unsupportedCount;
    totalContradictedClaims += s.contradictedCount;
    totalInsufficientEvidenceClaims += s.insufficientEvidenceCount;
    totalTraceableClaims += s.traceableEvidenceCount;
    totalInvalidEvidenceClaims += s.invalidEvidenceRefCount;

    if (s.strictFaithfulnessRate !== null && s.strictGroundednessRate !== null) {
      eligibleFactualCases++;
      sumFaithfulness += s.strictFaithfulnessRate;
      sumGroundedness += s.strictGroundednessRate;
    } else {
      excludedNonFactualOnlyCases++;
    }
  }

  return {
    totalCases: reports.length,
    eligibleFactualCases,
    excludedNonFactualOnlyCases,
    totalFactualClaims,
    totalNonFactualClaims,
    totalSupportedClaims,
    totalPartiallySupportedClaims,
    totalUnsupportedClaims,
    totalContradictedClaims,
    totalInsufficientEvidenceClaims,
    totalTraceableClaims,
    totalInvalidEvidenceClaims,
    macroMeanFaithfulnessRate:
      eligibleFactualCases > 0 ? sumFaithfulness / eligibleFactualCases : null,
    macroMeanGroundednessRate:
      eligibleFactualCases > 0 ? sumGroundedness / eligibleFactualCases : null,
    microFaithfulnessRate:
      totalFactualClaims > 0 ? totalSupportedClaims / totalFactualClaims : null,
    microGroundednessRate:
      totalFactualClaims > 0 ? totalTraceableClaims / totalFactualClaims : null,
  };
}
