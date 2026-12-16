import {
  ChunkRelevanceJudgment,
  EndToEndEvaluationCase,
  EvalRetrievalStrategy,
  EvaluationCaseCategory,
  EvaluationError,
  EvaluationLanguage,
  EvaluationRunConfig,
  IRetrievalEvaluationAdapter,
  NormalizedRetrievalResult,
  NormalizedRetrievedChunk,
  OptionalMeasurement,
  RelevanceGrade,
  RerankingStatus,
  RetrievalEvaluationCase,
  SecurityEvaluationCase,
} from '../../domain/evaluation/evaluation-contracts';
import { RetrievalErrorCode } from '../../domain/enums/retrieval-error-code.enum';
import { RetrievalSearchMode } from '../../domain/enums/retrieval-search-mode.enum';
import { RetrievalDomainException } from '../../domain/exceptions/retrieval.exceptions';
import { RetrievalResult } from '../../domain/models/retrieval-result.model';
import { RetrievedChunk } from '../../domain/models/retrieved-chunk.model';
import {
  ISemanticSearchUseCase,
  RetrievalAuthContext,
  SemanticSearchCommand,
} from '../../ports/inbound/semantic-search.use-case';

export interface DocumentRelevanceExpectation {
  readonly documentId: string;
  readonly revisionId?: string | null;
  readonly grade: RelevanceGrade;
}

export interface RetrievalEvaluationInput {
  readonly caseId: string;
  readonly query: string;
  readonly language: EvaluationLanguage;
  readonly category: EvaluationCaseCategory;
  readonly datasetVersion: string;
  readonly corpusSnapshotId: string;
  readonly expectedDocumentIds: readonly string[];
  readonly documentJudgments: readonly DocumentRelevanceExpectation[];
  readonly chunkJudgments: readonly ChunkRelevanceJudgment[];
  readonly kValues: readonly number[];
  readonly config: EvaluationRunConfig;
  readonly authContext: RetrievalAuthContext;
  readonly executionMetadata: {
    readonly runId: string;
    readonly correlationId: string;
    readonly requestId: string;
  };
  readonly signal?: AbortSignal;
}

export interface NormalizedRetrievedDocument {
  readonly documentId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly documentRank: number;
  readonly firstChunkRank: number;
  readonly matchingChunkIds: readonly string[];
  readonly documentTitle: string;
}

export type RetrievalSuccessStatus =
  'SUCCESS_WITH_RESULTS' | 'SUCCESS_EMPTY' | 'SUCCESS_FEWER_THAN_K';

export type RetrievalFailureStatus =
  | 'INVALID_INPUT'
  | 'AUTHORIZATION_FAILURE'
  | 'TIMEOUT'
  | 'EMBEDDING_FAILURE'
  | 'INFRASTRUCTURE_FAILURE';

export type RetrievalAdapterOutcome =
  | {
      readonly ok: true;
      readonly status: RetrievalSuccessStatus;
      readonly result: NormalizedRetrievalResult;
      readonly documentView: readonly NormalizedRetrievedDocument[];
      readonly adapterDurationMs: number;
      readonly retrievalDurationMs: number;
      readonly configSnapshot: EvaluationRunConfig;
      readonly correlationId: string;
    }
  | {
      readonly ok: false;
      readonly status: RetrievalFailureStatus;
      readonly error: EvaluationError;
      readonly adapterDurationMs: number;
      readonly correlationId: string;
    };

/**
 * Deterministic projection from ranked chunks to unique (documentId, revisionNumber) entries,
 * preserving the first occurrence rank in the authoritative retrieval sequence.
 */
export function projectUniqueDocuments(
  chunks: readonly NormalizedRetrievedChunk[],
): readonly NormalizedRetrievedDocument[] {
  const seen = new Map<string, { doc: NormalizedRetrievedDocument; chunkIds: string[] }>();
  const ordered: Array<{ doc: NormalizedRetrievedDocument; chunkIds: string[] }> = [];

  for (const chunk of chunks) {
    const key = `${chunk.documentId}::${chunk.revisionNumber}`;
    const existing = seen.get(key);
    if (existing) {
      existing.chunkIds.push(chunk.chunkId);
      continue;
    }
    const chunkIds = [chunk.chunkId];
    const doc: NormalizedRetrievedDocument = {
      documentId: chunk.documentId,
      revisionId: chunk.revisionId,
      revisionNumber: chunk.revisionNumber,
      documentRank: ordered.length + 1,
      firstChunkRank: chunk.rank,
      matchingChunkIds: chunkIds,
      documentTitle: chunk.provenance.documentTitle,
    };
    const entry = { doc, chunkIds };
    seen.set(key, entry);
    ordered.push(entry);
  }

  return ordered.map((e) => ({
    ...e.doc,
    matchingChunkIds: Object.freeze([...e.chunkIds]),
  }));
}

function unavailableScore(reason: string): OptionalMeasurement<number> {
  return { available: false, reason };
}

function mapStrategy(
  mode: RetrievalSearchMode,
  rerankerEnabled: boolean,
): { strategy: EvalRetrievalStrategy; rerankingStatus: RerankingStatus } {
  if (mode === RetrievalSearchMode.KEYWORD) {
    return { strategy: 'KEYWORD', rerankingStatus: 'DISABLED' };
  }
  if (mode === RetrievalSearchMode.HYBRID) {
    return rerankerEnabled
      ? { strategy: 'HYBRID_RERANKED', rerankingStatus: 'APPLIED' }
      : { strategy: 'HYBRID', rerankingStatus: 'DISABLED' };
  }
  return { strategy: 'SEMANTIC', rerankingStatus: 'DISABLED' };
}

function mapChunkToNormalized(
  chunk: RetrievedChunk,
  rank: number,
  mode: RetrievalSearchMode,
  rerankerEnabled: boolean,
): NormalizedRetrievedChunk {
  const scoreValue = chunk.similarity.value;
  let semanticScore: OptionalMeasurement<number> = unavailableScore('NOT_EXPOSED_BY_USE_CASE');
  let lexicalScore: OptionalMeasurement<number> = unavailableScore('NOT_EXPOSED_BY_USE_CASE');
  let fusedScore: OptionalMeasurement<number> = unavailableScore('NOT_EXPOSED_BY_USE_CASE');
  let rerankingScore: OptionalMeasurement<number> = unavailableScore('RERANKER_DISABLED');

  if (mode === RetrievalSearchMode.SEMANTIC) {
    semanticScore = { available: true, value: scoreValue };
    lexicalScore = unavailableScore('NOT_APPLICABLE_IN_SEMANTIC_MODE');
    fusedScore = unavailableScore('NOT_APPLICABLE_IN_SEMANTIC_MODE');
  } else if (mode === RetrievalSearchMode.KEYWORD) {
    semanticScore = unavailableScore('NOT_APPLICABLE_IN_KEYWORD_MODE');
    lexicalScore = { available: true, value: scoreValue };
    fusedScore = unavailableScore('NOT_APPLICABLE_IN_KEYWORD_MODE');
  } else if (rerankerEnabled) {
    rerankingScore = { available: true, value: scoreValue };
  } else {
    fusedScore = { available: true, value: scoreValue };
  }

  const sectionPath = chunk.provenance.sectionHierarchy ?? chunk.provenance.headingPath;

  return {
    chunkId: chunk.chunkId.value,
    documentId: chunk.documentId,
    revisionId: chunk.documentVersionId,
    revisionNumber: chunk.provenance.documentVersionNumber,
    rank,
    content: chunk.content,
    tokenCount: chunk.tokenCount,
    semanticScore,
    lexicalScore,
    fusedScore,
    rerankingScore,
    provenance: {
      documentTitle: chunk.provenance.documentTitle,
      pageNumber: chunk.provenance.pageNumber,
      sectionPath: sectionPath ? [...sectionPath] : undefined,
      language: chunk.provenance.language,
    },
  };
}

function classifyFailure(
  err: unknown,
  caseId: string,
): { status: RetrievalFailureStatus; error: EvaluationError } {
  const occurredAt = new Date().toISOString();

  if (err instanceof RetrievalDomainException) {
    switch (err.errorCode) {
      case RetrievalErrorCode.EMPTY_QUERY:
      case RetrievalErrorCode.QUERY_TOO_LONG:
      case RetrievalErrorCode.INVALID_SIMILARITY_SCORE:
      case RetrievalErrorCode.INVALID_TOP_K:
      case RetrievalErrorCode.INVALID_RETRIEVAL_CONFIG:
      case RetrievalErrorCode.INVALID_METADATA_FILTER:
        return {
          status: 'INVALID_INPUT',
          error: {
            code: 'INVALID_EVALUATION_CASE',
            scope: 'CASE_RECOVERABLE',
            message: err.message,
            component: 'RetrievalEvaluationAdapter',
            caseId,
            retryable: false,
            occurredAt,
          },
        };
      case RetrievalErrorCode.RETRIEVAL_UNAUTHORIZED:
      case RetrievalErrorCode.UNAUTHORIZED_DOCUMENT_ACCESS:
        return {
          status: 'AUTHORIZATION_FAILURE',
          error: {
            code: 'AUTHORIZATION_FAILURE',
            scope: 'CASE_RECOVERABLE',
            message: err.message,
            component: 'RetrievalEvaluationAdapter',
            caseId,
            retryable: false,
            occurredAt,
          },
        };
      case RetrievalErrorCode.PROVIDER_TIMEOUT:
        return {
          status: 'TIMEOUT',
          error: {
            code: 'RETRIEVAL_FAILURE',
            scope: 'CASE_RECOVERABLE',
            message: err.message,
            component: 'RetrievalEvaluationAdapter',
            caseId,
            retryable: true,
            occurredAt,
          },
        };
      case RetrievalErrorCode.PROVIDER_FAILURE:
      case RetrievalErrorCode.PROFILE_MISMATCH:
        return {
          status: 'EMBEDDING_FAILURE',
          error: {
            code: 'RETRIEVAL_FAILURE',
            scope: 'CASE_RECOVERABLE',
            message: err.message,
            component: 'RetrievalEvaluationAdapter',
            caseId,
            retryable: true,
            occurredAt,
          },
        };
      default:
        return {
          status: 'INFRASTRUCTURE_FAILURE',
          error: {
            code: 'RETRIEVAL_FAILURE',
            scope: 'CASE_RECOVERABLE',
            message: err.message,
            component: 'RetrievalEvaluationAdapter',
            caseId,
            retryable: true,
            occurredAt,
          },
        };
    }
  }

  const message = err instanceof Error ? err.message : 'Unknown retrieval failure';
  const isTimeout =
    (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) ||
    /timeout|timed out|aborted/i.test(message);

  if (isTimeout) {
    return {
      status: 'TIMEOUT',
      error: {
        code: 'RETRIEVAL_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message,
        component: 'RetrievalEvaluationAdapter',
        caseId,
        retryable: true,
        occurredAt,
      },
    };
  }

  return {
    status: 'INFRASTRUCTURE_FAILURE',
    error: {
      code: 'RETRIEVAL_FAILURE',
      scope: 'CASE_RECOVERABLE',
      message,
      component: 'RetrievalEvaluationAdapter',
      caseId,
      retryable: false,
      occurredAt,
    },
  };
}

/**
 * Application-layer evaluation adapter invoking ISemanticSearchUseCase without touching
 * HTTP controllers, LLM generation, or duplicating retrieval logic.
 */
export class RetrievalEvaluationAdapter implements IRetrievalEvaluationAdapter {
  constructor(
    private readonly semanticSearchUseCase: ISemanticSearchUseCase,
    private readonly defaultAuthContext?: RetrievalAuthContext,
  ) {}

  public async evaluateRetrieval(params: {
    readonly evalCase: RetrievalEvaluationCase | EndToEndEvaluationCase | SecurityEvaluationCase;
    readonly config: EvaluationRunConfig;
    readonly signal?: AbortSignal;
  }): Promise<NormalizedRetrievalResult> {
    if (!this.defaultAuthContext) {
      throw new Error(
        'RetrievalEvaluationAdapter requires defaultAuthContext for evaluateRetrieval().',
      );
    }
    const topK = params.config.topK ?? 10;
    const outcome = await this.executeEvaluationRetrieval({
      caseId: params.evalCase.caseId,
      query: params.evalCase.query,
      language: params.evalCase.language,
      category: params.evalCase.category,
      datasetVersion: '1.0.0-draft.1',
      corpusSnapshotId: 'KYNERGY_EVAL_CORPUS_SNAPSHOT_2026_12_15',
      expectedDocumentIds: [],
      documentJudgments: [],
      chunkJudgments: params.evalCase.retrievalGroundTruth.judgments,
      kValues: [topK],
      config: params.config,
      authContext: this.defaultAuthContext,
      executionMetadata: {
        runId: 'eval-direct',
        correlationId: `eval-${params.evalCase.caseId}`,
        requestId: `req-${params.evalCase.caseId}`,
      },
      signal: params.signal,
    });

    if (!outcome.ok) {
      throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
    }
    return outcome.result;
  }

  public async executeEvaluationRetrieval(
    input: RetrievalEvaluationInput,
  ): Promise<RetrievalAdapterOutcome> {
    const adapterStart = performance.now();
    const correlationId = input.executionMetadata.correlationId;

    if (
      !input.caseId.trim() ||
      !input.query.trim() ||
      !input.authContext.tenantId.trim() ||
      !input.authContext.userId.trim() ||
      input.authContext.allowedVisibilityScopes.length === 0
    ) {
      return {
        ok: false,
        status: 'INVALID_INPUT',
        error: {
          code: 'INVALID_EVALUATION_CASE',
          scope: 'CASE_RECOVERABLE',
          message:
            'RetrievalEvaluationInput requires non-empty caseId, query, and valid authContext.',
          component: 'RetrievalEvaluationAdapter',
          caseId: input.caseId,
          retryable: false,
          occurredAt: new Date().toISOString(),
        },
        adapterDurationMs: performance.now() - adapterStart,
        correlationId,
      };
    }

    const maxK = input.config.topK ?? (input.kValues.length > 0 ? Math.max(...input.kValues) : 10);
    const searchMode =
      (input.config.searchMode as RetrievalSearchMode | undefined) ?? RetrievalSearchMode.SEMANTIC;
    const rerankerEnabled = Boolean(input.config.rerankerEnabled);

    const command: SemanticSearchCommand = {
      query: input.query,
      authContext: input.authContext,
      topK: maxK,
      minSimilarity: input.config.minSimilarity,
      searchMode,
      signal: input.signal,
      requestId: input.executionMetadata.requestId,
      correlationId,
    };

    try {
      const rawResult: RetrievalResult = await this.semanticSearchUseCase.execute(command);
      const adapterDurationMs = performance.now() - adapterStart;

      // Preserve exact authoritative rank order and duplicates without sorting or mutating.
      const normalizedChunks = rawResult.chunks.map((chunk, idx) =>
        mapChunkToNormalized(chunk, idx + 1, searchMode, rerankerEnabled),
      );

      const { strategy, rerankingStatus } = mapStrategy(searchMode, rerankerEnabled);
      const normalizedResult: NormalizedRetrievalResult = {
        query: input.query,
        strategy,
        rerankingStatus: normalizedChunks.length === 0 ? 'SKIPPED_EMPTY' : rerankingStatus,
        activeGenerationId: rawResult.activeGenerationId,
        chunks: normalizedChunks,
        totalMatches: rawResult.totalMatches,
        timingsMs: {
          embedding:
            rawResult.embeddingDurationMs !== undefined
              ? { available: true, value: rawResult.embeddingDurationMs }
              : unavailableScore('NOT_EXPOSED_BY_USE_CASE'),
          semanticSearch:
            searchMode === RetrievalSearchMode.SEMANTIC && rawResult.searchDurationMs !== undefined
              ? { available: true, value: rawResult.searchDurationMs }
              : unavailableScore('NOT_SEPARATED_ON_RETRIEVAL_RESULT'),
          lexicalSearch:
            searchMode === RetrievalSearchMode.KEYWORD && rawResult.searchDurationMs !== undefined
              ? { available: true, value: rawResult.searchDurationMs }
              : unavailableScore('NOT_SEPARATED_ON_RETRIEVAL_RESULT'),
          fusion: unavailableScore('NOT_EXPOSED_BY_USE_CASE'),
          reranking: unavailableScore('NOT_EXPOSED_BY_USE_CASE'),
          total: rawResult.executionDurationMs,
        },
      };

      const status: RetrievalSuccessStatus =
        normalizedChunks.length === 0
          ? 'SUCCESS_EMPTY'
          : normalizedChunks.length < maxK
            ? 'SUCCESS_FEWER_THAN_K'
            : 'SUCCESS_WITH_RESULTS';

      return {
        ok: true,
        status,
        result: normalizedResult,
        documentView: projectUniqueDocuments(normalizedChunks),
        adapterDurationMs,
        retrievalDurationMs: rawResult.executionDurationMs,
        configSnapshot: { ...input.config, topK: maxK, searchMode },
        correlationId,
      };
    } catch (err: unknown) {
      const adapterDurationMs = performance.now() - adapterStart;
      const failure = classifyFailure(err, input.caseId);
      return {
        ok: false,
        status: failure.status,
        error: failure.error,
        adapterDurationMs,
        correlationId,
      };
    }
  }
}
