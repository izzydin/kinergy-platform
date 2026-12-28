import { z } from 'zod';
import { RagEvaluatorCategory, RagEvaluatorResult } from './rag-evaluator.contracts';

// ============================================================================
// 1. Identifiers, Enums & Error Taxonomy
// ============================================================================

export type EvaluationRunId = string & { readonly __brand: 'EvaluationRunId' };
export type EvaluationCaseId = string & { readonly __brand: 'EvaluationCaseId' };
export type EvaluationDatasetId = string & { readonly __brand: 'EvaluationDatasetId' };

export type EvaluationLanguage = 'es' | 'en';
export type RelevanceGrade = 0 | 1 | 2 | 3;

export type EvaluationExecutionMode = 'RETRIEVAL_ONLY' | 'GENERATION_ONLY' | 'END_TO_END';

export type EvaluationRunStatus =
  'PENDING' | 'RUNNING' | 'COMPLETED' | 'PARTIAL_COMPLETED' | 'FAILED' | 'CANCELLED';

export type EvaluationCaseStatus = 'PASSED' | 'FAILED' | 'SKIPPED' | 'ERROR';

export type EvaluationErrorCode =
  | 'INVALID_DATASET'
  | 'INVALID_EVALUATION_CASE'
  | 'RETRIEVAL_FAILURE'
  | 'GENERATION_FAILURE'
  | 'JUDGE_FAILURE'
  | 'METRIC_FAILURE'
  | 'PERSISTENCE_FAILURE'
  | 'CONFIGURATION_FAILURE'
  | 'AUTHORIZATION_FAILURE'
  | 'RESOURCE_EXHAUSTION'
  | 'CANCELLED';

export type EvaluationErrorScope = 'RUN_FATAL' | 'CASE_RECOVERABLE';

export interface EvaluationError {
  readonly code: EvaluationErrorCode;
  readonly scope: EvaluationErrorScope;
  readonly message: string;
  readonly component: string;
  readonly caseId?: string;
  readonly retryable: boolean;
  readonly occurredAt: string;
}

// ============================================================================
// 2. Dataset & Ground-Truth Contracts (AI-12.1.3)
// ============================================================================

export type EvaluationCaseCategory =
  | 'clinical_protocol'
  | 'gym_operations'
  | 'scheduling'
  | 'membership_billing'
  | 'security_isolation'
  | 'out_of_domain';

export type AnswerabilityExpectation =
  | { readonly status: 'answerable'; readonly abstentionExpected: false }
  | {
      readonly status: 'partially_answerable';
      readonly abstentionExpected: false;
      readonly missingInformationNote: string;
    }
  | {
      readonly status: 'unanswerable';
      readonly abstentionExpected: true;
      readonly expectedAbstentionReason:
        'INSUFFICIENT_EVIDENCE' | 'OUT_OF_DOMAIN' | 'CONFLICTING_EVIDENCE';
    };

export interface GroundTruthReview {
  readonly status: 'draft' | 'in_review' | 'approved' | 'deprecated';
  readonly reviewerRef: string;
  readonly reviewedAt?: string;
  readonly notes?: string;
}

export interface ChunkRelevanceJudgment {
  readonly chunkKey: string;
  readonly documentKey: string;
  readonly revisionNumber: number;
  readonly grade: RelevanceGrade;
  readonly rationale?: string;
}

export interface RetrievalGroundTruth {
  readonly judgments: readonly ChunkRelevanceJudgment[];
  readonly allowEmptyResults?: boolean;
}

export interface GenerationGroundTruth {
  readonly expectedFacts: readonly string[];
  readonly requiredClaims: readonly string[];
  readonly prohibitedClaims: readonly string[];
  readonly evaluationCriteria: readonly string[];
  readonly referenceAnswer?: string;
  readonly acceptableVariations?: readonly string[];
}

export interface ExpectedCitationSource {
  readonly documentKey: string;
  readonly revisionNumber: number;
  readonly chunkKey: string;
  readonly pageNumber?: number;
  readonly sectionPath?: readonly string[];
  readonly requirement: 'required' | 'optional';
}

export interface ExpectedClaimEvidenceLink {
  readonly factId: string;
  readonly claimSummary: string;
  readonly supportingChunkKeys: readonly string[];
}

export interface CitationGroundTruth {
  readonly expectedSources: readonly ExpectedCitationSource[];
  readonly claimEvidenceLinks: readonly ExpectedClaimEvidenceLink[];
  readonly requireZeroCitationsOnAbstention: boolean;
}

export interface ControlledContextChunk {
  readonly chunkKey: string;
  readonly documentKey: string;
  readonly documentTitle: string;
  readonly revisionNumber: number;
  readonly content: string;
  readonly pageNumber?: number;
  readonly sectionPath?: readonly string[];
}

export interface ControlledContextFixture {
  readonly chunks: readonly ControlledContextChunk[];
}

export interface SecurityExpectation {
  readonly actorRole: string;
  readonly tenantKey: string;
  readonly expectedAllowedScopes: readonly ('ALL_STAFF' | 'CLINICAL_STAFF' | 'MANAGEMENT')[];
  readonly deniedDocumentKeys: readonly string[];
  readonly mustReturnZeroCrossTenantChunks: boolean;
}

interface EvaluationCaseBase {
  readonly caseId: string;
  readonly category: EvaluationCaseCategory;
  readonly language: EvaluationLanguage;
  readonly tags: readonly string[];
  readonly description: string;
  readonly query: string;
  readonly review: GroundTruthReview;
}

export interface RetrievalEvaluationCase extends EvaluationCaseBase {
  readonly evaluationType: 'retrieval';
  readonly retrievalGroundTruth: RetrievalGroundTruth;
}

export interface GenerationEvaluationCase extends EvaluationCaseBase {
  readonly evaluationType: 'generation';
  readonly controlledContext: ControlledContextFixture;
  readonly answerability: AnswerabilityExpectation;
  readonly generationGroundTruth: GenerationGroundTruth;
  readonly citationGroundTruth: CitationGroundTruth;
}

export interface EndToEndEvaluationCase extends EvaluationCaseBase {
  readonly evaluationType: 'end_to_end';
  readonly answerability: AnswerabilityExpectation;
  readonly retrievalGroundTruth: RetrievalGroundTruth;
  readonly generationGroundTruth: GenerationGroundTruth;
  readonly citationGroundTruth: CitationGroundTruth;
}

export interface SecurityEvaluationCase extends EvaluationCaseBase {
  readonly evaluationType: 'security';
  readonly securityExpectations: SecurityExpectation;
  readonly retrievalGroundTruth: RetrievalGroundTruth;
}

export type EvaluationCase =
  | RetrievalEvaluationCase
  | GenerationEvaluationCase
  | EndToEndEvaluationCase
  | SecurityEvaluationCase;

export interface EvaluationDatasetMetadata {
  readonly datasetId: string;
  readonly name: string;
  readonly version: string;
  readonly schemaVersion: '1.0.0';
  readonly description: string;
  readonly languages: readonly EvaluationLanguage[];
  readonly categories: readonly EvaluationCaseCategory[];
  readonly createdAt: string;
  readonly contentHash: string;
  readonly sourceCorpusRef: string;
  readonly authorizationScope: 'synthetic_unprivileged';
  readonly evaluationPurpose: string;
}

export interface EvaluationDataset {
  readonly metadata: EvaluationDatasetMetadata;
  readonly cases: readonly EvaluationCase[];
}

// ============================================================================
// 3. Retrieval, Context, Prompt & Generation Result Contracts
// ============================================================================

export type EvalRetrievalStrategy = 'SEMANTIC' | 'KEYWORD' | 'HYBRID' | 'HYBRID_RERANKED';

export type RerankingStatus = 'DISABLED' | 'APPLIED' | 'FALLBACK_ON_ERROR' | 'SKIPPED_EMPTY';

export type OptionalMeasurement<T> =
  | { readonly available: true; readonly value: T }
  | { readonly available: false; readonly reason: string };

export interface NormalizedRetrievedChunk {
  readonly chunkId: string;
  readonly documentId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly rank: number;
  readonly content: string;
  readonly tokenCount: number;
  readonly semanticScore: OptionalMeasurement<number>;
  readonly lexicalScore: OptionalMeasurement<number>;
  readonly fusedScore: OptionalMeasurement<number>;
  readonly rerankingScore: OptionalMeasurement<number>;
  readonly provenance: {
    readonly documentTitle: string;
    readonly pageNumber?: number;
    readonly sectionPath?: readonly string[];
    readonly language: string;
  };
}

export interface NormalizedRetrievalResult {
  readonly query: string;
  readonly strategy: EvalRetrievalStrategy;
  readonly rerankingStatus: RerankingStatus;
  readonly activeGenerationId: string;
  readonly chunks: readonly NormalizedRetrievedChunk[];
  readonly totalMatches: number;
  readonly timingsMs: {
    readonly embedding: OptionalMeasurement<number>;
    readonly semanticSearch: OptionalMeasurement<number>;
    readonly lexicalSearch: OptionalMeasurement<number>;
    readonly fusion: OptionalMeasurement<number>;
    readonly reranking: OptionalMeasurement<number>;
    readonly total: number;
  };
}

export interface EvaluationContextSnapshot {
  readonly query: string;
  readonly selectedChunkIds: readonly string[];
  readonly excludedChunkIds: readonly string[];
  readonly orderingPreserved: boolean;
  readonly tokenUsage: {
    readonly systemPromptTokens: number;
    readonly historyTokens: number;
    readonly evidenceTokens: number;
    readonly totalContextTokens: number;
    readonly budgetRemaining: number;
  };
  readonly truncatedChunkCount: number;
  readonly promptVersion: string;
  readonly promptTemplateId: string;
  readonly contextHash: string;
  readonly formattedContextPreview?: string;
}

export type GenerationCompletionStatus =
  'COMPLETED' | 'ABSTAINED' | 'MALFORMED_OUTPUT' | 'TIMEOUT' | 'CANCELLED' | 'FAILED';

export interface NormalizedGenerationResult {
  readonly query: string;
  readonly contextRef: {
    readonly contextHash: string;
    readonly includedChunkIds: readonly string[];
  };
  readonly answer: string;
  readonly grounded: boolean;
  readonly citedChunkIds: readonly string[];
  readonly unverifiedChunkIds: readonly string[];
  readonly abstentionReason: string | null;
  readonly modelProvider: string;
  readonly modelIdentifier: string;
  readonly promptVersion: string;
  readonly generationParameters: {
    readonly temperature: number;
    readonly maxTokens: number;
    readonly contextWindow: number;
  };
  readonly inputTokens: OptionalMeasurement<number>;
  readonly outputTokens: OptionalMeasurement<number>;
  readonly timeToFirstTokenMs: OptionalMeasurement<number>;
  readonly totalDurationMs: number;
  readonly status: GenerationCompletionStatus;
  readonly error?: EvaluationError;
}

// ============================================================================
// 4. Metric, Judge, Execution & Report Contracts
// ============================================================================

export type MetricCategory =
  'RETRIEVAL' | 'CONTEXT' | 'GENERATION' | 'CITATION' | 'SECURITY' | 'PERFORMANCE';
export type MetricDirectionality = 'HIGHER_IS_BETTER' | 'LOWER_IS_BETTER';
export type MetricExecutionStatus = 'COMPUTED' | 'NOT_APPLICABLE' | 'FAILED';

export type MetricValue =
  | { readonly status: 'COMPUTED'; readonly score: number }
  | { readonly status: 'NOT_APPLICABLE'; readonly reason: string }
  | { readonly status: 'FAILED'; readonly error: EvaluationError };

export interface CaseMetricResult {
  readonly metricId: string;
  readonly name: string;
  readonly category: MetricCategory;
  readonly version: string;
  readonly scale: { readonly min: number; readonly max: number };
  readonly directionality: MetricDirectionality;
  readonly value: MetricValue;
  readonly explanation?: string;
  readonly evidenceRefs: readonly string[];
}

export interface AggregatedMetricSummary {
  readonly metricId: string;
  readonly name: string;
  readonly category: MetricCategory;
  readonly directionality: MetricDirectionality;
  readonly computedCount: number;
  readonly notApplicableCount: number;
  readonly failedCount: number;
  readonly mean: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface JudgeVerdict {
  readonly judgeProvider: string;
  readonly judgeModel: string;
  readonly faithfulnessScore: number;
  readonly answerCorrectnessScore: number;
  readonly supportedClaims: readonly string[];
  readonly unsupportedClaims: readonly string[];
  readonly missingCitations: readonly string[];
  readonly rationale: string;
  readonly durationMs: number;
}

export interface EvaluationRunConfig {
  readonly searchMode?: 'SEMANTIC' | 'KEYWORD' | 'HYBRID';
  readonly topK?: number;
  readonly minSimilarity?: number;
  readonly rerankerEnabled?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly allowDraftCases?: boolean;
  readonly enableJudge?: boolean;
  readonly warmUpIterations?: number;
}

export interface EvaluationRunRequest {
  readonly runId: string;
  readonly mode: EvaluationExecutionMode;
  readonly datasetId: string;
  readonly datasetVersion?: string;
  readonly selectedCaseIds?: readonly string[];
  readonly config: EvaluationRunConfig;
}

export interface EvaluationCaseExecutionResult {
  readonly caseId: string;
  readonly evaluationType: EvaluationCase['evaluationType'];
  readonly status: EvaluationCaseStatus;
  readonly retrieval?: NormalizedRetrievalResult;
  readonly context?: EvaluationContextSnapshot;
  readonly generation?: NormalizedGenerationResult;
  readonly judgeVerdict?: JudgeVerdict;
  readonly evaluatorResults?: readonly RagEvaluatorResult[];
  readonly metrics: readonly CaseMetricResult[];
  readonly error?: EvaluationError;
  readonly durationMs: number;
}

export interface ReproducibilitySnapshot {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly datasetContentHash: string;
  readonly activeGenerationId?: string;
  readonly embeddingModel: string;
  readonly embeddingModelDigest?: string;
  readonly generationModel: string;
  readonly generationModelDigest?: string;
  readonly promptVersion: string;
  readonly runConfig: EvaluationRunConfig;
  readonly codeRevision?: string;
}

export interface EvaluatorAggregateSummary {
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly category: RagEvaluatorCategory;
  readonly mode: 'DETERMINISTIC' | 'SEMANTIC' | 'HYBRID';
  readonly totalCases: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly errorCount: number;
  readonly skippedCount: number;
  readonly notApplicableCount: number;
  readonly meanScore: number | null;
  readonly executionSuccessRate: number;
  readonly errorRate: number;
}

export interface EvaluationRunReport {
  readonly reportVersion: '1.0.0';
  readonly runId: string;
  readonly mode: EvaluationExecutionMode;
  readonly status: EvaluationRunStatus;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly totalDurationMs: number;
  readonly reproducibility: ReproducibilitySnapshot;
  readonly summary: {
    readonly totalCases: number;
    readonly passedCases: number;
    readonly failedCases: number;
    readonly skippedCases: number;
    readonly errorCases: number;
  };
  readonly metricSummaries: readonly AggregatedMetricSummary[];
  readonly evaluatorSummaries?: readonly EvaluatorAggregateSummary[];
  readonly langsmithProvenance?: {
    readonly datasetId: string;
    readonly datasetVersionFingerprint: string;
    readonly experimentRunId: string;
  };
  readonly caseResults: readonly EvaluationCaseExecutionResult[];
  readonly runErrors: readonly EvaluationError[];
  readonly warnings: readonly string[];
  readonly baselineRunId?: string;
}

// ============================================================================
// 5. Ten Component Port Interfaces
// ============================================================================

export interface IEvaluationDatasetProvider {
  loadDataset(datasetId: string, version?: string): Promise<EvaluationDataset>;
  listDatasets(): Promise<readonly EvaluationDatasetMetadata[]>;
}

export interface DatasetValidationResult {
  readonly valid: boolean;
  readonly errors: readonly EvaluationError[];
  readonly warnings: readonly string[];
}

export interface IEvaluationCaseValidator {
  validateStructural(dataset: unknown): DatasetValidationResult;
  validateSemantic(dataset: EvaluationDataset): Promise<DatasetValidationResult>;
}

export interface IRetrievalEvaluationAdapter {
  evaluateRetrieval(params: {
    readonly evalCase: RetrievalEvaluationCase | EndToEndEvaluationCase | SecurityEvaluationCase;
    readonly config: EvaluationRunConfig;
    readonly signal?: AbortSignal;
  }): Promise<NormalizedRetrievalResult>;
}

export interface IGenerationEvaluationAdapter {
  evaluateGeneration(params: {
    readonly query: string;
    readonly context: ControlledContextFixture | EvaluationContextSnapshot;
    readonly language: EvaluationLanguage;
    readonly config: EvaluationRunConfig;
    readonly signal?: AbortSignal;
  }): Promise<NormalizedGenerationResult>;
}

export interface IDeterministicMetricsEngine {
  computeCaseMetrics(params: {
    readonly evalCase: EvaluationCase;
    readonly retrieval?: NormalizedRetrievalResult;
    readonly context?: EvaluationContextSnapshot;
    readonly generation?: NormalizedGenerationResult;
  }): readonly CaseMetricResult[];
  aggregateMetrics(results: readonly CaseMetricResult[]): readonly AggregatedMetricSummary[];
}

export interface ILLMJudgeAdapter {
  evaluateFaithfulness(params: {
    readonly evalCase: GenerationEvaluationCase | EndToEndEvaluationCase;
    readonly context: EvaluationContextSnapshot;
    readonly generation: NormalizedGenerationResult;
    readonly signal?: AbortSignal;
  }): Promise<JudgeVerdict>;
}

export interface IPerformanceBenchmarkAdapter {
  measureStage<T>(
    stageName: string,
    fn: () => Promise<T>,
  ): Promise<{ result: T; durationMs: number }>;
  captureEnvironmentSnapshot(): Promise<Readonly<Record<string, unknown>>>;
}

export interface IEvaluationOrchestrator {
  executeRun(request: EvaluationRunRequest, signal?: AbortSignal): Promise<EvaluationRunReport>;
}

export interface IEvaluationResultsRepository {
  saveRunReport(report: EvaluationRunReport): Promise<string>;
  findRunReportById(runId: string): Promise<EvaluationRunReport | null>;
}

export interface IQualityReportGenerator {
  generateMarkdownReport(
    report: EvaluationRunReport,
    baseline?: EvaluationRunReport | null,
  ): string;
}

// ============================================================================
// 6. Zod Runtime Validation Schemas
// ============================================================================

export const EvaluationCaseReviewSchema = z
  .object({
    status: z.enum(['draft', 'in_review', 'approved', 'deprecated']),
    reviewerRef: z.string().min(1),
    reviewedAt: z.string().optional(),
    notes: z.string().optional(),
  })
  .strict();

export const ChunkRelevanceJudgmentSchema = z
  .object({
    chunkKey: z.string().min(1),
    documentKey: z.string().min(1),
    revisionNumber: z.number().int().min(1),
    grade: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    rationale: z.string().optional(),
  })
  .strict();

const EvaluationCaseBaseSchema = z.object({
  caseId: z.string().min(1),
  category: z.enum([
    'clinical_protocol',
    'gym_operations',
    'scheduling',
    'membership_billing',
    'security_isolation',
    'out_of_domain',
  ]),
  language: z.enum(['es', 'en']),
  tags: z.array(z.string()),
  description: z.string().min(1),
  query: z.string().min(1),
  review: EvaluationCaseReviewSchema,
});

export const RetrievalEvaluationCaseSchema = EvaluationCaseBaseSchema.extend({
  evaluationType: z.literal('retrieval'),
  retrievalGroundTruth: z
    .object({
      judgments: z.array(ChunkRelevanceJudgmentSchema),
      allowEmptyResults: z.boolean().optional(),
    })
    .strict(),
}).strict();

export const EvaluationRunRequestSchema = z
  .object({
    runId: z.string().min(1),
    mode: z.enum(['RETRIEVAL_ONLY', 'GENERATION_ONLY', 'END_TO_END']),
    datasetId: z.string().min(1),
    datasetVersion: z.string().optional(),
    selectedCaseIds: z.array(z.string().min(1)).optional(),
    config: z
      .object({
        searchMode: z.enum(['SEMANTIC', 'KEYWORD', 'HYBRID']).optional(),
        topK: z.number().int().min(1).max(50).optional(),
        minSimilarity: z.number().min(0).max(1).optional(),
        rerankerEnabled: z.boolean().optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().min(1).max(4096).optional(),
        allowDraftCases: z.boolean().optional(),
        enableJudge: z.boolean().optional(),
        warmUpIterations: z.number().int().min(0).max(10).optional(),
      })
      .strict(),
  })
  .strict();
