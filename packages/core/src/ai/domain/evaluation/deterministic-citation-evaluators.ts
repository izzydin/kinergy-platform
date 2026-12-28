import { CaseMetricResult } from './evaluation-contracts';
import {
  evaluateDeterministicGenerationAssertions,
  normalizeSpanishEnglishText,
} from './deterministic-generation-assertions';
import {
  ClaimAttributionSnapshot,
  IRagEvaluator,
  RagEvaluationStatus,
  RagEvaluatorInput,
  RagEvaluatorResult,
} from './rag-evaluator.contracts';

export const DETERMINISTIC_CITATION_EVALUATOR_VERSION = '1.0.0';

/**
 * Mirrors CitationValidatorService.parseClaimAttributions deterministically
 * for inline bracketed citations (e.g., "... [chunk-1, chunk-2].") without
 * importing application/infrastructure services into domain.
 */
export function extractInlineClaimAttributions(
  answer: string,
  includedIds: ReadonlySet<string>,
): readonly ClaimAttributionSnapshot[] {
  const claims: ClaimAttributionSnapshot[] = [];
  if (!answer || answer.trim().length === 0) return claims;

  const claimRegex = /([^.!?\n]+(?:\[[^\]]+\])+[.!?]?)/g;
  let match: RegExpExecArray | null;

  while ((match = claimRegex.exec(answer)) !== null) {
    const sentence = match[1]?.trim();
    if (!sentence) continue;

    const cleanClaim = sentence
      .replace(/\s*\[[^\]]+\]\s*/g, ' ')
      .replace(/[.!?]+$/, '')
      .trim();
    if (!cleanClaim) continue;

    const bracketMatch = /\[([^\]]+)\]/g;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = bracketMatch.exec(sentence)) !== null) {
      const rawIds = tagMatch[1]?.split(/[,;\s]+/) ?? [];
      for (const rawId of rawIds) {
        const chunkId = rawId.trim();
        if (!chunkId) continue;
        claims.push({
          claim: cleanClaim,
          chunkId,
          isVerified: includedIds.has(chunkId),
        });
      }
    }
  }

  return claims;
}

function deduplicateCitations(ids: readonly string[]): {
  readonly unique: readonly string[];
  readonly malformed: readonly string[];
  readonly duplicateCount: number;
} {
  const seen = new Set<string>();
  const unique: string[] = [];
  const malformed: string[] = [];
  let duplicateCount = 0;

  for (const raw of ids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || /\s/.test(trimmed)) {
      malformed.push(String(raw));
      continue;
    }
    if (seen.has(trimmed)) {
      duplicateCount++;
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return { unique, malformed, duplicateCount };
}

/**
 * Evaluates whether citations are present when required and absent when abstention
 * forbids citations.
 */
export class DeterministicCitationPresenceEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_citation_presence';
  public readonly evaluatorVersion = DETERMINISTIC_CITATION_EVALUATOR_VERSION;
  public readonly category = 'CITATION' as const;

  public async evaluate(input: RagEvaluatorInput): Promise<RagEvaluatorResult> {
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
    if (genStatus === 'TIMEOUT' || genStatus === 'CANCELLED' || genStatus === 'FAILED') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { reason: `GENERATION_${genStatus}` },
        durationMs: 0,
      };
    }

    const { unique, duplicateCount, malformed } = deduplicateCitations(
      input.generation.citedChunkIds,
    );
    const citationCount = unique.length;
    const isAbstentionResponse =
      genStatus === 'ABSTAINED' || input.generation.abstentionReason !== null;
    const abstentionExpected = input.answerability?.abstentionExpected ?? false;
    const requireZeroOnAbstention = input.requireZeroCitationsOnAbstention ?? abstentionExpected;

    let passed: boolean;
    let reasonCode: string;

    if (abstentionExpected || isAbstentionResponse) {
      if (requireZeroOnAbstention) {
        passed = citationCount === 0 && malformed.length === 0;
        reasonCode = passed ? 'ABSTENTION_ZERO_CITATIONS_OK' : 'UNEXPECTED_CITATIONS_ON_ABSTENTION';
      } else {
        passed = true;
        reasonCode = 'CITATIONS_OPTIONAL_ON_ABSTENTION';
      }
    } else {
      passed = citationCount > 0;
      reasonCode = passed ? 'CITATIONS_PRESENT_OK' : 'MISSING_REQUIRED_CITATIONS';
    }

    const score = passed ? 1 : 0;
    const metrics: CaseMetricResult[] = [
      {
        metricId: 'citation_presence',
        name: 'Citation Presence',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score },
        explanation: reasonCode,
        evidenceRefs: unique,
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
      evidenceRefs: unique,
      diagnostics: {
        reasonCode,
        totalCitedCount: input.generation.citedChunkIds.length,
        uniqueCitationCount: citationCount,
        duplicateCitationCount: duplicateCount,
        malformedCitationCount: malformed.length,
        abstentionExpected,
        isAbstentionResponse,
      },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates structural citation validity: ID resolution against allowed included context,
 * rejection of excluded/foreign/malformed IDs, and deterministic provenance checks.
 * Structural validity does NOT prove semantic claim support.
 */
export class DeterministicCitationValidityEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_citation_validity';
  public readonly evaluatorVersion = DETERMINISTIC_CITATION_EVALUATOR_VERSION;
  public readonly category = 'CITATION' as const;

  public async evaluate(input: RagEvaluatorInput): Promise<RagEvaluatorResult> {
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

    const { unique, malformed, duplicateCount } = deduplicateCitations(
      input.generation.citedChunkIds,
    );
    const includedSet = new Set(input.generation.contextRef.includedChunkIds);
    const excludedSet = new Set(input.contextSnapshot?.excludedChunkIds ?? []);

    if (unique.length === 0 && malformed.length === 0) {
      const isAbstention =
        input.generation.status === 'ABSTAINED' || input.answerability?.abstentionExpected;
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: isAbstention ? 'NOT_APPLICABLE' : 'FAIL',
        score: isAbstention ? null : 0,
        metrics: isAbstention
          ? []
          : [
              {
                metricId: 'citation_validity_rate',
                name: 'Citation Validity Rate',
                category: 'CITATION',
                version: this.evaluatorVersion,
                scale: { min: 0, max: 1 },
                directionality: 'HIGHER_IS_BETTER',
                value: { status: 'COMPUTED', score: 0 },
                evidenceRefs: [],
              },
            ],
        evidenceRefs: [],
        diagnostics: {
          reasonCode: isAbstention ? 'NO_CITATIONS_ON_ABSTENTION' : 'NO_CITATIONS_PROVIDED',
          totalCitedCount: 0,
          validCitationCount: 0,
          invalidCitationCount: 0,
          duplicateCitationCount: 0,
        },
        durationMs: 0,
      };
    }

    const validCitations: string[] = [];
    const invalidCitations: string[] = [...malformed];
    let excludedCitedCount = 0;

    for (const id of unique) {
      if (includedSet.has(id)) {
        validCitations.push(id);
      } else {
        if (excludedSet.has(id)) excludedCitedCount++;
        invalidCitations.push(id);
      }
    }

    let ownershipAndMetadataPassed = true;
    if (input.contextChunks && input.answerability) {
      const detAssertions = evaluateDeterministicGenerationAssertions({
        caseId: input.caseId,
        generation: input.generation,
        answerability: input.answerability,
        contextChunks: input.contextChunks,
        expectedSources: input.expectedSources ?? [],
        requiredFacts: [],
        prohibitedClaims: [],
      });
      ownershipAndMetadataPassed =
        detAssertions.dimensions.citationOwnership.status !== 'FAIL' &&
        detAssertions.dimensions.citationMetadata.status !== 'FAIL';
    }

    const totalEvaluated = unique.length + malformed.length;
    const validityRate = totalEvaluated > 0 ? validCitations.length / totalEvaluated : 0;
    const allValid = invalidCitations.length === 0 && ownershipAndMetadataPassed;

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'citation_validity_rate',
        name: 'Citation Validity Rate',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: validityRate },
        explanation: `valid=${validCitations.length}/${totalEvaluated} excluded=${excludedCitedCount} duplicates=${duplicateCount}`,
        evidenceRefs: validCitations,
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status: allValid ? 'PASS' : 'FAIL',
      score: validityRate,
      metrics,
      evidenceRefs: validCitations,
      diagnostics: {
        totalCitedCount: input.generation.citedChunkIds.length,
        uniqueCitedCount: unique.length,
        validCitationCount: validCitations.length,
        invalidCitationCount: invalidCitations.length,
        excludedCitedCount,
        duplicateCitationCount: duplicateCount,
        ownershipAndMetadataPassed,
      },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates deterministic source attribution against expectedSources and claimEvidenceLinks,
 * distinguishing: (1) source exists in context, (2) source is allowed, (3) source is expected,
 * and (4) source matches claim-level ground truth.
 */
export class DeterministicSourceAttributionEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_source_attribution';
  public readonly evaluatorVersion = DETERMINISTIC_CITATION_EVALUATOR_VERSION;
  public readonly category = 'CITATION' as const;

  public async evaluate(input: RagEvaluatorInput): Promise<RagEvaluatorResult> {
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

    const expectedSources = input.expectedSources ?? [];
    const requiredExpected = expectedSources.filter((s) => s.requirement === 'required');
    const claimLinks = input.claimEvidenceLinks ?? [];

    if (expectedSources.length === 0 && claimLinks.length === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { reason: 'MISSING_EXPECTED_CITATION_GROUND_TRUTH' },
        durationMs: 0,
      };
    }

    const { unique: citedUnique } = deduplicateCitations(input.generation.citedChunkIds);
    const includedSet = new Set(input.generation.contextRef.includedChunkIds);
    const expectedChunkKeys = new Set<string>();
    for (const s of expectedSources) {
      if (s.chunkKey) expectedChunkKeys.add(s.chunkKey);
    }
    for (const link of claimLinks) {
      for (const ck of link.supportingChunkKeys) {
        expectedChunkKeys.add(ck);
      }
    }

    const requiredChunkKeys = requiredExpected
      .map((s) => s.chunkKey)
      .filter((k): k is string => Boolean(k));

    const matchedExpected = citedUnique.filter(
      (id) => includedSet.has(id) && expectedChunkKeys.has(id),
    );
    const validButUnexpected = citedUnique.filter(
      (id) => includedSet.has(id) && !expectedChunkKeys.has(id),
    );
    const missingRequired = requiredChunkKeys.filter((k) => !citedUnique.includes(k));

    const expectedRecall =
      requiredChunkKeys.length > 0
        ? requiredChunkKeys.filter((k) => citedUnique.includes(k)).length / requiredChunkKeys.length
        : matchedExpected.length > 0 || expectedChunkKeys.size === 0
          ? 1
          : 0;

    const attributionPrecision =
      citedUnique.length > 0 ? matchedExpected.length / citedUnique.length : 0;

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'expected_source_recall',
        name: 'Expected Source Recall',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: expectedRecall },
        evidenceRefs: matchedExpected,
      },
      {
        metricId: 'correct_source_attribution_rate',
        name: 'Correct Source Attribution Rate',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: attributionPrecision },
        evidenceRefs: matchedExpected,
      },
    ];

    const passed =
      missingRequired.length === 0 && validButUnexpected.length === 0 && matchedExpected.length > 0;
    const status: RagEvaluationStatus = passed ? 'PASS' : 'FAIL';

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status,
      score: attributionPrecision,
      metrics,
      evidenceRefs: matchedExpected,
      diagnostics: {
        totalCitedCount: citedUnique.length,
        matchedExpectedCount: matchedExpected.length,
        validButUnexpectedCount: validButUnexpected.length,
        missingRequiredCount: missingRequired.length,
      },
      durationMs: 0,
    };
  }
}

/**
 * Evaluates deterministic citation completeness and structural unsupported-claim checks
 * when explicit claimEvidenceLinks exist. Returns NOT_APPLICABLE when claim-level
 * ground truth is unavailable (never masquerades as semantic hallucination detection).
 */
export class DeterministicCitationCompletenessEvaluator implements IRagEvaluator {
  public readonly evaluatorId = 'deterministic_citation_completeness';
  public readonly evaluatorVersion = DETERMINISTIC_CITATION_EVALUATOR_VERSION;
  public readonly category = 'CITATION' as const;

  public async evaluate(input: RagEvaluatorInput): Promise<RagEvaluatorResult> {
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

    const claimLinks = input.claimEvidenceLinks ?? [];
    if (claimLinks.length === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        status: 'NOT_APPLICABLE',
        score: null,
        metrics: [],
        evidenceRefs: [],
        diagnostics: { reason: 'MISSING_CLAIM_LEVEL_GROUND_TRUTH' },
        durationMs: 0,
      };
    }

    const includedSet = new Set(input.generation.contextRef.includedChunkIds);
    const attributions =
      input.claimAttributions ??
      extractInlineClaimAttributions(input.generation.answer, includedSet);

    let coveredClaims = 0;
    let unsupportedClaims = 0;
    const matchedSources: string[] = [];

    for (const expectedLink of claimLinks) {
      const normExpected = normalizeSpanishEnglishText(expectedLink.claimSummary);
      const matchingAttribs = attributions.filter((a) => {
        const normAttr = normalizeSpanishEnglishText(a.claim);
        return (
          normAttr.includes(normExpected) ||
          normExpected.includes(normAttr) ||
          expectedLink.supportingChunkKeys.includes(a.chunkId)
        );
      });

      const validMatching = matchingAttribs.filter(
        (a) => a.isVerified && expectedLink.supportingChunkKeys.includes(a.chunkId),
      );

      if (validMatching.length > 0) {
        coveredClaims++;
        for (const v of validMatching) {
          if (!matchedSources.includes(v.chunkId)) matchedSources.push(v.chunkId);
        }
      } else {
        unsupportedClaims++;
      }
    }

    const completenessRate = coveredClaims / claimLinks.length;
    const unsupportedRate = unsupportedClaims / claimLinks.length;

    const metrics: CaseMetricResult[] = [
      {
        metricId: 'citation_completeness_rate',
        name: 'Citation Completeness Rate',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value: { status: 'COMPUTED', score: completenessRate },
        evidenceRefs: matchedSources,
      },
      {
        metricId: 'structural_unsupported_claim_rate',
        name: 'Structural Unsupported Claim Rate',
        category: 'CITATION',
        version: this.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'LOWER_IS_BETTER',
        value: { status: 'COMPUTED', score: unsupportedRate },
        evidenceRefs: [],
      },
    ];

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      status: unsupportedClaims === 0 ? 'PASS' : 'FAIL',
      score: completenessRate,
      metrics,
      evidenceRefs: matchedSources,
      diagnostics: {
        expectedClaimCount: claimLinks.length,
        observedAttributionCount: attributions.length,
        coveredClaims,
        unsupportedClaims,
      },
      durationMs: 0,
    };
  }
}
