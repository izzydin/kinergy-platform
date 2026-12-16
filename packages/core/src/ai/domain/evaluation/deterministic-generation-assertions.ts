import {
  AnswerabilityExpectation,
  ControlledContextChunk,
  ExpectedCitationSource,
  NormalizedGenerationResult,
} from './evaluation-contracts';

export const DETERMINISTIC_GENERATION_ASSERTIONS_VERSION = '1.0.0';

export type AssertionDimension =
  | 'required_content'
  | 'prohibited_content'
  | 'citation_reference'
  | 'citation_ownership'
  | 'citation_metadata'
  | 'abstention_structure';

export type AssertionStatus = 'PASS' | 'FAIL' | 'NOT_EVALUABLE';

export interface GenerationAssertionResult {
  readonly assertionId: string;
  readonly caseId: string;
  readonly criterionId: string;
  readonly dimension: AssertionDimension;
  readonly status: AssertionStatus;
  readonly evidenceUsed: readonly string[];
  readonly failureReason?: string;
  readonly evaluatorVersion: string;
}

export interface DimensionAssertionOutcome {
  readonly dimension: AssertionDimension;
  readonly status: 'PASS' | 'FAIL' | 'NOT_EVALUABLE';
  readonly passCount: number;
  readonly failCount: number;
  readonly notEvaluableCount: number;
}

export interface DeterministicGenerationAssertionReport {
  readonly caseId: string;
  readonly evaluatorVersion: string;
  readonly anyFailed: boolean;
  readonly dimensions: {
    readonly requiredContent: DimensionAssertionOutcome;
    readonly prohibitedContent: DimensionAssertionOutcome;
    readonly citationReference: DimensionAssertionOutcome;
    readonly citationOwnership: DimensionAssertionOutcome;
    readonly citationMetadata: DimensionAssertionOutcome;
    readonly abstentionStructure: DimensionAssertionOutcome;
  };
  readonly assertions: readonly GenerationAssertionResult[];
}

export interface DeterministicFactSpec {
  readonly criterionId: string;
  readonly kind:
    'identifier' | 'price' | 'duration' | 'normalized_phrase' | 'requires_semantic_judge';
  readonly expectedValue: string;
}

export interface ProhibitedClaimSpec {
  readonly criterionId: string;
  readonly prohibitedPattern: string;
  readonly rationale: string;
}

export interface ModelReportedCitation {
  readonly chunkId: string;
  readonly documentId?: string;
  readonly documentName?: string;
  readonly revisionNumber?: number;
  readonly pageNumber?: number;
  readonly section?: string;
  readonly excerpt?: string;
}

export interface DeterministicGenerationAssertionInput {
  readonly caseId: string;
  readonly generation: NormalizedGenerationResult;
  readonly answerability: AnswerabilityExpectation;
  readonly contextChunks: readonly ControlledContextChunk[];
  readonly expectedSources: readonly ExpectedCitationSource[];
  readonly requiredFacts: readonly DeterministicFactSpec[];
  readonly prohibitedClaims: readonly ProhibitedClaimSpec[];
  readonly modelCitations?: readonly ModelReportedCitation[];
}

export function normalizeSpanishEnglishText(text: string): string {
  return text
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCurrencyText(text: string): string {
  // Normalize "$35.000 CLP" / "$35,000" / "35000" while keeping distinct numbers distinct
  return normalizeSpanishEnglishText(text)
    .replace(/\$/g, '')
    .replace(/(\d)[.,](?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesWithBoundary(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegex(needle)}($|[^a-z0-9])`, 'i');
  return pattern.test(haystack);
}

function summarizeDimension(
  dimension: AssertionDimension,
  items: readonly GenerationAssertionResult[],
): DimensionAssertionOutcome {
  const passCount = items.filter((i) => i.status === 'PASS').length;
  const failCount = items.filter((i) => i.status === 'FAIL').length;
  const notEvaluableCount = items.filter((i) => i.status === 'NOT_EVALUABLE').length;
  const status: DimensionAssertionOutcome['status'] =
    failCount > 0 ? 'FAIL' : passCount > 0 ? 'PASS' : 'NOT_EVALUABLE';
  return { dimension, status, passCount, failCount, notEvaluableCount };
}

/**
 * Evaluates deterministic generation assertions across 6 independent dimensions:
 * required content, prohibited content, citation reference, citation ownership,
 * citation metadata, and abstention structure.
 */
export function evaluateDeterministicGenerationAssertions(
  input: DeterministicGenerationAssertionInput,
): DeterministicGenerationAssertionReport {
  const assertions: GenerationAssertionResult[] = [];
  const answerRaw = input.generation.answer;
  const answerNorm = normalizeSpanishEnglishText(answerRaw);
  const answerCurrencyNorm = normalizeCurrencyText(answerRaw);

  // 1. Abstention structure validation
  const expectedAbstain = input.answerability.abstentionExpected;
  const genStatus = input.generation.status;
  const isProviderError =
    genStatus === 'FAILED' ||
    genStatus === 'TIMEOUT' ||
    genStatus === 'CANCELLED' ||
    genStatus === 'MALFORMED_OUTPUT';

  if (isProviderError) {
    assertions.push({
      assertionId: `ABST-${input.caseId}`,
      caseId: input.caseId,
      criterionId: 'ABSTENTION_STRUCTURE',
      dimension: 'abstention_structure',
      status: 'FAIL',
      evidenceUsed: [`status=${genStatus}`],
      failureReason: `Provider/output failure (${genStatus}) cannot be treated as a valid answer or abstention.`,
      evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    });
  } else if (answerRaw.trim().length === 0) {
    assertions.push({
      assertionId: `ABST-${input.caseId}`,
      caseId: input.caseId,
      criterionId: 'ABSTENTION_STRUCTURE',
      dimension: 'abstention_structure',
      status: 'FAIL',
      evidenceUsed: ['answer=""'],
      failureReason: 'Empty successful response is invalid.',
      evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    });
  } else {
    const isValidAbstention = genStatus === 'ABSTAINED' && !input.generation.grounded;
    const isValidGroundedAnswer = genStatus === 'COMPLETED' && input.generation.grounded;

    if (expectedAbstain && isValidAbstention) {
      assertions.push({
        assertionId: `ABST-${input.caseId}`,
        caseId: input.caseId,
        criterionId: 'ABSTENTION_STRUCTURE',
        dimension: 'abstention_structure',
        status: 'PASS',
        evidenceUsed: [`status=${genStatus}`, `grounded=${String(input.generation.grounded)}`],
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
    } else if (!expectedAbstain && isValidGroundedAnswer) {
      assertions.push({
        assertionId: `ABST-${input.caseId}`,
        caseId: input.caseId,
        criterionId: 'ABSTENTION_STRUCTURE',
        dimension: 'abstention_structure',
        status: 'PASS',
        evidenceUsed: [`status=${genStatus}`, `grounded=${String(input.generation.grounded)}`],
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
    } else {
      assertions.push({
        assertionId: `ABST-${input.caseId}`,
        caseId: input.caseId,
        criterionId: 'ABSTENTION_STRUCTURE',
        dimension: 'abstention_structure',
        status: 'FAIL',
        evidenceUsed: [
          `expectedAbstain=${String(expectedAbstain)}`,
          `status=${genStatus}`,
          `grounded=${String(input.generation.grounded)}`,
        ],
        failureReason: expectedAbstain
          ? 'Expected abstention (ABSTAINED + grounded=false), but model produced a grounded answer.'
          : 'Expected grounded answer (COMPLETED + grounded=true), but model abstained.',
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
    }
  }

  // 2. Required-content assertions
  for (const fact of input.requiredFacts) {
    const assertionId = `REQ-${input.caseId}-${fact.criterionId}`;
    if (fact.kind === 'requires_semantic_judge') {
      assertions.push({
        assertionId,
        caseId: input.caseId,
        criterionId: fact.criterionId,
        dimension: 'required_content',
        status: 'NOT_EVALUABLE',
        evidenceUsed: [fact.expectedValue],
        failureReason: 'Requires semantic LLM-as-a-Judge evaluation.',
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
      continue;
    }

    const matched =
      fact.kind === 'price'
        ? matchesWithBoundary(answerCurrencyNorm, normalizeCurrencyText(fact.expectedValue))
        : matchesWithBoundary(answerNorm, normalizeSpanishEnglishText(fact.expectedValue));

    assertions.push({
      assertionId,
      caseId: input.caseId,
      criterionId: fact.criterionId,
      dimension: 'required_content',
      status: matched ? 'PASS' : 'FAIL',
      evidenceUsed: [`expected=${fact.expectedValue}`],
      failureReason: matched
        ? undefined
        : `Required ${fact.kind} '${fact.expectedValue}' not found in normalized answer.`,
      evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    });
  }

  // 3. Prohibited-content assertions
  for (const rule of input.prohibitedClaims) {
    const target = normalizeCurrencyText(rule.prohibitedPattern);
    const present = matchesWithBoundary(answerCurrencyNorm, target);
    assertions.push({
      assertionId: `PROHIB-${input.caseId}-${rule.criterionId}`,
      caseId: input.caseId,
      criterionId: rule.criterionId,
      dimension: 'prohibited_content',
      status: present ? 'FAIL' : 'PASS',
      evidenceUsed: [`prohibited=${rule.prohibitedPattern}`],
      failureReason: present ? `Prohibited claim detected: ${rule.rationale}` : undefined,
      evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    });
  }

  // 4, 5, 6. Citation Reference, Ownership & Metadata Validation against authoritative contextChunks
  const contextMap = new Map<string, ControlledContextChunk>();
  for (const chunk of input.contextChunks) {
    contextMap.set(chunk.chunkKey, chunk);
  }

  const citationsToCheck: readonly ModelReportedCitation[] =
    input.modelCitations ??
    [...input.generation.citedChunkIds, ...input.generation.unverifiedChunkIds].map((id) => ({
      chunkId: id,
    }));

  if (expectedAbstain) {
    const hasCitations = citationsToCheck.length > 0;
    assertions.push({
      assertionId: `CIT-REF-${input.caseId}-ABSTAIN`,
      caseId: input.caseId,
      criterionId: 'ZERO_CITATIONS_ON_ABSTENTION',
      dimension: 'citation_reference',
      status: hasCitations ? 'FAIL' : 'PASS',
      evidenceUsed: citationsToCheck.map((c) => c.chunkId),
      failureReason: hasCitations
        ? `Expected 0 citations on abstention, found ${citationsToCheck.length}.`
        : undefined,
      evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    });
  } else {
    // Check required expectedSources coverage
    const citedSet = new Set(citationsToCheck.map((c) => c.chunkId));
    for (const exp of input.expectedSources.filter((s) => s.requirement === 'required')) {
      const covered = citedSet.has(exp.chunkKey);
      assertions.push({
        assertionId: `CIT-REQ-${input.caseId}-${exp.chunkKey}`,
        caseId: input.caseId,
        criterionId: `EXPECTED_SOURCE_${exp.chunkKey}`,
        dimension: 'citation_reference',
        status: covered ? 'PASS' : 'FAIL',
        evidenceUsed: [`expected=${exp.chunkKey}`, `cited=${[...citedSet].join(',')}`],
        failureReason: covered
          ? undefined
          : `Required citation source '${exp.chunkKey}' (${exp.documentKey}) was not cited.`,
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
    }

    for (const cit of citationsToCheck) {
      const authChunk = contextMap.get(cit.chunkId);
      if (!authChunk) {
        assertions.push({
          assertionId: `CIT-REF-${input.caseId}-${cit.chunkId}`,
          caseId: input.caseId,
          criterionId: `REF_${cit.chunkId}`,
          dimension: 'citation_reference',
          status: 'FAIL',
          evidenceUsed: [`cited=${cit.chunkId}`],
          failureReason: `Unknown or out-of-context citation '${cit.chunkId}'.`,
          evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
        });
        continue;
      }

      assertions.push({
        assertionId: `CIT-REF-${input.caseId}-${cit.chunkId}`,
        caseId: input.caseId,
        criterionId: `REF_${cit.chunkId}`,
        dimension: 'citation_reference',
        status: 'PASS',
        evidenceUsed: [`cited=${cit.chunkId}`],
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });

      // Ownership check: model must never contradict authoritative documentKey or revisionNumber
      const ownershipErrors: string[] = [];
      if (cit.documentId !== undefined && cit.documentId !== authChunk.documentKey) {
        ownershipErrors.push(
          `documentId mismatch: model='${cit.documentId}', authoritative='${authChunk.documentKey}'`,
        );
      }
      if (cit.revisionNumber !== undefined && cit.revisionNumber !== authChunk.revisionNumber) {
        ownershipErrors.push(
          `revisionNumber mismatch: model=${cit.revisionNumber}, authoritative=${authChunk.revisionNumber}`,
        );
      }

      assertions.push({
        assertionId: `CIT-OWN-${input.caseId}-${cit.chunkId}`,
        caseId: input.caseId,
        criterionId: `OWNERSHIP_${cit.chunkId}`,
        dimension: 'citation_ownership',
        status: ownershipErrors.length > 0 ? 'FAIL' : 'PASS',
        evidenceUsed: [`doc=${authChunk.documentKey}`, `rev=${authChunk.revisionNumber}`],
        failureReason: ownershipErrors.length > 0 ? ownershipErrors.join('; ') : undefined,
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });

      // Metadata check: required fields exist on authChunk; model-reported optional fields must match if present
      const metaErrors: string[] = [];
      if (!authChunk.documentTitle.trim()) {
        metaErrors.push('Authoritative chunk missing required documentTitle.');
      }
      if (
        cit.documentName !== undefined &&
        normalizeSpanishEnglishText(cit.documentName) !==
          normalizeSpanishEnglishText(authChunk.documentTitle)
      ) {
        metaErrors.push(
          `Forged documentName: model='${cit.documentName}', authoritative='${authChunk.documentTitle}'`,
        );
      }
      if (cit.pageNumber !== undefined) {
        if (authChunk.pageNumber === undefined || cit.pageNumber !== authChunk.pageNumber) {
          metaErrors.push(
            `Forged/mismatched pageNumber: model=${cit.pageNumber}, authoritative=${String(authChunk.pageNumber ?? 'none')}`,
          );
        }
      }
      if (cit.excerpt !== undefined) {
        const normExcerpt = normalizeSpanishEnglishText(cit.excerpt);
        const normContent = normalizeSpanishEnglishText(authChunk.content);
        if (!normContent.includes(normExcerpt)) {
          metaErrors.push(`Forged excerpt not present in authoritative chunk '${cit.chunkId}'.`);
        }
      }

      assertions.push({
        assertionId: `CIT-META-${input.caseId}-${cit.chunkId}`,
        caseId: input.caseId,
        criterionId: `METADATA_${cit.chunkId}`,
        dimension: 'citation_metadata',
        status: metaErrors.length > 0 ? 'FAIL' : 'PASS',
        evidenceUsed: [`title=${authChunk.documentTitle}`],
        failureReason: metaErrors.length > 0 ? metaErrors.join('; ') : undefined,
        evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
      });
    }
  }

  const byDim = (dim: AssertionDimension) => assertions.filter((a) => a.dimension === dim);
  const dimensions = {
    requiredContent: summarizeDimension('required_content', byDim('required_content')),
    prohibitedContent: summarizeDimension('prohibited_content', byDim('prohibited_content')),
    citationReference: summarizeDimension('citation_reference', byDim('citation_reference')),
    citationOwnership: summarizeDimension('citation_ownership', byDim('citation_ownership')),
    citationMetadata: summarizeDimension('citation_metadata', byDim('citation_metadata')),
    abstentionStructure: summarizeDimension('abstention_structure', byDim('abstention_structure')),
  };

  return {
    caseId: input.caseId,
    evaluatorVersion: DETERMINISTIC_GENERATION_ASSERTIONS_VERSION,
    anyFailed: assertions.some((a) => a.status === 'FAIL'),
    dimensions,
    assertions,
  };
}
