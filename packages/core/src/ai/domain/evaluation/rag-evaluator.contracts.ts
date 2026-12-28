import {
  AnswerabilityExpectation,
  CaseMetricResult,
  ControlledContextChunk,
  EvaluationContextSnapshot,
  EvaluationError,
  EvaluationLanguage,
  ExpectedCitationSource,
  NormalizedGenerationResult,
  NormalizedRetrievalResult,
} from './evaluation-contracts';
import { GradedJudgmentEntry } from './deterministic-retrieval-metrics';
import { ProhibitedClaimSpec } from './deterministic-generation-assertions';

export type RagEvaluatorCategory = 'RETRIEVAL' | 'GENERATION' | 'CITATION';

export type RagEvaluationStatus = 'PASS' | 'FAIL' | 'ERROR' | 'SKIPPED' | 'NOT_APPLICABLE';

export interface ClaimEvidenceLinkSpec {
  readonly factId: string;
  readonly claimSummary: string;
  readonly supportingChunkKeys: readonly string[];
}

export interface ClaimAttributionSnapshot {
  readonly claim: string;
  readonly chunkId: string;
  readonly isVerified: boolean;
}

export interface RagEvaluatorInput {
  readonly caseId: string;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly query: string;
  readonly language: EvaluationLanguage;
  readonly retrieval?: NormalizedRetrievalResult;
  readonly contextSnapshot?: EvaluationContextSnapshot;
  readonly contextChunks?: readonly ControlledContextChunk[];
  readonly generation?: NormalizedGenerationResult;
  readonly claimAttributions?: readonly ClaimAttributionSnapshot[];
  readonly requireZeroCitationsOnAbstention?: boolean;
  readonly retrievalJudgments?: readonly GradedJudgmentEntry[];
  readonly documentJudgments?: readonly GradedJudgmentEntry[];
  readonly answerability?: AnswerabilityExpectation;
  readonly expectedSources?: readonly ExpectedCitationSource[];
  readonly claimEvidenceLinks?: readonly ClaimEvidenceLinkSpec[];
  readonly evaluationCriteria?: readonly string[];
  readonly requiredClaims?: readonly string[];
  readonly prohibitedClaims?: readonly ProhibitedClaimSpec[];
}

export interface RagEvaluatorResult {
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly category: RagEvaluatorCategory;
  readonly mode: 'DETERMINISTIC' | 'SEMANTIC' | 'HYBRID';
  readonly status: RagEvaluationStatus;
  readonly score: number | null;
  readonly passedThreshold?: number;
  readonly metrics: readonly CaseMetricResult[];
  readonly evidenceRefs: readonly string[];
  readonly diagnostics: Readonly<Record<string, string | number | boolean>>;
  readonly error?: EvaluationError;
  readonly durationMs: number;
}

export interface IRagEvaluator {
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly category: RagEvaluatorCategory;
  evaluate(
    input: RagEvaluatorInput,
    config?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<RagEvaluatorResult>;
}
