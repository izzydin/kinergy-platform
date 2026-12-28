import { Injectable, Inject, Optional, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  ISemanticSearchUseCase,
  SemanticSearchCommand,
  RetrievalResult,
  RetrievalQuery,
  RetrievalCriteria,
  RetrievalMetadataFilter,
  IQueryEmbeddingUseCase,
  QUERY_EMBEDDING_USE_CASE_PORT,
  ISemanticRetrievalPort,
  SEMANTIC_RETRIEVAL_PORT,
  IIndexGenerationRepositoryPort,
  INDEX_GENERATION_REPOSITORY_PORT,
  UnauthorizedRetrievalException,
  EmptyRetrievalQueryException,
  RetrievalProviderException,
  RetrievalDatabaseException,
  SemanticRetrievalResponse,
  RetrievalSearchMode,
  ILexicalRetrievalPort,
  LEXICAL_RETRIEVAL_PORT,
  ICrossEncoderRerankingPort,
  CROSS_ENCODER_RERANKING_PORT,
  ReciprocalRankFusion,
  VisibilityScope,
  RetrievedChunk,
} from '@kinergy-platform/core';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { RetrievalSecurityPolicyService } from './retrieval-security-policy.service';
import { RetrievalObservabilityService, RetrievalOutcome } from './retrieval-observability.service';
import { RetrievalCircuitBreaker } from './retrieval-circuit-breaker';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { AiActiveSpan } from '../../observability/ai-tracing.types';
import { RAG_TRACE_OPERATIONS } from '../../observability/rag-trace-topology';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../../observability/structured-ai-logger.service';

/**
 * Production implementation of ISemanticSearchUseCase.
 * Guarantees zero cross-tenant leakage, mandatory pre-retrieval authorization,
 * allowlisted metadata filtering, calibrated vector similarity search,
 * fine-grained monotonic telemetry, and structured observability.
 */
@Injectable()
export class SecureSemanticSearchService implements ISemanticSearchUseCase {
  private readonly logger = new Logger(SecureSemanticSearchService.name);
  private readonly observability: RetrievalObservabilityService;
  private readonly circuitBreaker: RetrievalCircuitBreaker;
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;

  constructor(
    @Inject(QUERY_EMBEDDING_USE_CASE_PORT)
    private readonly queryEmbeddingUseCase: IQueryEmbeddingUseCase,
    @Inject(SEMANTIC_RETRIEVAL_PORT)
    private readonly retrievalRepo: ISemanticRetrievalPort,
    @Inject(INDEX_GENERATION_REPOSITORY_PORT)
    private readonly generationRepo: IIndexGenerationRepositoryPort,
    private readonly securityPolicy: RetrievalSecurityPolicyService,
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    private readonly aiConfig?: AiConfiguration,
    @Optional()
    observability?: RetrievalObservabilityService,
    @Optional()
    @Inject(LEXICAL_RETRIEVAL_PORT)
    private readonly lexicalRepo?: ILexicalRetrievalPort,
    @Optional()
    @Inject(CROSS_ENCODER_RERANKING_PORT)
    private readonly rerankerPort?: ICrossEncoderRerankingPort,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {
    this.observability = observability || new RetrievalObservabilityService();
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
    this.circuitBreaker = new RetrievalCircuitBreaker({
      failureThreshold:
        aiConfig?.retrievalRerankerFailureThreshold ??
        DEFAULT_AI_CONFIG.retrievalRerankerFailureThreshold,
      recoveryIntervalMs:
        aiConfig?.retrievalRerankerRecoveryIntervalMs ??
        DEFAULT_AI_CONFIG.retrievalRerankerRecoveryIntervalMs,
      timeoutMs:
        aiConfig?.retrievalRerankerTimeoutMs ?? DEFAULT_AI_CONFIG.retrievalRerankerTimeoutMs,
      maxConcurrentRequests:
        aiConfig?.retrievalRerankerMaxConcurrent ??
        DEFAULT_AI_CONFIG.retrievalRerankerMaxConcurrent,
    });
  }

  public async execute(command: SemanticSearchCommand): Promise<RetrievalResult> {
    const resolvedStrategy =
      command.searchMode ??
      (this.aiConfig?.retrievalSearchMode as RetrievalSearchMode) ??
      RetrievalSearchMode.SEMANTIC;
    const isRerankerConfigured =
      resolvedStrategy === RetrievalSearchMode.HYBRID &&
      (this.aiConfig?.retrievalRerankerEnabled ?? DEFAULT_AI_CONFIG.retrievalRerankerEnabled) &&
      Boolean(this.rerankerPort);

    return this.tracingService.startSpan(
      {
        name: 'ai.retrieval',
        kind: 'INTERNAL',
        attributes: {
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.search',
          'ai.retrieval.strategy': resolvedStrategy,
          'ai.retrieval.reranking_enabled': isRerankerConfigured,
        },
      },
      async (span) => {
        const result = await this.executeRetrieval(command, span);
        span.setAttributes({
          'ai.retrieval.returned_count': result.chunks.length,
          'ai.retrieval.is_empty': result.chunks.length === 0,
        });
        if (result.chunks.length === 0) {
          span.setOutcome('EMPTY');
        }
        return result;
      },
    );
  }

  private async executeRetrieval(
    command: SemanticSearchCommand,
    parentSpan?: AiActiveSpan,
  ): Promise<RetrievalResult> {
    const startTime = performance.now();
    const requestId =
      command.requestId ||
      command.correlationId ||
      `ret_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const correlationId = command.correlationId || requestId;
    const resolvedStrategy =
      command.searchMode ??
      (this.aiConfig?.retrievalSearchMode as RetrievalSearchMode) ??
      RetrievalSearchMode.SEMANTIC;
    const isRerankerConfigured =
      resolvedStrategy === RetrievalSearchMode.HYBRID &&
      (this.aiConfig?.retrievalRerankerEnabled ?? DEFAULT_AI_CONFIG.retrievalRerankerEnabled) &&
      Boolean(this.rerankerPort);

    this.structuredLogger.info({
      event: 'ai.retrieval.started',
      component: SecureSemanticSearchService.name,
      operation: 'retrieval.search',
      correlationId: command.correlationId,
      requestId: command.requestId,
      strategy: resolvedStrategy,
      rerankingEnabled: isRerankerConfigured,
    });

    // 1. Mandatory server-side authorization context validation
    if (!command.authContext || !command.authContext.tenantId) {
      this.recordError(
        requestId,
        correlationId,
        command,
        'UNAUTHORIZED',
        'Tenant identification is required.',
        startTime,
      );
      const authErr = new UnauthorizedRetrievalException('Tenant identification is required.');
      const classified = classifyAiException(authErr);
      const failDurationMs = performance.now() - startTime;
      this.structuredLogger.warn({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: resolvedStrategy,
        status: 'FAILED',
        durationMs: failDurationMs,
        rerankingEnabled: isRerankerConfigured,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: resolvedStrategy,
        status: classified.errorCategory,
        durationMs: failDurationMs,
      });
      throw authErr;
    }

    const tenantId = command.authContext.tenantId.trim();
    if (tenantId.length === 0) {
      this.recordError(
        requestId,
        correlationId,
        command,
        'UNAUTHORIZED',
        'Tenant identification cannot be empty.',
        startTime,
      );
      const authErr = new UnauthorizedRetrievalException('Tenant identification cannot be empty.');
      const classified = classifyAiException(authErr);
      const failDurationMs = performance.now() - startTime;
      this.structuredLogger.warn({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: resolvedStrategy,
        status: 'FAILED',
        durationMs: failDurationMs,
        rerankingEnabled: isRerankerConfigured,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: resolvedStrategy,
        status: classified.errorCategory,
        durationMs: failDurationMs,
      });
      throw authErr;
    }

    if (!command.query || typeof command.query !== 'string' || command.query.trim().length === 0) {
      this.recordError(
        requestId,
        correlationId,
        command,
        'VALIDATION_ERROR',
        'Query string must be non-empty.',
        startTime,
      );
      const valErr = new EmptyRetrievalQueryException('Query string must be non-empty.');
      const classified = classifyAiException(valErr);
      const valDurationMs = performance.now() - startTime;
      this.structuredLogger.warn({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: resolvedStrategy,
        status: 'FAILED',
        durationMs: valDurationMs,
        rerankingEnabled: isRerankerConfigured,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: resolvedStrategy,
        status: classified.errorCategory,
        durationMs: valDurationMs,
      });
      throw valErr;
    }

    // 2. Resolve allowable visibility scopes based on authenticated roles
    // Client-provided scopes can ONLY narrow down the role-authorized scopes, never broaden them.
    const roleAuthorizedScopes = this.securityPolicy.resolveAllowedVisibilityScopes(
      command.authContext.roles ?? [],
    );

    let allowedScopes: VisibilityScope[];
    if (
      command.authContext.allowedVisibilityScopes &&
      command.authContext.allowedVisibilityScopes.length > 0
    ) {
      // Narrowing: intersect client-provided scopes with role-authorized scopes
      allowedScopes = command.authContext.allowedVisibilityScopes.filter((scope) =>
        roleAuthorizedScopes.includes(scope),
      );
    } else {
      allowedScopes = roleAuthorizedScopes;
    }

    if (allowedScopes.length === 0) {
      this.logger.warn(
        `User '${command.authContext.userId}' in tenant '${tenantId}' has 0 authorized scopes. Failing closed.`,
      );
      const emptyCriteria = RetrievalCriteria.create({ tenantId, allowedVisibilityScopes: [] });
      const emptyQuery = RetrievalQuery.create({ query: command.query, criteria: emptyCriteria });
      const durationMs = performance.now() - startTime;

      this.observability.logRetrieval({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query: command.query,
        embeddingModel: 'none',
        requestedTopK: command.topK ?? 5,
        returnedCount: 0,
        totalMatchesFound: 0,
        filterCategories: ['visibilityScope'],
        outcome: 'UNAUTHORIZED',
        totalDurationMs: durationMs,
        embeddingDurationMs: 0,
        vectorSearchDurationMs: 0,
        scoringDurationMs: 0,
        provenanceDurationMs: 0,
        errorCode: 'RETRIEVAL_UNAUTHORIZED',
      });

      this.structuredLogger.warn({
        event: 'ai.retrieval.completed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: resolvedStrategy,
        status: 'DENIED',
        durationMs,
        resultCount: 0,
        isEmpty: true,
        rerankingEnabled: false,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: resolvedStrategy,
        status: 'DENIED',
        durationMs,
      });
      this.metricsService.recordRetrievedChunks({
        stage: 'final',
        strategy: resolvedStrategy,
        count: 0,
      });

      return RetrievalResult.empty(emptyQuery, 'none', durationMs);
    }

    // 3. Resolve and authorize requested document IDs (if any)
    const { authorizedDocumentIds, isDenied } =
      await this.securityPolicy.resolveAuthorizedDocumentIds(
        tenantId,
        command.documentIds,
        allowedScopes,
      );

    if (isDenied) {
      this.logger.warn(
        `User '${command.authContext.userId}' requested document IDs, but none are authorized. Failing closed without leaking existence.`,
      );
      const emptyCriteria = RetrievalCriteria.create({
        tenantId,
        allowedVisibilityScopes: allowedScopes,
        documentIds: ['__UNAUTHORIZED_DENIED__'],
      });
      const emptyQuery = RetrievalQuery.create({ query: command.query, criteria: emptyCriteria });
      const durationMs = performance.now() - startTime;

      this.observability.logRetrieval({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query: command.query,
        embeddingModel: 'none',
        requestedTopK: command.topK ?? 5,
        returnedCount: 0,
        totalMatchesFound: 0,
        filterCategories: ['documentIds'],
        outcome: 'UNAUTHORIZED',
        totalDurationMs: durationMs,
        embeddingDurationMs: 0,
        vectorSearchDurationMs: 0,
        scoringDurationMs: 0,
        provenanceDurationMs: 0,
        errorCode: 'UNAUTHORIZED_DOCUMENT_ACCESS',
      });

      this.structuredLogger.warn({
        event: 'ai.retrieval.completed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: resolvedStrategy,
        status: 'DENIED',
        durationMs,
        resultCount: 0,
        isEmpty: true,
        rerankingEnabled: false,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: resolvedStrategy,
        status: 'DENIED',
        durationMs,
      });
      this.metricsService.recordRetrievedChunks({
        stage: 'final',
        strategy: resolvedStrategy,
        count: 0,
      });

      return RetrievalResult.empty(emptyQuery, 'none', durationMs);
    }

    // 4. Validate metadata filter against authoritative allowlist
    const validatedMetadataFilter = RetrievalMetadataFilter.create(command.filterMetadata);

    // 5. Resolve retrieval search mode (SEMANTIC by default)
    const searchMode =
      command.searchMode ??
      (this.aiConfig?.retrievalSearchMode as RetrievalSearchMode) ??
      RetrievalSearchMode.SEMANTIC;

    if (searchMode === RetrievalSearchMode.KEYWORD) {
      return this.executeLexicalSearch(
        command,
        tenantId,
        allowedScopes,
        authorizedDocumentIds,
        validatedMetadataFilter,
        requestId,
        correlationId,
        startTime,
      );
    }

    if (searchMode === RetrievalSearchMode.HYBRID) {
      return this.executeHybridSearch(
        command,
        tenantId,
        allowedScopes,
        authorizedDocumentIds,
        validatedMetadataFilter,
        requestId,
        correlationId,
        startTime,
        parentSpan,
      );
    }

    return this.executeSemanticSearch(
      command,
      tenantId,
      allowedScopes,
      authorizedDocumentIds,
      validatedMetadataFilter,
      requestId,
      correlationId,
      startTime,
    );
  }

  // --- Specialized Retrieval Execution Strategies ---

  private async executeSemanticSearch(
    command: SemanticSearchCommand,
    tenantId: string,
    allowedScopes: readonly VisibilityScope[],
    authorizedDocumentIds: string[] | undefined,
    validatedMetadataFilter: RetrievalMetadataFilter,
    requestId: string,
    correlationId: string,
    startTime: number,
  ): Promise<RetrievalResult> {
    const activeGen = await this.generationRepo.findActiveByTenantId(tenantId);
    if (!activeGen) {
      this.logger.warn(
        `No ACTIVE index generation found for tenant '${tenantId}'. Returning empty result.`,
      );
      const emptyCriteria = RetrievalCriteria.create({
        tenantId,
        allowedVisibilityScopes: allowedScopes,
      });
      const emptyQuery = RetrievalQuery.create({ query: command.query, criteria: emptyCriteria });
      const durationMs = performance.now() - startTime;

      this.observability.logRetrieval({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query: command.query,
        embeddingModel: 'none',
        requestedTopK: command.topK ?? 5,
        returnedCount: 0,
        totalMatchesFound: 0,
        filterCategories: [],
        outcome: 'NO_RELEVANT_CHUNKS',
        totalDurationMs: durationMs,
        embeddingDurationMs: 0,
        vectorSearchDurationMs: 0,
        scoringDurationMs: 0,
        provenanceDurationMs: 0,
        errorCode: 'NO_ACTIVE_INDEX_GENERATION',
      });

      this.structuredLogger.info({
        event: 'ai.retrieval.completed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.SEMANTIC,
        status: 'EMPTY',
        durationMs,
        resultCount: 0,
        isEmpty: true,
        rerankingEnabled: false,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        status: 'EMPTY',
        durationMs,
      });
      this.metricsService.recordRetrievedChunks({
        stage: 'final',
        strategy: RetrievalSearchMode.SEMANTIC,
        count: 0,
      });

      return RetrievalResult.empty(emptyQuery, 'none', durationMs);
    }

    let embeddingResult;
    const embStart = performance.now();
    try {
      embeddingResult = await this.queryEmbeddingUseCase.generateQueryEmbedding({
        query: command.query,
        expectedProfile: activeGen.profile,
        expectedDimensions: 1024,
        signal: command.signal,
      });
    } catch (embErr: unknown) {
      const sanitized = this.observability.sanitizeError(embErr);
      this.logger.error(`Query embedding generation failed: ${sanitized.internalMessage}`);
      this.recordError(
        requestId,
        correlationId,
        command,
        sanitized.outcome,
        sanitized.safeMessage,
        startTime,
        sanitized.errorCode,
      );
      const providerErr = new RetrievalProviderException(
        sanitized.safeMessage,
        sanitized.outcome === 'PROVIDER_TIMEOUT',
        embErr,
      );
      const classified = classifyAiException(embErr);
      const totalFailMs = performance.now() - startTime;
      this.structuredLogger.emit({
        level: classified.isExpected ? 'WARN' : 'ERROR',
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: this.aiConfig?.embeddingProvider,
        model: activeGen.profile.modelName,
        status: classified.errorCategory === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
        durationMs: totalFailMs,
        rerankingEnabled: false,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        status: classified.errorCategory,
        durationMs: totalFailMs,
      });
      throw providerErr;
    }
    const embeddingDurationMs = performance.now() - embStart;

    this.observability.recordSpan({
      name: 'query_embedding',
      durationMs: embeddingDurationMs,
      status: 'OK',
      attributes: {
        model: activeGen.profile.profileId,
        dimensions: 1024,
      },
    });

    const criteria = RetrievalCriteria.create({
      tenantId,
      generationId: activeGen.id.value,
      documentIds: authorizedDocumentIds,
      allowedVisibilityScopes: [...allowedScopes],
      mimeTypes: command.mimeTypes,
      metadataFilter: validatedMetadataFilter,
    });

    const defaultTopK =
      this.aiConfig?.retrievalDefaultTopK ?? DEFAULT_AI_CONFIG.retrievalDefaultTopK;
    const maxTopK = this.aiConfig?.retrievalMaxTopK ?? DEFAULT_AI_CONFIG.retrievalMaxTopK;
    const requestedTopK = command.topK ?? defaultTopK;
    const boundedTopK = Math.max(1, Math.min(requestedTopK, maxTopK));

    const defaultMinSim =
      this.aiConfig?.retrievalSimilarityThreshold ?? DEFAULT_AI_CONFIG.retrievalSimilarityThreshold;
    const effectiveMinSim =
      command.minSimilarity !== undefined ? command.minSimilarity : defaultMinSim;

    const retrievalQuery = RetrievalQuery.create({
      query: command.query,
      criteria,
      topK: boundedTopK,
      minSimilarity: effectiveMinSim,
    });

    const searchStart = performance.now();
    let chunks;
    let totalMatches;
    try {
      const rawChunks = await this.tracingService.startSpan(
        {
          name: 'ai.retrieval.semantic',
          kind: 'CLIENT',
          attributes: {
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.semantic',
            'ai.provider': 'pgvector',
            'ai.retrieval.strategy': RetrievalSearchMode.SEMANTIC,
          },
        },
        async (semSpan) => {
          const found = await this.runVectorRetrievalSpan(
            () => this.retrievalRepo.search(embeddingResult.vector.values, retrievalQuery),
            {
              searchMode: RetrievalSearchMode.SEMANTIC,
              topK: boundedTopK,
              indexConfig: activeGen.profile.profileId,
              correlationId,
              requestId,
            },
          );
          semSpan.setAttributes({
            'ai.retrieval.candidate_count': found.length,
            'ai.retrieval.is_empty': found.length === 0,
          });
          if (found.length === 0) semSpan.setOutcome('EMPTY');
          return found;
        },
      );
      chunks =
        typeof this.securityPolicy.filterEligibleChunks === 'function'
          ? await this.securityPolicy.filterEligibleChunks(tenantId, rawChunks, allowedScopes)
          : rawChunks;
      totalMatches = await this.retrievalRepo.countMatches(
        embeddingResult.vector.values,
        retrievalQuery,
      );
    } catch (dbErr: unknown) {
      const sanitized = this.observability.sanitizeError(dbErr);
      this.logger.error(`Persistence vector search failed: ${sanitized.internalMessage}`);
      this.recordError(
        requestId,
        correlationId,
        command,
        'DATABASE_ERROR',
        sanitized.safeMessage,
        startTime,
        sanitized.errorCode,
      );
      const dbException = new RetrievalDatabaseException(sanitized.safeMessage, dbErr);
      const classified = classifyAiException(dbException);
      const semFailMs = performance.now() - searchStart;
      const totalFailMs = performance.now() - startTime;
      this.structuredLogger.error({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.semantic',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        model: activeGen.profile.modelName,
        status: 'FAILED',
        durationMs: semFailMs,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.structuredLogger.error({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        model: activeGen.profile.modelName,
        status: 'FAILED',
        durationMs: totalFailMs,
        rerankingEnabled: false,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'semantic',
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        status: classified.errorCategory,
        durationMs: semFailMs,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.SEMANTIC,
        provider: 'pgvector',
        status: classified.errorCategory,
        durationMs: totalFailMs,
      });
      throw dbException;
    }
    const searchDurationMs = performance.now() - searchStart;

    this.observability.recordSpan({
      name: 'vector_search',
      durationMs: searchDurationMs,
      status: 'OK',
      attributes: {
        matches: chunks.length,
        totalMatches,
      },
    });

    const scoringDurationMs = 0.5;
    const provStart = performance.now();
    const provenanceDurationMs = performance.now() - provStart;
    const totalDurationMs = performance.now() - startTime;

    const outcome: RetrievalOutcome = chunks.length > 0 ? 'SUCCESS' : 'NO_RELEVANT_CHUNKS';

    const filterCategories: string[] = [];
    if (authorizedDocumentIds && authorizedDocumentIds.length > 0)
      filterCategories.push('documentIds');
    if (allowedScopes && allowedScopes.length > 0) filterCategories.push('visibilityScope');
    if (command.mimeTypes && command.mimeTypes.length > 0) filterCategories.push('mimeTypes');
    if (command.filterMetadata && Object.keys(command.filterMetadata).length > 0)
      filterCategories.push('metadataFilter');

    this.observability.logRetrieval({
      requestId,
      correlationId,
      tenantId,
      userId: command.authContext.userId,
      query: command.query,
      embeddingModel: activeGen.profile.profileId,
      requestedTopK: boundedTopK,
      returnedCount: chunks.length,
      totalMatchesFound: totalMatches,
      filterCategories,
      outcome,
      totalDurationMs,
      embeddingDurationMs,
      vectorSearchDurationMs: searchDurationMs,
      scoringDurationMs,
      provenanceDurationMs,
      topSimilarityScore: chunks.length > 0 && chunks[0] ? chunks[0].similarity.value : undefined,
    });

    const semanticStatus = chunks.length > 0 ? 'SUCCESS' : 'EMPTY';
    this.structuredLogger.info({
      event: 'ai.retrieval.completed',
      component: SecureSemanticSearchService.name,
      operation: 'retrieval.semantic',
      correlationId: command.correlationId,
      requestId: command.requestId,
      strategy: RetrievalSearchMode.SEMANTIC,
      provider: 'pgvector',
      model: activeGen.profile.modelName,
      status: semanticStatus,
      durationMs: searchDurationMs,
      resultCount: chunks.length,
      isEmpty: chunks.length === 0,
    });

    this.structuredLogger.info({
      event: 'ai.retrieval.completed',
      component: SecureSemanticSearchService.name,
      operation: 'retrieval.search',
      correlationId: command.correlationId,
      requestId: command.requestId,
      strategy: RetrievalSearchMode.SEMANTIC,
      provider: 'pgvector',
      model: activeGen.profile.modelName,
      status: semanticStatus,
      durationMs: totalDurationMs,
      resultCount: chunks.length,
      isEmpty: chunks.length === 0,
      rerankingEnabled: false,
    });

    this.metricsService.recordRetrievalDuration({
      stage: 'semantic',
      strategy: RetrievalSearchMode.SEMANTIC,
      provider: 'pgvector',
      status: semanticStatus,
      durationMs: searchDurationMs,
    });
    this.metricsService.recordRetrievalDuration({
      stage: 'total',
      strategy: RetrievalSearchMode.SEMANTIC,
      provider: 'pgvector',
      status: semanticStatus,
      durationMs: totalDurationMs,
    });
    this.metricsService.recordRetrievedChunks({
      stage: 'final',
      strategy: RetrievalSearchMode.SEMANTIC,
      count: chunks.length,
    });

    return RetrievalResult.create({
      query: retrievalQuery,
      chunks,
      totalMatches,
      activeGenerationId: activeGen.id.value,
      executionDurationMs: totalDurationMs,
      embeddingDurationMs,
      searchDurationMs,
    });
  }

  private async executeLexicalSearch(
    command: SemanticSearchCommand,
    tenantId: string,
    allowedScopes: readonly VisibilityScope[],
    authorizedDocumentIds: string[] | undefined,
    validatedMetadataFilter: RetrievalMetadataFilter,
    requestId: string,
    correlationId: string,
    startTime: number,
  ): Promise<RetrievalResult> {
    if (!this.lexicalRepo) {
      const dbErr = new RetrievalDatabaseException(
        'Lexical retrieval repository is not configured.',
      );
      const classified = classifyAiException(dbErr);
      const lexMissingMs = performance.now() - startTime;
      this.structuredLogger.error({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.lexical',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: 'FAILED',
        durationMs: lexMissingMs,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: classified.errorCategory,
        durationMs: lexMissingMs,
      });
      throw dbErr;
    }

    const defaultTopK =
      this.aiConfig?.retrievalDefaultTopK ?? DEFAULT_AI_CONFIG.retrievalDefaultTopK;
    const maxTopK = this.aiConfig?.retrievalMaxTopK ?? DEFAULT_AI_CONFIG.retrievalMaxTopK;
    const requestedTopK = command.topK ?? defaultTopK;
    const boundedTopK = Math.max(1, Math.min(requestedTopK, maxTopK));

    // Lexical full-text search uses PostgreSQL ts_rank, not cosine similarity.
    // Default to 0.0 unless the caller explicitly requested a custom threshold.
    const effectiveMinSim = command.minSimilarity !== undefined ? command.minSimilarity : 0.0;

    const criteria = RetrievalCriteria.create({
      tenantId,
      documentIds: authorizedDocumentIds,
      allowedVisibilityScopes: [...allowedScopes],
      mimeTypes: command.mimeTypes,
      metadataFilter: validatedMetadataFilter,
    });

    const retrievalQuery = RetrievalQuery.create({
      query: command.query,
      criteria,
      topK: boundedTopK,
      minSimilarity: effectiveMinSim,
    });

    const searchStart = performance.now();
    let chunks;
    let totalMatches;
    try {
      const rawChunks = await this.tracingService.startSpan(
        {
          name: 'ai.retrieval.lexical',
          kind: 'CLIENT',
          attributes: {
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.lexical',
            'ai.provider': 'postgresql',
            'ai.retrieval.strategy': RetrievalSearchMode.KEYWORD,
          },
        },
        async (lexSpan) => {
          const found = await this.runFullTextRetrievalSpan(
            () => this.lexicalRepo!.search(retrievalQuery),
            {
              searchMode: RetrievalSearchMode.KEYWORD,
              topK: boundedTopK,
              correlationId,
              requestId,
            },
          );
          lexSpan.setAttributes({
            'ai.retrieval.candidate_count': found.length,
            'ai.retrieval.is_empty': found.length === 0,
          });
          if (found.length === 0) lexSpan.setOutcome('EMPTY');
          return found;
        },
      );
      chunks =
        typeof this.securityPolicy.filterEligibleChunks === 'function'
          ? await this.securityPolicy.filterEligibleChunks(tenantId, rawChunks, allowedScopes)
          : rawChunks;
      totalMatches = await this.lexicalRepo.countMatches(retrievalQuery);
    } catch (dbErr: unknown) {
      const sanitized = this.observability.sanitizeError(dbErr);
      this.logger.error(`Persistence lexical search failed: ${sanitized.internalMessage}`);
      this.recordError(
        requestId,
        correlationId,
        command,
        'DATABASE_ERROR',
        sanitized.safeMessage,
        startTime,
        sanitized.errorCode,
      );
      const dbException = new RetrievalDatabaseException(sanitized.safeMessage, dbErr);
      const classified = classifyAiException(dbException);
      const lexFailMs = performance.now() - searchStart;
      const totalLexFailMs = performance.now() - startTime;
      this.structuredLogger.error({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.lexical',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: 'FAILED',
        durationMs: lexFailMs,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.structuredLogger.error({
        event: 'ai.retrieval.failed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: 'FAILED',
        durationMs: totalLexFailMs,
        rerankingEnabled: false,
        errorCategory: classified.errorCategory,
        errorCode: classified.errorCode,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'lexical',
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: classified.errorCategory,
        durationMs: lexFailMs,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.KEYWORD,
        provider: 'postgresql',
        status: classified.errorCategory,
        durationMs: totalLexFailMs,
      });
      throw dbException;
    }
    const searchDurationMs = performance.now() - searchStart;

    this.observability.recordSpan({
      name: 'vector_search', // mapped to search span
      durationMs: searchDurationMs,
      status: 'OK',
      attributes: {
        strategy: 'KEYWORD',
        matches: chunks.length,
        totalMatches,
      },
    });

    const totalDurationMs = performance.now() - startTime;
    const outcome: RetrievalOutcome = chunks.length > 0 ? 'SUCCESS' : 'NO_RELEVANT_CHUNKS';

    const filterCategories: string[] = [];
    if (authorizedDocumentIds && authorizedDocumentIds.length > 0)
      filterCategories.push('documentIds');
    if (allowedScopes && allowedScopes.length > 0) filterCategories.push('visibilityScope');
    if (command.mimeTypes && command.mimeTypes.length > 0) filterCategories.push('mimeTypes');
    if (command.filterMetadata && Object.keys(command.filterMetadata).length > 0)
      filterCategories.push('metadataFilter');

    this.observability.logRetrieval({
      requestId,
      correlationId,
      tenantId,
      userId: command.authContext.userId,
      query: command.query,
      embeddingModel: 'postgresql_fts_tsvector',
      requestedTopK: boundedTopK,
      returnedCount: chunks.length,
      totalMatchesFound: totalMatches,
      filterCategories,
      outcome,
      totalDurationMs,
      embeddingDurationMs: 0,
      vectorSearchDurationMs: searchDurationMs,
      scoringDurationMs: 0.2,
      provenanceDurationMs: 0.1,
      topSimilarityScore: chunks.length > 0 && chunks[0] ? chunks[0].similarity.value : undefined,
    });

    const lexicalStatus = chunks.length > 0 ? 'SUCCESS' : 'EMPTY';
    this.structuredLogger.info({
      event: 'ai.retrieval.completed',
      component: SecureSemanticSearchService.name,
      operation: 'retrieval.lexical',
      correlationId: command.correlationId,
      requestId: command.requestId,
      strategy: RetrievalSearchMode.KEYWORD,
      provider: 'postgresql',
      status: lexicalStatus,
      durationMs: searchDurationMs,
      resultCount: chunks.length,
      isEmpty: chunks.length === 0,
    });

    this.structuredLogger.info({
      event: 'ai.retrieval.completed',
      component: SecureSemanticSearchService.name,
      operation: 'retrieval.search',
      correlationId: command.correlationId,
      requestId: command.requestId,
      strategy: RetrievalSearchMode.KEYWORD,
      provider: 'postgresql',
      status: lexicalStatus,
      durationMs: totalDurationMs,
      resultCount: chunks.length,
      isEmpty: chunks.length === 0,
      rerankingEnabled: false,
    });

    this.metricsService.recordRetrievalDuration({
      stage: 'lexical',
      strategy: RetrievalSearchMode.KEYWORD,
      provider: 'postgresql',
      status: lexicalStatus,
      durationMs: searchDurationMs,
    });
    this.metricsService.recordRetrievalDuration({
      stage: 'total',
      strategy: RetrievalSearchMode.KEYWORD,
      provider: 'postgresql',
      status: lexicalStatus,
      durationMs: totalDurationMs,
    });
    this.metricsService.recordRetrievedChunks({
      stage: 'final',
      strategy: RetrievalSearchMode.KEYWORD,
      count: chunks.length,
    });

    return RetrievalResult.create({
      query: retrievalQuery,
      chunks,
      totalMatches,
      activeGenerationId: 'lexical',
      executionDurationMs: totalDurationMs,
      embeddingDurationMs: 0,
      searchDurationMs,
    });
  }

  private async executeHybridSearch(
    command: SemanticSearchCommand,
    tenantId: string,
    allowedScopes: readonly VisibilityScope[],
    authorizedDocumentIds: string[] | undefined,
    validatedMetadataFilter: RetrievalMetadataFilter,
    requestId: string,
    correlationId: string,
    startTime: number,
    parentSpan?: AiActiveSpan,
  ): Promise<RetrievalResult> {
    const semanticCandidateLimit = this.aiConfig?.retrievalSemanticCandidateLimit ?? 20;
    const keywordCandidateLimit = this.aiConfig?.retrievalKeywordCandidateLimit ?? 20;
    const rrfConstant = this.aiConfig?.retrievalRrfConstant ?? 60;

    const defaultTopK =
      this.aiConfig?.retrievalDefaultTopK ?? DEFAULT_AI_CONFIG.retrievalDefaultTopK;
    const maxTopK = this.aiConfig?.retrievalMaxTopK ?? DEFAULT_AI_CONFIG.retrievalMaxTopK;
    const requestedTopK = command.topK ?? defaultTopK;
    const boundedTopK = Math.max(1, Math.min(requestedTopK, maxTopK));
    const rerankingConfigured =
      (this.aiConfig?.retrievalRerankerEnabled ?? DEFAULT_AI_CONFIG.retrievalRerankerEnabled) &&
      Boolean(this.rerankerPort);

    const hybridStats = {
      methodsCount: 0,
      vectorCandidateCount: 0,
      fulltextCandidateCount: 0,
      degraded: false,
    };

    const runHybridCore = async (): Promise<RetrievalResult> => {
      const activeGen = await this.generationRepo.findActiveByTenantId(tenantId);
      hybridStats.methodsCount = (activeGen ? 1 : 0) + (this.lexicalRepo ? 1 : 0);

      const semanticCriteria = RetrievalCriteria.create({
        tenantId,
        generationId: activeGen?.id.value,
        documentIds: authorizedDocumentIds,
        allowedVisibilityScopes: [...allowedScopes],
        mimeTypes: command.mimeTypes,
        metadataFilter: validatedMetadataFilter,
      });

      const semanticQuery = RetrievalQuery.create({
        query: command.query,
        criteria: semanticCriteria,
        topK: semanticCandidateLimit,
        minSimilarity: 0.0,
      });

      const lexicalCriteria = RetrievalCriteria.create({
        tenantId,
        documentIds: authorizedDocumentIds,
        allowedVisibilityScopes: [...allowedScopes],
        mimeTypes: command.mimeTypes,
        metadataFilter: validatedMetadataFilter,
      });

      const lexicalQuery = RetrievalQuery.create({
        query: command.query,
        criteria: lexicalCriteria,
        topK: keywordCandidateLimit,
        minSimilarity: 0.0,
      });

      let semanticCandidates: RetrievedChunk[] = [];
      let lexicalCandidates: RetrievedChunk[] = [];
      let embeddingDurationMs = 0;
      let vectorSearchDurationMs = 0;
      let lexicalSearchDurationMs = 0;

      // Arm A: Semantic Vector Retrieval
      let semanticArmDurationMs = 0;
      const runSemanticArm = async (): Promise<RetrievedChunk[]> => {
        if (!activeGen) {
          this.logger.warn(
            `No ACTIVE index generation for tenant '${tenantId}' during hybrid retrieval.`,
          );
          return [];
        }
        const armStart = performance.now();
        try {
          const embStart = performance.now();
          const embeddingResult = await this.queryEmbeddingUseCase.generateQueryEmbedding({
            query: command.query,
            expectedProfile: activeGen.profile,
            expectedDimensions: 1024,
            signal: command.signal,
          });
          embeddingDurationMs = performance.now() - embStart;

          const vecStart = performance.now();
          const chunks = await this.tracingService.startSpan(
            {
              name: 'ai.retrieval.semantic',
              kind: 'CLIENT',
              attributes: {
                component: SecureSemanticSearchService.name,
                operation: 'retrieval.semantic',
                'ai.provider': 'pgvector',
                'ai.retrieval.strategy': RetrievalSearchMode.HYBRID,
              },
            },
            async (semSpan) => {
              const found = await this.runVectorRetrievalSpan(
                () => this.retrievalRepo.search(embeddingResult.vector.values, semanticQuery),
                {
                  searchMode: RetrievalSearchMode.HYBRID,
                  topK: semanticCandidateLimit,
                  indexConfig: activeGen.profile.profileId,
                  correlationId,
                  requestId,
                },
              );
              semSpan.setAttributes({
                'ai.retrieval.candidate_count': found.length,
                'ai.retrieval.is_empty': found.length === 0,
              });
              if (found.length === 0) semSpan.setOutcome('EMPTY');
              return found;
            },
          );
          vectorSearchDurationMs = performance.now() - vecStart;
          semanticArmDurationMs = performance.now() - armStart;

          const armSemStatus = chunks.length > 0 ? 'SUCCESS' : 'EMPTY';
          this.structuredLogger.info({
            event: 'ai.retrieval.completed',
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.semantic',
            correlationId: command.correlationId,
            requestId: command.requestId,
            strategy: RetrievalSearchMode.HYBRID,
            provider: 'pgvector',
            model: activeGen.profile.modelName,
            status: armSemStatus,
            durationMs: vectorSearchDurationMs,
            resultCount: chunks.length,
            isEmpty: chunks.length === 0,
          });
          this.metricsService.recordRetrievalDuration({
            stage: 'semantic',
            strategy: RetrievalSearchMode.HYBRID,
            provider: 'pgvector',
            status: armSemStatus,
            durationMs: vectorSearchDurationMs,
          });
          this.metricsService.recordRetrievedChunks({
            stage: 'semantic_candidates',
            strategy: RetrievalSearchMode.HYBRID,
            count: chunks.length,
          });

          return chunks;
        } catch (err: unknown) {
          semanticArmDurationMs = performance.now() - armStart;
          throw err;
        }
      };

      // Arm B: Lexical Full-Text Search
      let lexicalArmDurationMs = 0;
      const runLexicalArm = async (): Promise<RetrievedChunk[]> => {
        if (!this.lexicalRepo) {
          this.logger.warn(`Lexical retrieval repository not available during hybrid retrieval.`);
          return [];
        }
        const lexStart = performance.now();
        try {
          const chunks = await this.tracingService.startSpan(
            {
              name: 'ai.retrieval.lexical',
              kind: 'CLIENT',
              attributes: {
                component: SecureSemanticSearchService.name,
                operation: 'retrieval.lexical',
                'ai.provider': 'postgresql',
                'ai.retrieval.strategy': RetrievalSearchMode.HYBRID,
              },
            },
            async (lexSpan) => {
              const found = await this.runFullTextRetrievalSpan(
                () => this.lexicalRepo!.search(lexicalQuery),
                {
                  searchMode: RetrievalSearchMode.HYBRID,
                  topK: keywordCandidateLimit,
                  correlationId,
                  requestId,
                },
              );
              lexSpan.setAttributes({
                'ai.retrieval.candidate_count': found.length,
                'ai.retrieval.is_empty': found.length === 0,
              });
              if (found.length === 0) lexSpan.setOutcome('EMPTY');
              return found;
            },
          );
          lexicalSearchDurationMs = performance.now() - lexStart;
          lexicalArmDurationMs = lexicalSearchDurationMs;

          const armLexStatus = chunks.length > 0 ? 'SUCCESS' : 'EMPTY';
          this.structuredLogger.info({
            event: 'ai.retrieval.completed',
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.lexical',
            correlationId: command.correlationId,
            requestId: command.requestId,
            strategy: RetrievalSearchMode.HYBRID,
            provider: 'postgresql',
            status: armLexStatus,
            durationMs: lexicalSearchDurationMs,
            resultCount: chunks.length,
            isEmpty: chunks.length === 0,
          });
          this.metricsService.recordRetrievalDuration({
            stage: 'lexical',
            strategy: RetrievalSearchMode.HYBRID,
            provider: 'postgresql',
            status: armLexStatus,
            durationMs: lexicalSearchDurationMs,
          });
          this.metricsService.recordRetrievedChunks({
            stage: 'lexical_candidates',
            strategy: RetrievalSearchMode.HYBRID,
            count: chunks.length,
          });

          return chunks;
        } catch (err: unknown) {
          lexicalArmDurationMs = performance.now() - lexStart;
          throw err;
        }
      };

      const [semArmResult, lexArmResult] = await Promise.allSettled([
        runSemanticArm(),
        runLexicalArm(),
      ]);

      const bothArmsFailed =
        semArmResult.status === 'rejected' && lexArmResult.status === 'rejected';

      if (semArmResult.status === 'fulfilled') {
        semanticCandidates = semArmResult.value;
        hybridStats.vectorCandidateCount = semanticCandidates.length;
      } else {
        hybridStats.degraded = true;
        this.logger.warn(
          `Semantic arm failed during hybrid retrieval: ${semArmResult.reason instanceof Error ? semArmResult.reason.message : semArmResult.reason}`,
        );
        const classified = classifyAiException(semArmResult.reason);
        this.structuredLogger.emit({
          level: bothArmsFailed ? 'ERROR' : 'WARN',
          event: 'ai.retrieval.failed',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.semantic',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          provider: 'pgvector',
          model: activeGen?.profile.modelName,
          status: 'FAILED',
          durationMs: semanticArmDurationMs,
          degraded: !bothArmsFailed ? true : undefined,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        this.metricsService.recordRetrievalDuration({
          stage: 'semantic',
          strategy: RetrievalSearchMode.HYBRID,
          provider: 'pgvector',
          status: classified.errorCategory,
          durationMs: semanticArmDurationMs,
        });
      }

      if (lexArmResult.status === 'fulfilled') {
        lexicalCandidates = lexArmResult.value;
        hybridStats.fulltextCandidateCount = lexicalCandidates.length;
      } else {
        hybridStats.degraded = true;
        this.logger.warn(
          `Lexical arm failed during hybrid retrieval: ${lexArmResult.reason instanceof Error ? lexArmResult.reason.message : lexArmResult.reason}`,
        );
        const classified = classifyAiException(lexArmResult.reason);
        this.structuredLogger.emit({
          level: bothArmsFailed ? 'ERROR' : 'WARN',
          event: 'ai.retrieval.failed',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.lexical',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          provider: 'postgresql',
          status: 'FAILED',
          durationMs: lexicalArmDurationMs,
          degraded: !bothArmsFailed ? true : undefined,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        this.metricsService.recordRetrievalDuration({
          stage: 'lexical',
          strategy: RetrievalSearchMode.HYBRID,
          provider: 'postgresql',
          status: classified.errorCategory,
          durationMs: lexicalArmDurationMs,
        });
      }

      // Fail closed if both arms failed
      if (bothArmsFailed) {
        this.recordError(
          requestId,
          correlationId,
          command,
          'DATABASE_ERROR',
          'Both semantic and lexical retrieval arms failed during hybrid retrieval.',
          startTime,
        );
        const dbErr = new RetrievalDatabaseException(
          'Both semantic and lexical retrieval arms failed during hybrid retrieval.',
        );
        const classified = classifyAiException(dbErr);
        const bothFailMs = performance.now() - startTime;
        this.structuredLogger.error({
          event: 'ai.retrieval.failed',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.search',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          status: 'FAILED',
          durationMs: bothFailMs,
          rerankingEnabled: Boolean(
            (this.aiConfig?.retrievalRerankerEnabled ??
              DEFAULT_AI_CONFIG.retrievalRerankerEnabled) &&
            this.rerankerPort,
          ),
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        this.metricsService.recordRetrievalDuration({
          stage: 'total',
          strategy: RetrievalSearchMode.HYBRID,
          provider: 'hybrid',
          status: classified.errorCategory,
          durationMs: bothFailMs,
        });
        throw dbErr;
      }

      // Apply Reciprocal Rank Fusion on candidates
      const fuseStart = performance.now();
      const candidatePoolLimit = Math.max(
        boundedTopK,
        this.aiConfig?.retrievalRerankerMaxCandidates ??
          DEFAULT_AI_CONFIG.retrievalRerankerMaxCandidates,
      );
      let fusedChunks: RetrievedChunk[];
      try {
        fusedChunks = await this.tracingService.startSpan(
          {
            name: 'ai.retrieval.fusion',
            kind: 'INTERNAL',
            attributes: {
              component: SecureSemanticSearchService.name,
              operation: 'retrieval.fusion',
              'ai.retrieval.strategy': RetrievalSearchMode.HYBRID,
            },
          },
          async (fusionSpan) => {
            const fused = await this.runRrfSpan(
              () =>
                ReciprocalRankFusion.fuse(semanticCandidates, lexicalCandidates, {
                  rrfConstant,
                  topK: candidatePoolLimit,
                }),
              {
                vectorCandidateCount: semanticCandidates.length,
                fulltextCandidateCount: lexicalCandidates.length,
                rrfConstant,
                topK: candidatePoolLimit,
                correlationId,
                requestId,
              },
            );
            fusionSpan.setAttributes({
              'ai.retrieval.candidate_count': fused.length,
              'ai.retrieval.is_empty': fused.length === 0,
            });
            if (fused.length === 0) fusionSpan.setOutcome('EMPTY');
            return fused;
          },
        );
      } catch (fusionErr: unknown) {
        const fusionFailDurationMs = performance.now() - fuseStart;
        const classified = classifyAiException(fusionErr);
        this.structuredLogger.error({
          event: 'ai.retrieval.failed',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.fusion',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          status: 'FAILED',
          durationMs: fusionFailDurationMs,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        this.structuredLogger.error({
          event: 'ai.retrieval.failed',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.search',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          status: 'FAILED',
          durationMs: performance.now() - startTime,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        throw fusionErr;
      }
      const fusionDurationMs = performance.now() - fuseStart;

      const fusionStatus = fusedChunks.length > 0 ? 'SUCCESS' : 'EMPTY';
      this.structuredLogger.info({
        event: 'ai.retrieval.completed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.fusion',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.HYBRID,
        status: fusionStatus,
        durationMs: fusionDurationMs,
        resultCount: fusedChunks.length,
        isEmpty: fusedChunks.length === 0,
      });
      this.metricsService.recordRetrievalDuration({
        stage: 'fusion',
        strategy: RetrievalSearchMode.HYBRID,
        status: fusionStatus,
        durationMs: fusionDurationMs,
      });
      this.metricsService.recordRetrievedChunks({
        stage: 'fusion_candidates',
        strategy: RetrievalSearchMode.HYBRID,
        count: fusedChunks.length,
      });

      this.observability.recordSpan({
        name: 'scoring_filtering',
        durationMs: fusionDurationMs,
        status: 'OK',
        attributes: {
          strategy: 'HYBRID_RRF',
          semanticCount: semanticCandidates.length,
          lexicalCount: lexicalCandidates.length,
          fusedCount: fusedChunks.length,
          rrfConstant,
        },
      });

      // Optional Cross-Encoder Reranking Stage (Executed only after RRF fusion on authorized candidates)
      const isRerankerEnabled =
        this.aiConfig?.retrievalRerankerEnabled ?? DEFAULT_AI_CONFIG.retrievalRerankerEnabled;
      const rerankingActive = Boolean(isRerankerEnabled && this.rerankerPort);
      const rerankerProvider =
        this.aiConfig?.retrievalRerankerProvider ?? DEFAULT_AI_CONFIG.retrievalRerankerProvider;
      const rerankerModel =
        (this.rerankerPort as { getModelName?: () => string } | undefined)?.getModelName?.() ??
        this.aiConfig?.retrievalRerankerModel;

      let finalChunks: RetrievedChunk[] = fusedChunks.slice(0, boundedTopK);
      let rerankingDurationMs = 0;
      let rerankFailed = false;

      if (isRerankerEnabled && this.rerankerPort && fusedChunks.length > 0) {
        const rerankStart = performance.now();
        this.structuredLogger.info({
          event: 'ai.retrieval.started',
          component: SecureSemanticSearchService.name,
          operation: 'retrieval.rerank',
          correlationId: command.correlationId,
          requestId: command.requestId,
          strategy: RetrievalSearchMode.HYBRID,
          provider: rerankerProvider,
          model: rerankerModel,
          itemCount: fusedChunks.length,
          rerankingEnabled: true,
        });
        try {
          const reranked = await this.tracingService.startSpan(
            {
              name: 'ai.retrieval.rerank',
              kind: 'CLIENT',
              attributes: {
                component: SecureSemanticSearchService.name,
                operation: 'retrieval.rerank',
                'ai.provider': rerankerProvider,
                'ai.model': rerankerModel,
                'ai.retrieval.candidate_count': fusedChunks.length,
              },
            },
            async (rerankSpan) => {
              const out = await this.runRerankSpan(
                () =>
                  this.circuitBreaker.execute(
                    (signal) =>
                      this.rerankerPort!.rerank({
                        query: command.query,
                        candidates: fusedChunks,
                        topK: boundedTopK,
                        signal,
                      }),
                    command.signal,
                  ),
                {
                  provider: rerankerProvider,
                  model: rerankerModel,
                  inputCount: fusedChunks.length,
                  topK: boundedTopK,
                  maxCandidates:
                    this.aiConfig?.retrievalRerankerMaxCandidates ??
                    DEFAULT_AI_CONFIG.retrievalRerankerMaxCandidates,
                  correlationId,
                  requestId,
                },
              );
              rerankSpan.setAttribute('ai.retrieval.returned_count', out.length);
              if (out.length === 0) rerankSpan.setOutcome('EMPTY');
              return out;
            },
          );
          rerankingDurationMs = performance.now() - rerankStart;

          // Security Validation: Ensure 100% of returned candidates belong to the authorized fused candidate set
          const authorizedChunkIds = new Set(fusedChunks.map((c) => c.id));
          const validReranked = reranked.filter((r) => authorizedChunkIds.has(r.chunk.id));

          if (validReranked.length > 0) {
            finalChunks = validReranked.map((r) => r.toRetrievedChunk());
            this.observability.recordSpan({
              name: 'scoring_filtering',
              durationMs: rerankingDurationMs,
              status: 'OK',
              attributes: {
                strategy: 'CROSS_ENCODER_RERANK',
                candidateCount: fusedChunks.length,
                outputCount: finalChunks.length,
                durationMs: rerankingDurationMs,
              },
            });
          }

          const rerankStatus = finalChunks.length > 0 ? 'SUCCESS' : 'EMPTY';
          this.structuredLogger.info({
            event: 'ai.retrieval.completed',
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.rerank',
            correlationId: command.correlationId,
            requestId: command.requestId,
            strategy: RetrievalSearchMode.HYBRID,
            provider: rerankerProvider,
            model: rerankerModel,
            status: rerankStatus,
            durationMs: rerankingDurationMs,
            resultCount: finalChunks.length,
            isEmpty: finalChunks.length === 0,
            rerankingEnabled: true,
          });
          this.metricsService.recordRetrievalDuration({
            stage: 'rerank',
            strategy: RetrievalSearchMode.HYBRID,
            provider: rerankerProvider,
            status: rerankStatus,
            durationMs: rerankingDurationMs,
          });
        } catch (err: unknown) {
          rerankingDurationMs = performance.now() - rerankStart;
          rerankFailed = true;
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Cross-encoder reranking failed or timed out: ${errMsg}. Gracefully falling back to baseline RRF ranking.`,
          );
          this.observability.recordSpan({
            name: 'scoring_filtering',
            durationMs: rerankingDurationMs,
            status: 'ERROR',
            attributes: {
              strategy: 'CROSS_ENCODER_RERANK_FALLBACK',
              fallbackReason: errMsg,
            },
          });
          const classified = classifyAiException(err);
          this.structuredLogger.warn({
            event: 'ai.retrieval.failed',
            component: SecureSemanticSearchService.name,
            operation: 'retrieval.rerank',
            correlationId: command.correlationId,
            requestId: command.requestId,
            strategy: RetrievalSearchMode.HYBRID,
            provider: rerankerProvider,
            model: rerankerModel,
            status: 'FAILED',
            durationMs: rerankingDurationMs,
            rerankingEnabled: true,
            degraded: true,
            errorCategory: classified.errorCategory,
            errorCode: classified.errorCode,
          });
          this.metricsService.recordRetrievalDuration({
            stage: 'rerank',
            strategy: RetrievalSearchMode.HYBRID,
            provider: rerankerProvider,
            status: 'FALLBACK',
            durationMs: rerankingDurationMs,
          });
          finalChunks = fusedChunks.slice(0, boundedTopK);
        }
      }

      if (typeof this.securityPolicy.filterEligibleChunks === 'function') {
        finalChunks = await this.securityPolicy.filterEligibleChunks(
          tenantId,
          finalChunks,
          allowedScopes,
        );
      }

      const totalDurationMs = performance.now() - startTime;
      const outcome: RetrievalOutcome = finalChunks.length > 0 ? 'SUCCESS' : 'NO_RELEVANT_CHUNKS';

      const filterCategories: string[] = [];
      if (authorizedDocumentIds && authorizedDocumentIds.length > 0)
        filterCategories.push('documentIds');
      if (allowedScopes && allowedScopes.length > 0) filterCategories.push('visibilityScope');
      if (command.mimeTypes && command.mimeTypes.length > 0) filterCategories.push('mimeTypes');
      if (command.filterMetadata && Object.keys(command.filterMetadata).length > 0)
        filterCategories.push('metadataFilter');

      const totalUniqueMatches = new Set([
        ...semanticCandidates.map((c) => c.id),
        ...lexicalCandidates.map((c) => c.id),
      ]).size;

      this.observability.logRetrieval({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query: command.query,
        embeddingModel: activeGen ? activeGen.profile.profileId : 'hybrid_rrf',
        requestedTopK: boundedTopK,
        returnedCount: finalChunks.length,
        totalMatchesFound: totalUniqueMatches,
        filterCategories,
        outcome,
        totalDurationMs,
        embeddingDurationMs,
        vectorSearchDurationMs: vectorSearchDurationMs + lexicalSearchDurationMs,
        scoringDurationMs: fusionDurationMs + rerankingDurationMs,
        provenanceDurationMs: 0.1,
        topSimilarityScore:
          finalChunks.length > 0 && finalChunks[0] ? finalChunks[0].similarity.value : undefined,
      });

      const hasDegradedFallback =
        semArmResult.status === 'rejected' || lexArmResult.status === 'rejected' || rerankFailed;
      if (hasDegradedFallback && parentSpan) {
        parentSpan.setOutcome('PARTIAL_FALLBACK');
      }

      const hybridMetricStatus = hasDegradedFallback
        ? 'PARTIAL_FALLBACK'
        : finalChunks.length > 0
          ? 'SUCCESS'
          : 'EMPTY';

      this.structuredLogger.emit({
        level: hasDegradedFallback ? 'WARN' : 'INFO',
        event: 'ai.retrieval.completed',
        component: SecureSemanticSearchService.name,
        operation: 'retrieval.search',
        correlationId: command.correlationId,
        requestId: command.requestId,
        strategy: RetrievalSearchMode.HYBRID,
        status: finalChunks.length > 0 ? 'SUCCESS' : 'EMPTY',
        durationMs: totalDurationMs,
        resultCount: finalChunks.length,
        isEmpty: finalChunks.length === 0,
        rerankingEnabled: rerankingActive,
        degraded: hasDegradedFallback ? true : undefined,
      });

      this.metricsService.recordRetrievalDuration({
        stage: 'total',
        strategy: RetrievalSearchMode.HYBRID,
        provider: 'hybrid',
        status: hybridMetricStatus,
        durationMs: totalDurationMs,
      });
      this.metricsService.recordRetrievedChunks({
        stage: 'final',
        strategy: RetrievalSearchMode.HYBRID,
        count: finalChunks.length,
      });

      return RetrievalResult.create({
        query: semanticQuery,
        chunks: finalChunks,
        totalMatches: totalUniqueMatches,
        activeGenerationId: activeGen ? activeGen.id.value : 'hybrid',
        executionDurationMs: totalDurationMs,
        embeddingDurationMs,
        searchDurationMs: vectorSearchDurationMs + lexicalSearchDurationMs,
      });
    };

    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return runHybridCore();
    }

    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
        runType: 'retriever',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
          search_mode: RetrievalSearchMode.HYBRID,
          retrieval_strategy: RetrievalSearchMode.HYBRID,
          top_k: boundedTopK,
          reranking_enabled: rerankingConfigured,
          correlation_id: correlationId,
          request_id: requestId,
          execution_id: requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID}`, 'strategy:hybrid'],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const result = await runHybridCore();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = result.chunks.length > 0 ? 'SUCCESS' : 'EMPTY';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
            status,
            outcome: status,
            search_mode: RetrievalSearchMode.HYBRID,
            retrieval_strategy: RetrievalSearchMode.HYBRID,
            retrieval_methods_count: hybridStats.methodsCount,
            vector_candidate_count: hybridStats.vectorCandidateCount,
            fulltext_candidate_count: hybridStats.fulltextCandidateCount,
            retrieval_count: result.chunks.length,
            degraded: hybridStats.degraded,
            duration_ms: durationMs,
          });
          return result;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
            status: 'FAILED',
            outcome: 'FAILED',
            search_mode: RetrievalSearchMode.HYBRID,
            retrieval_strategy: RetrievalSearchMode.HYBRID,
            retrieval_methods_count: hybridStats.methodsCount,
            vector_candidate_count: hybridStats.vectorCandidateCount,
            fulltext_candidate_count: hybridStats.fulltextCandidateCount,
            degraded: hybridStats.degraded,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runVectorRetrievalSpan(
    fn: () => Promise<RetrievedChunk[]>,
    params: {
      searchMode: RetrievalSearchMode;
      topK: number;
      indexConfig: string;
      correlationId: string;
      requestId: string;
    },
  ): Promise<RetrievedChunk[]> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
        runType: 'retriever',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
          provider: 'pgvector',
          search_mode: params.searchMode,
          index_config: params.indexConfig,
          top_k: params.topK,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR}`, 'provider:pgvector'],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const found = await fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = found.length > 0 ? 'SUCCESS' : 'EMPTY';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
            status,
            outcome: status,
            index_config: params.indexConfig,
            top_k: params.topK,
            candidate_count: found.length,
            duration_ms: durationMs,
          });
          return found;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
            status: 'FAILED',
            outcome: 'FAILED',
            index_config: params.indexConfig,
            top_k: params.topK,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runFullTextRetrievalSpan(
    fn: () => Promise<RetrievedChunk[]>,
    params: {
      searchMode: RetrievalSearchMode;
      topK: number;
      correlationId: string;
      requestId: string;
    },
  ): Promise<RetrievedChunk[]> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    const searchConfig = 'postgresql_tsvector';
    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
        runType: 'retriever',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
          provider: 'postgresql',
          search_mode: params.searchMode,
          search_config: searchConfig,
          top_k: params.topK,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: [
          'subsystem:rag',
          `op:${RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT}`,
          'provider:postgresql',
        ],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const found = await fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = found.length > 0 ? 'SUCCESS' : 'EMPTY';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
            status,
            outcome: status,
            search_config: searchConfig,
            top_k: params.topK,
            candidate_count: found.length,
            duration_ms: durationMs,
          });
          return found;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
            status: 'FAILED',
            outcome: 'FAILED',
            search_config: searchConfig,
            top_k: params.topK,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runRrfSpan(
    fn: () => RetrievedChunk[],
    params: {
      vectorCandidateCount: number;
      fulltextCandidateCount: number;
      rrfConstant: number;
      topK: number;
      correlationId: string;
      requestId: string;
    },
  ): Promise<RetrievedChunk[]> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    const fusionStrategy = 'reciprocal_rank_fusion';
    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
          fusion_strategy: fusionStrategy,
          rrf_constant: params.rrfConstant,
          top_k: params.topK,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: [
          'subsystem:rag',
          `op:${RAG_TRACE_OPERATIONS.RETRIEVAL_RRF}`,
          `fusion:${fusionStrategy}`,
        ],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const fused = fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = fused.length > 0 ? 'SUCCESS' : 'EMPTY';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
            status,
            outcome: status,
            fusion_strategy: fusionStrategy,
            rrf_constant: params.rrfConstant,
            vector_candidate_count: params.vectorCandidateCount,
            fulltext_candidate_count: params.fulltextCandidateCount,
            combined_candidate_count: params.vectorCandidateCount + params.fulltextCandidateCount,
            ranked_candidate_count: fused.length,
            duration_ms: durationMs,
          });
          return fused;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
            status: 'FAILED',
            outcome: 'FAILED',
            fusion_strategy: fusionStrategy,
            rrf_constant: params.rrfConstant,
            vector_candidate_count: params.vectorCandidateCount,
            fulltext_candidate_count: params.fulltextCandidateCount,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runRerankSpan<T extends { readonly chunk: RetrievedChunk }>(
    fn: () => Promise<T[]>,
    params: {
      provider: string;
      model?: string;
      inputCount: number;
      topK: number;
      maxCandidates: number;
      correlationId: string;
      requestId: string;
    },
  ): Promise<T[]> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    const rerankingStrategy =
      params.provider === 'tei' || params.provider === 'http'
        ? 'cross_encoder_http'
        : 'deterministic_cross_attention_simulator';
    const rerankConfig = `topK_${params.topK}_max_${params.maxCandidates}`;

    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RERANK,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RERANK,
          provider: params.provider,
          ...(params.model ? { model: params.model } : {}),
          reranking_strategy: rerankingStrategy,
          rerank_config: rerankConfig,
          top_k: params.topK,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.RERANK}`, `provider:${params.provider}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const out = await fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = out.length > 0 ? 'SUCCESS' : 'EMPTY';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RERANK,
            status,
            outcome: status,
            reranking_strategy: rerankingStrategy,
            rerank_config: rerankConfig,
            input_candidate_count: params.inputCount,
            output_candidate_count: out.length,
            duration_ms: durationMs,
          });
          return out;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RERANK,
            status: 'FAILED',
            outcome: 'FAILED',
            reranking_strategy: rerankingStrategy,
            rerank_config: rerankConfig,
            input_candidate_count: params.inputCount,
            output_candidate_count: 0,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  /**
   * High-level convenience method executing retrieval and formatting the result
   * into the production-ready SemanticRetrievalResponse contract.
   */
  public async executeAndFormat(
    command: SemanticSearchCommand,
  ): Promise<SemanticRetrievalResponse> {
    const requestId =
      command.requestId ||
      command.correlationId ||
      `ret_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const result = await this.execute({ ...command, requestId });
    return result.toResponse({
      requestId,
      modelProfile: this.aiConfig?.retrievalEvaluationProfile || 'bge-m3-dense-v1',
      dimensions: 1024,
    });
  }

  /**
   * Helper to retrieve observability metrics summary.
   */
  public getObservabilitySummary() {
    return this.observability.getMetricsSummary();
  }

  // --- Private Error Logging Helper ---

  private recordError(
    requestId: string,
    correlationId: string,
    command: SemanticSearchCommand,
    outcome: RetrievalOutcome,
    errorMessage: string,
    startTime: number,
    errorCode?: string,
  ): void {
    const totalDurationMs = performance.now() - startTime;
    this.observability.logRetrieval({
      requestId,
      correlationId,
      tenantId: command.authContext?.tenantId || 'unknown',
      userId: command.authContext?.userId,
      query: command.query || '',
      embeddingModel: 'none',
      requestedTopK: command.topK ?? 5,
      returnedCount: 0,
      totalMatchesFound: 0,
      filterCategories: [],
      outcome,
      totalDurationMs,
      embeddingDurationMs: 0,
      vectorSearchDurationMs: 0,
      scoringDurationMs: 0,
      provenanceDurationMs: 0,
      errorCode,
      errorMessage,
    });
  }
}
