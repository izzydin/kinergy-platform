import { Injectable, Inject, Optional, Logger } from '@nestjs/common';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import {
  AI_METRICS_SERVICE,
  AI_RUN_TRACER_PORT,
  AI_TRACING_SERVICE,
  AiMetricsService,
  AiTracingService,
  classifyAiException,
  type IAiRunTracerPort,
  RAG_TRACE_OPERATIONS,
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../../observability';
import {
  IGenerateGroundedAnswerUseCase,
  GenerateGroundedAnswerCommand,
  ISemanticSearchUseCase,
  SEMANTIC_SEARCH_USE_CASE_PORT,
  IRAGContextBuilderPort,
  RAG_CONTEXT_BUILDER_PORT,
  IGroundedGenerationPort,
  GROUNDED_GENERATION_PORT,
  ICitationValidatorPort,
  CITATION_VALIDATOR_PORT,
  IConversationHistoryManagerPort,
  CONVERSATION_HISTORY_MANAGER_PORT,
  RAGAnswer,
  RetrievalSearchMode,
  DocumentReferenceExtractor,
  DOCUMENT_REFERENCE_RESOLVER_PORT,
  IDocumentReferenceResolverPort,
  ResolvedDocumentReference,
  UnauthorizedRetrievalException,
  EmptyRetrievalQueryException,
  ProviderTimeoutException,
  GenerationCancelledException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { AI_CONFIG_TOKEN, GENERATION_OBSERVABILITY_SERVICE } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { CitationValidatorService } from './citation-validator.service';
import { ConversationHistoryManagerService } from './conversation-history-manager.service';
import {
  GenerationObservabilityService,
  GenerationOutcome,
} from './generation-observability.service';
import { ConversationPrivacyGuardService } from './conversation-privacy-guard.service';

/**
 * Production implementation of IGenerateGroundedAnswerUseCase.
 *
 * Orchestration Workflow:
 * 1. Validates authenticated user and tenant context (fail-closed).
 * 2. Reuses existing authorized retrieval pipeline (ISemanticSearchUseCase).
 * 3. Enforces deterministic application-level abstention:
 *    - Short-circuits without LLM invocation if retrieval returns zero chunks,
 *      empty text, or if top similarity score is below the calibrated threshold (0.60).
 * 4. Constructs bounded, untrusted XML context via IRAGContextBuilderPort.
 * 5. Invokes grounded LLM generation via IGroundedGenerationPort.
 * 6. Resolves and maps citations back to authorized knowledge chunks.
 * 7. Emits structured RAGAnswer response.
 */
@Injectable()
export class RAGOrchestratorService implements IGenerateGroundedAnswerUseCase {
  private readonly logger = new Logger(RAGOrchestratorService.name);
  private readonly config: AiConfiguration;
  private readonly citationValidator: ICitationValidatorPort;
  private readonly historyManager: IConversationHistoryManagerPort;
  private readonly observability: GenerationObservabilityService;
  private readonly privacyGuard: ConversationPrivacyGuardService;
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;

  constructor(
    @Inject(SEMANTIC_SEARCH_USE_CASE_PORT)
    private readonly retrievalUseCase: ISemanticSearchUseCase,
    @Inject(RAG_CONTEXT_BUILDER_PORT)
    private readonly contextBuilder: IRAGContextBuilderPort,
    @Inject(GROUNDED_GENERATION_PORT)
    private readonly groundedGenerator: IGroundedGenerationPort,
    @Optional()
    @Inject(CITATION_VALIDATOR_PORT)
    citationValidator?: ICitationValidatorPort,
    @Optional()
    @Inject(CONVERSATION_HISTORY_MANAGER_PORT)
    historyManager?: IConversationHistoryManagerPort,
    @Optional()
    @Inject(GENERATION_OBSERVABILITY_SERVICE)
    observability?: GenerationObservabilityService,
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: AiConfiguration,
    @Optional()
    privacyGuard?: ConversationPrivacyGuardService,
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
    @Inject(DOCUMENT_REFERENCE_RESOLVER_PORT)
    private readonly documentResolver?: IDocumentReferenceResolverPort,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {
    const isCitationValidator = (val: unknown): val is ICitationValidatorPort =>
      typeof val === 'object' &&
      val !== null &&
      'validateResponse' in val &&
      typeof (val as { validateResponse: unknown }).validateResponse === 'function';

    const isHistoryManager = (val: unknown): val is IConversationHistoryManagerPort =>
      typeof val === 'object' &&
      val !== null &&
      'resolveHistory' in val &&
      typeof (val as { resolveHistory: unknown }).resolveHistory === 'function';

    const isObservability = (val: unknown): val is GenerationObservabilityService =>
      typeof val === 'object' &&
      val !== null &&
      'recordGeneration' in val &&
      typeof (val as { recordGeneration: unknown }).recordGeneration === 'function';

    this.citationValidator = isCitationValidator(citationValidator)
      ? citationValidator
      : new CitationValidatorService();

    this.historyManager = isHistoryManager(historyManager)
      ? historyManager
      : new ConversationHistoryManagerService();

    this.observability = isObservability(observability)
      ? observability
      : new GenerationObservabilityService();

    // Merge config from any position passed in testing or DI
    const passedConfig: Partial<AiConfiguration> | undefined =
      config ??
      (!isObservability(observability) &&
      typeof observability === 'object' &&
      observability !== null
        ? (observability as Partial<AiConfiguration>)
        : undefined) ??
      (!isHistoryManager(historyManager) &&
      typeof historyManager === 'object' &&
      historyManager !== null
        ? (historyManager as Partial<AiConfiguration>)
        : undefined) ??
      (!isCitationValidator(citationValidator) &&
      typeof citationValidator === 'object' &&
      citationValidator !== null
        ? (citationValidator as Partial<AiConfiguration>)
        : undefined);

    this.config = { ...DEFAULT_AI_CONFIG, ...passedConfig };
    this.privacyGuard = privacyGuard ?? new ConversationPrivacyGuardService();
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
  }

  public async execute(command: GenerateGroundedAnswerCommand): Promise<RAGAnswer> {
    const activeCtx = CorrelationContext.current();
    const requestId = command.requestId ?? activeCtx?.requestId ?? `req-${Date.now()}`;
    const correlationId = command.correlationId ?? activeCtx?.correlationId ?? requestId;

    const runWithTrace = (): Promise<RAGAnswer> =>
      this.tracingService.startSpan(
        {
          name: 'ai.request',
          kind: 'INTERNAL',
          attributes: {
            component: RAGOrchestratorService.name,
            operation: 'rag.query',
            'ai.provider': this.config.llmProvider,
            'ai.model': this.config.chatModel,
          },
        },
        async (span) => {
          const executeCore = async (): Promise<RAGAnswer> => {
            const answer = await this.executeWithContext(command, requestId, correlationId);
            if (!answer.grounded) {
              span.setOutcome('ABSTAINED');
            } else {
              span.setOutcome('SUCCESS');
            }
            return answer;
          };

          if (!this.runTracer || !this.runTracer.isEnabled()) {
            return executeCore();
          }

          return this.runTracer.runInSpan(
            {
              name: RAG_TRACE_OPERATIONS.ROOT,
              runType: 'chain',
              metadata: {
                service: 'kinergy-api',
                environment: process.env.NODE_ENV ?? 'development',
                subsystem: 'rag',
                operation: RAG_TRACE_OPERATIONS.ROOT,
                provider: this.config.llmProvider,
                model: this.config.chatModel,
                correlation_id: correlationId,
                request_id: requestId,
                execution_id: requestId,
              },
              tags: [
                'subsystem:rag',
                `op:${RAG_TRACE_OPERATIONS.ROOT}`,
                `model:${this.config.chatModel}`,
              ],
            },
            async (run) => {
              const answer = await executeCore();
              run.setOutputs({
                grounded: answer.grounded,
                retrieval_count: answer.metadata.retrievalCount,
                citation_count: answer.sources.length,
                duration_ms: answer.metadata.latencyMs,
              });
              run.setOutcome(answer.grounded ? 'SUCCESS' : 'ABSTAINED');
              return answer;
            },
          );
        },
      );

    if (activeCtx?.correlationId === correlationId) {
      return runWithTrace();
    }

    return CorrelationContext.run(
      {
        correlationId,
        requestId,
        ipAddress: activeCtx?.ipAddress ?? null,
        userAgent: activeCtx?.userAgent ?? null,
        sourceChannel: activeCtx?.sourceChannel ?? 'API',
      },
      runWithTrace,
    );
  }

  private async executeWithContext(
    command: GenerateGroundedAnswerCommand,
    requestId: string,
    correlationId: string,
  ): Promise<RAGAnswer> {
    const startTime = performance.now();
    this.structuredLogger.info({
      event: 'ai.request.started',
      component: 'RAGOrchestratorService',
      operation: 'rag.query',
      correlationId,
      requestId,
      provider: this.config.llmProvider,
      model: this.config.chatModel,
    });

    const recordMetrics = !this.metricsService.isInsideRequestMetricsScope();

    try {
      const answer = await this.runPipeline(command, requestId, correlationId, startTime);
      const durationMs = performance.now() - startTime;
      const terminalStatus = answer.grounded ? 'SUCCESS' : 'ABSTAINED';
      this.structuredLogger.info({
        event: 'ai.request.completed',
        component: 'RAGOrchestratorService',
        operation: 'rag.query',
        correlationId,
        requestId,
        provider: this.config.llmProvider,
        model: answer.metadata.model,
        status: terminalStatus,
        durationMs,
      });
      if (recordMetrics) {
        this.metricsService.recordRequestCompleted({
          operation: 'rag.query',
          provider: this.config.llmProvider,
          model: this.config.chatModel,
          status: terminalStatus,
          durationMs,
        });
      }
      return answer;
    } catch (err: unknown) {
      const durationMs = performance.now() - startTime;
      const classified = classifyAiException(err);
      const isPreAcceptanceRejection =
        classified.errorCategory === 'VALIDATION' ||
        classified.errorCategory === 'AUTHORIZATION' ||
        classified.errorCategory === 'AUTHENTICATION';

      if (classified.errorCategory === 'CANCELLED') {
        this.structuredLogger.warn({
          event: 'ai.request.cancelled',
          component: 'RAGOrchestratorService',
          operation: 'rag.query',
          correlationId,
          requestId,
          provider: this.config.llmProvider,
          model: this.config.chatModel,
          status: 'CANCELLED',
          durationMs,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        if (recordMetrics) {
          this.metricsService.recordRequestCompleted({
            operation: 'rag.query',
            provider: this.config.llmProvider,
            model: this.config.chatModel,
            status: 'CANCELLED',
            durationMs,
          });
        }
      } else {
        this.structuredLogger.emit({
          level: classified.isExpected ? 'WARN' : 'ERROR',
          event: 'ai.request.failed',
          component: 'RAGOrchestratorService',
          operation: 'rag.query',
          correlationId,
          requestId,
          provider: this.config.llmProvider,
          model: this.config.chatModel,
          status: 'FAILED',
          durationMs,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
          message: classified.safeMessage,
        });
        if (recordMetrics && !isPreAcceptanceRejection) {
          this.metricsService.recordRequestFailed({
            operation: 'rag.query',
            provider: this.config.llmProvider,
            model: this.config.chatModel,
            status: classified.errorCategory === 'PROVIDER_TIMEOUT' ? 'TIMEOUT' : 'FAILED',
            errorCategory: classified.errorCategory,
            errorCode: classified.errorCode,
            durationMs,
          });
        }
      }
      throw err;
    }
  }

  private async runPipeline(
    command: GenerateGroundedAnswerCommand,
    requestId: string,
    correlationId: string,
    startTime: number,
  ): Promise<RAGAnswer> {
    const { tenantId, query, promptPrivacy } = await this.executeQueryInitialization(
      command,
      requestId,
      correlationId,
    );

    if (promptPrivacy.classification === 'PROHIBITED_CLINICAL_OR_PHI') {
      const totalDurationMs = Math.round(performance.now() - startTime);
      this.observability.recordGeneration({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query,
        modelIdentifier: this.config.chatModel,
        promptVersion: 'none',
        retrievalCount: 0,
        contextChunkCount: 0,
        inputTokenEstimate: 0,
        outputTokenCount: 0,
        retrievalDurationMs: 0,
        contextDurationMs: 0,
        generationDurationMs: 0,
        validationDurationMs: 0,
        totalDurationMs,
        retryCount: 0,
        outcome: 'ABSTAINED',
        citationCount: 0,
        isGrounded: false,
        abstentionReason: promptPrivacy.reasonCode,
      });
      return RAGAnswer.abstain(
        promptPrivacy.userFacingMessage ??
          ConversationPrivacyGuardService.PROHIBITED_BOUNDARY_MESSAGE,
        'none',
        totalDurationMs,
      );
    }

    // 1a. Pipeline-wide timeout controller
    const overallTimeoutMs = this.config.requestTimeoutMs ?? 30000;
    const pipelineController = new AbortController();
    const overallTimeoutId = setTimeout(() => {
      pipelineController.abort();
    }, overallTimeoutMs);

    if (command.signal) {
      if (command.signal.aborted) {
        clearTimeout(overallTimeoutId);
        throw new GenerationCancelledException();
      }
      command.signal.addEventListener('abort', () => pipelineController.abort());
    }

    let retrievalDurationMs = 0;
    let contextDurationMs = 0;
    let generationDurationMs = 0;
    let validationDurationMs = 0;

    try {
      // 1b. Resolve and Authorize Conversation History (tenant-isolated, bounded, injection-sanitized)
      const historyResolution = await this.historyManager.resolveHistory({
        authContext: command.authContext,
        query,
        conversationId: command.conversationId,
        clientHistory: command.conversationHistory,
      });
      const activeHistory = this.privacyGuard.sanitizeHistoryMessages(
        historyResolution.boundedHistory,
      );

      // 1c. Resolve explicit document identifiers/filenames if present (AI-11.10)
      let scopedDocumentIds = command.documentIds;
      let effectiveTopK = command.topK ?? this.config.retrievalDefaultTopK ?? 5;
      let effectiveMinSimilarity =
        command.minSimilarity ?? this.config.retrievalSimilarityThreshold ?? 0.6;

      if (this.documentResolver && (!scopedDocumentIds || scopedDocumentIds.length === 0)) {
        const extractedRefs = DocumentReferenceExtractor.extract(query);
        if (extractedRefs.length > 0) {
          const resolutions = await Promise.all(
            extractedRefs.map((ref) =>
              this.documentResolver!.resolveByReference(
                tenantId,
                ref,
                command.authContext.allowedVisibilityScopes,
              ),
            ),
          );
          const indexedIds = Array.from(
            new Set(
              resolutions
                .filter((r) => r.status === 'INDEXED' && r.documentId)
                .map((r) => r.documentId!),
            ),
          );

          if (indexedIds.length > 0) {
            scopedDocumentIds = indexedIds;
            effectiveTopK = Math.max(effectiveTopK, 10);
            effectiveMinSimilarity = 0;
          } else {
            const totalDurationMs = Math.round(performance.now() - startTime);
            const { message, reason } = this.buildDocumentResolutionAbstention(resolutions);
            this.observability.recordGeneration({
              requestId,
              correlationId,
              tenantId,
              userId: command.authContext.userId,
              query,
              modelIdentifier: this.config.chatModel,
              promptVersion: 'none',
              retrievalCount: 0,
              contextChunkCount: 0,
              inputTokenEstimate: 0,
              outputTokenCount: 0,
              retrievalDurationMs: 0,
              contextDurationMs: 0,
              generationDurationMs: 0,
              validationDurationMs: 0,
              totalDurationMs,
              retryCount: 0,
              outcome: 'ABSTAINED',
              citationCount: 0,
              isGrounded: false,
              abstentionReason: reason,
            });
            return RAGAnswer.abstain(message, 'none', totalDurationMs);
          }
        }
      }

      // 2. Delegate to authorized retrieval pipeline
      // Symmetrically enforces tenant isolation, RBAC scopes, and soft-delete filters in SQL
      // Preserves raw user query without generative query rewriting (AI-07.6)
      const retrievalStartTime = performance.now();
      const retrievalResult = await this.retrievalUseCase.execute({
        query,
        authContext: command.authContext,
        topK: effectiveTopK,
        minSimilarity: effectiveMinSimilarity,
        documentIds: scopedDocumentIds,
        searchMode:
          command.searchMode ??
          (this.config.retrievalSearchMode as RetrievalSearchMode) ??
          RetrievalSearchMode.SEMANTIC,
        signal: pipelineController.signal,
        requestId,
        correlationId,
      });
      retrievalDurationMs = performance.now() - retrievalStartTime;

      // 3. Application-Level Abstention Policy (No Unnecessary LLM Invocation)

      // Case 3A: Zero chunks returned from authorized retrieval
      if (!retrievalResult.chunks || retrievalResult.chunks.length === 0) {
        const totalDurationMs = Math.round(performance.now() - startTime);
        this.logger.debug(
          `[Tenant: ${tenantId}] Zero authorized chunks returned for query. Abstaining without LLM call.`,
        );
        this.observability.recordGeneration({
          requestId,
          correlationId,
          tenantId,
          userId: command.authContext.userId,
          query,
          modelIdentifier: this.config.chatModel,
          promptVersion: 'none',
          retrievalCount: 0,
          contextChunkCount: 0,
          inputTokenEstimate: 0,
          outputTokenCount: 0,
          retrievalDurationMs,
          contextDurationMs: 0,
          generationDurationMs: 0,
          validationDurationMs: 0,
          totalDurationMs,
          retryCount: 0,
          outcome: 'ABSTAINED',
          citationCount: 0,
          isGrounded: false,
          abstentionReason: 'INSUFFICIENT_EVIDENCE',
        });
        return RAGAnswer.abstain(
          'No se encontró documentación o política verificada para responder a esta consulta.',
          'none',
          totalDurationMs,
        );
      }

      // Case 3B: Chunks exist but contain purely empty/whitespace text or fail authorization sanity check
      // Defense-in-depth: Ensure chunks strictly match the query's authorized tenant and visibility scopes
      const authorizedScopes = command.authContext.allowedVisibilityScopes;
      const validChunks = retrievalResult.chunks.filter((c) => {
        if (!c.content || c.content.trim().length === 0) {
          return false;
        }
        // If chunk has visibilityScope metadata and authorizedScopes is provided, verify scope boundary
        const chunkScope = (c.metadata as { visibilityScope?: string } | undefined)
          ?.visibilityScope;
        if (
          authorizedScopes &&
          authorizedScopes.length > 0 &&
          chunkScope &&
          !authorizedScopes.includes(chunkScope as VisibilityScope)
        ) {
          this.logger.error(
            `[Defense-in-depth] Chunk ${c.chunkId.value} scope (${chunkScope}) violates authorized scopes (${authorizedScopes.join(',')}). Dropping chunk.`,
          );
          return false;
        }
        return true;
      });

      if (validChunks.length === 0) {
        const totalDurationMs = Math.round(performance.now() - startTime);
        this.logger.debug(
          `[Tenant: ${tenantId}] Retrieved chunks contain no non-empty content. Abstaining without LLM call.`,
        );
        this.observability.recordGeneration({
          requestId,
          correlationId,
          tenantId,
          userId: command.authContext.userId,
          query,
          modelIdentifier: this.config.chatModel,
          promptVersion: 'none',
          retrievalCount: retrievalResult.chunks.length,
          contextChunkCount: 0,
          inputTokenEstimate: 0,
          outputTokenCount: 0,
          retrievalDurationMs,
          contextDurationMs: 0,
          generationDurationMs: 0,
          validationDurationMs: 0,
          totalDurationMs,
          retryCount: 0,
          outcome: 'ABSTAINED',
          citationCount: 0,
          isGrounded: false,
          abstentionReason: 'EMPTY_CHUNK_CONTENT',
        });
        return RAGAnswer.abstain(
          'No se encontró documentación con contenido verificable para responder a esta consulta.',
          'none',
          totalDurationMs,
        );
      }

      // Case 3C: Low-confidence / Out-of-domain retrieval
      const minSimilarityThreshold = effectiveMinSimilarity;
      const topSimilarityScore = Math.max(...validChunks.map((c) => c.similarity.value));

      if (topSimilarityScore < minSimilarityThreshold) {
        const totalDurationMs = Math.round(performance.now() - startTime);
        this.logger.debug(
          `[Tenant: ${tenantId}] Top chunk similarity (${topSimilarityScore.toFixed(3)}) is below threshold (${minSimilarityThreshold}). Abstaining without LLM call.`,
        );
        this.observability.recordGeneration({
          requestId,
          correlationId,
          tenantId,
          userId: command.authContext.userId,
          query,
          modelIdentifier: this.config.chatModel,
          promptVersion: 'none',
          retrievalCount: retrievalResult.chunks.length,
          contextChunkCount: 0,
          inputTokenEstimate: 0,
          outputTokenCount: 0,
          retrievalDurationMs,
          contextDurationMs: 0,
          generationDurationMs: 0,
          validationDurationMs: 0,
          totalDurationMs,
          retryCount: 0,
          outcome: 'ABSTAINED',
          citationCount: 0,
          isGrounded: false,
          abstentionReason: 'LOW_SIMILARITY',
        });
        return RAGAnswer.abstain(
          'La información disponible no cuenta con suficiente relevancia para responder con certeza a esta consulta.',
          'none',
          totalDurationMs,
        );
      }

      // 4. Construct Bounded Generation Context with strict provenance and diversity controls
      const contextStartTime = performance.now();
      const constructedContext = await this.contextBuilder.buildContext({
        query,
        evidenceChunks: validChunks,
        conversationHistory: activeHistory,
        options: {
          tenantId,
          allowedVisibilityScopes: authorizedScopes,
          maxSources: 5,
          maxChunksPerSource: 3,
          filterSuspiciousContent: true,
        },
      });
      contextDurationMs = performance.now() - contextStartTime;

      if (!constructedContext.includedChunks || constructedContext.includedChunks.length === 0) {
        const totalDurationMs = Math.round(performance.now() - startTime);
        this.logger.warn(
          `[Tenant: ${tenantId}] All evidence chunks exceeded context token budget. Abstaining.`,
        );
        this.observability.recordGeneration({
          requestId,
          correlationId,
          tenantId,
          userId: command.authContext.userId,
          query,
          modelIdentifier: this.config.chatModel,
          promptVersion: 'none',
          retrievalCount: retrievalResult.chunks.length,
          contextChunkCount: 0,
          inputTokenEstimate: 0,
          outputTokenCount: 0,
          retrievalDurationMs,
          contextDurationMs,
          generationDurationMs: 0,
          validationDurationMs: 0,
          totalDurationMs,
          retryCount: 0,
          outcome: 'ABSTAINED',
          citationCount: 0,
          isGrounded: false,
          abstentionReason: 'CONTEXT_BUDGET_EXCEEDED',
        });
        return RAGAnswer.abstain(
          'El contexto de evidencia no pudo ser procesado dentro de los límites de tamaño permitidos.',
          'none',
          totalDurationMs,
        );
      }

      // 5. Invoke Grounded Generation via ILLMProviderPort (bounded by pipelineController signal)
      const generationStartTime = performance.now();
      const generationResult = await this.groundedGenerator.generateGroundedAnswer({
        query,
        constructedContext,
        conversationHistory: activeHistory,
        signal: pipelineController.signal,
      });
      generationDurationMs = performance.now() - generationStartTime;

      // 6. Authoritative Citation Validation & Groundedness Verification
      const validationStartTime = performance.now();
      const validation = await this.runCitationValidationSpan(
        () =>
          this.citationValidator.validateResponse({
            query,
            constructedContext,
            generationResult,
            requestId,
            correlationId,
          }),
        {
          citationsCheckedCount: generationResult.citedChunkIds.length,
          correlationId,
          requestId,
        },
      );
      validationDurationMs = performance.now() - validationStartTime;

      // 6b-9. Final Response Privacy Validation, Turn Persistence, Observability & Assembly
      return await this.runResponseFinalizeSpan(
        async () => {
          const responsePrivacy = this.privacyGuard.validateAndSanitizeResponse(
            validation.adjustedAnswer,
          );
          const finalAnswer = responsePrivacy.sanitizedAnswer;
          const finalGrounded = responsePrivacy.safe ? validation.isGrounded : false;
          const finalCitations = responsePrivacy.safe ? validation.verifiedCitations : [];
          const finalAbstentionReason = responsePrivacy.safe
            ? validation.abstentionReason
            : (responsePrivacy.reasonCode ?? 'RESPONSE_PRIVACY_BLOCKED');

          // 7. Record turn in persistent/in-memory session if conversation tracking is enabled
          if (command.conversationId) {
            await this.historyManager.recordTurn({
              tenantId,
              userId: command.authContext.userId,
              conversationId: command.conversationId,
              query,
              answer: finalAnswer,
            });
          }

          const totalDurationMs = Math.round(performance.now() - startTime);

          // 8. Record telemetry log for successful/ungrounded generation
          this.observability.recordGeneration({
            requestId,
            correlationId,
            tenantId,
            userId: command.authContext.userId,
            query,
            modelIdentifier: generationResult.modelIdentifier,
            promptVersion: generationResult.promptVersion,
            retrievalCount: retrievalResult.chunks.length,
            contextChunkCount: constructedContext.includedChunks.length,
            inputTokenEstimate: constructedContext.totalContextTokens,
            outputTokenCount: generationResult.completionTokens,
            retrievalDurationMs,
            contextDurationMs,
            generationDurationMs,
            validationDurationMs,
            totalDurationMs,
            retryCount: 0,
            outcome: finalGrounded ? 'SUCCESS' : 'UNGROUNDED',
            citationCount: finalCitations.length,
            isGrounded: finalGrounded,
            abstentionReason: finalAbstentionReason ?? undefined,
          });

          // 9. Enforce final grounded response contract
          return RAGAnswer.create({
            answer: finalAnswer,
            grounded: finalGrounded,
            sources: finalCitations,
            metadata: {
              model: generationResult.modelIdentifier,
              retrievalCount: retrievalResult.chunks.length,
              latencyMs: totalDurationMs,
              finishReason: finalAbstentionReason ?? generationResult.finishReason,
            },
          });
        },
        {
          retrievalCount: retrievalResult.chunks.length,
          selectedChunks: constructedContext.includedChunks.length,
          model: generationResult.modelIdentifier,
          correlationId,
          requestId,
        },
      );
    } catch (error: unknown) {
      const totalDurationMs = Math.round(performance.now() - startTime);
      let outcome: GenerationOutcome = 'PROVIDER_ERROR';
      let finalError = error;

      if (command.signal?.aborted || error instanceof GenerationCancelledException) {
        outcome = 'CANCELLED';
        finalError = new GenerationCancelledException();
      } else if (pipelineController.signal.aborted || error instanceof ProviderTimeoutException) {
        outcome = 'TIMEOUT';
        finalError = new ProviderTimeoutException(
          `RAG pipeline execution timed out after ${overallTimeoutMs}ms.`,
        );
      } else if (
        error instanceof UnauthorizedRetrievalException ||
        error instanceof EmptyRetrievalQueryException
      ) {
        outcome = 'VALIDATION_ERROR';
      }

      this.observability.recordGeneration({
        requestId,
        correlationId,
        tenantId,
        userId: command.authContext.userId,
        query,
        modelIdentifier: this.config.chatModel,
        promptVersion: 'none',
        retrievalCount: 0,
        contextChunkCount: 0,
        inputTokenEstimate: 0,
        outputTokenCount: 0,
        retrievalDurationMs,
        contextDurationMs,
        generationDurationMs,
        validationDurationMs,
        totalDurationMs,
        retryCount: 0,
        outcome,
        citationCount: 0,
        isGrounded: false,
        failureCategory: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : String(error),
      });

      throw finalError;
    } finally {
      clearTimeout(overallTimeoutId);
    }
  }

  private buildDocumentResolutionAbstention(resolutions: readonly ResolvedDocumentReference[]): {
    message: string;
    reason: string;
  } {
    const priority = [
      'INACCESSIBLE',
      'PROCESSING',
      'INDEXING_FAILED',
      'NO_CONTENT',
      'NOT_FOUND',
    ] as const;

    const primary =
      priority
        .map((status) => resolutions.find((r) => r.status === status))
        .find((r): r is ResolvedDocumentReference => r !== undefined) ?? resolutions[0];

    if (!primary) {
      return {
        message:
          'No se encontró documentación o política verificada para responder a esta consulta.',
        reason: 'INSUFFICIENT_EVIDENCE',
      };
    }

    const refLabel = primary.reference.raw;
    switch (primary.status) {
      case 'PROCESSING':
        return {
          message: `El documento '${refLabel}' existe, pero actualmente se encuentra en proceso de ingestión o indexación. Intenta nuevamente cuando haya finalizado.`,
          reason: 'DOCUMENT_PROCESSING',
        };
      case 'INDEXING_FAILED':
        return {
          message: `El documento '${refLabel}' existe, pero su indexación falló y no está disponible para recuperación.`,
          reason: 'DOCUMENT_INDEXING_FAILED',
        };
      case 'NO_CONTENT':
        return {
          message: `El documento '${refLabel}' existe y está activo, pero no contiene fragmentos recuperables.`,
          reason: 'DOCUMENT_NO_CONTENT',
        };
      case 'INACCESSIBLE':
        return {
          message: `El documento '${refLabel}' no está disponible bajo los permisos o estado de aprobación actuales.`,
          reason: 'DOCUMENT_INACCESSIBLE',
        };
      case 'NOT_FOUND':
      default:
        return {
          message: `No se encontró ningún documento autorizado con el identificador '${refLabel}'.`,
          reason: 'DOCUMENT_NOT_FOUND',
        };
    }
  }

  private async executeQueryInitialization(
    command: GenerateGroundedAnswerCommand,
    requestId: string,
    correlationId: string,
  ): Promise<{
    tenantId: string;
    query: string;
    promptPrivacy: ReturnType<ConversationPrivacyGuardService['evaluatePrompt']>;
  }> {
    const initializeCore = () => {
      // 1. Mandatory server-side authorization and query validation
      if (
        !command.authContext ||
        !command.authContext.tenantId ||
        command.authContext.tenantId.trim().length === 0
      ) {
        throw new UnauthorizedRetrievalException('Tenant identification is required.');
      }

      if (
        !command.query ||
        typeof command.query !== 'string' ||
        command.query.trim().length === 0
      ) {
        throw new EmptyRetrievalQueryException('Query string must be non-empty.');
      }

      const tenantId = command.authContext.tenantId.trim();
      const query = command.query.trim();

      // 1.1 Pre-retrieval Prompt Privacy Boundary Gate (AI-10.9-05)
      // Prevents prohibited clinical/patient-record/PHI prompts from reaching retrieval embeddings or LLM providers.
      const promptPrivacy = this.privacyGuard.evaluatePrompt(query);

      return { tenantId, query, promptPrivacy };
    };

    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return initializeCore();
    }

    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
          correlation_id: correlationId,
          request_id: requestId,
          execution_id: requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.QUERY_INITIALIZE}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const result = initializeCore();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status =
            result.promptPrivacy.classification === 'PROHIBITED_CLINICAL_OR_PHI'
              ? 'ABSTAINED'
              : 'SUCCESS';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
            status,
            outcome: status,
            query_length: result.query.length,
            privacy_classification: result.promptPrivacy.classification,
            duration_ms: durationMs,
          });
          return result;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
            status: 'FAILED',
            outcome: 'FAILED',
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runCitationValidationSpan<
    T extends {
      readonly isGrounded: boolean;
      readonly adjustedAnswer: string;
      readonly verifiedCitations: ReturnType<
        ICitationValidatorPort['validateResponse']
      >['verifiedCitations'];
      readonly unverifiedChunkIds: readonly string[];
      readonly abstentionReason?: string | null;
    },
  >(
    fn: () => T,
    params: {
      citationsCheckedCount: number;
      correlationId: string;
      requestId: string;
    },
  ): Promise<T> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    const strategy = 'request_scoped_evidence_pool';
    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
          citation_validation_strategy: strategy,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const validation = fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = validation.isGrounded ? 'SUCCESS' : 'ABSTAINED';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
            status,
            outcome: status,
            citation_validation_strategy: strategy,
            citations_checked_count: params.citationsCheckedCount,
            valid_citations_count: validation.verifiedCitations.length,
            invalid_citations_count: validation.unverifiedChunkIds.length,
            grounded: validation.isGrounded,
            ...(validation.abstentionReason
              ? { abstention_reason: validation.abstentionReason }
              : {}),
            duration_ms: durationMs,
          });
          return validation;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
            status: 'FAILED',
            outcome: 'FAILED',
            citation_validation_strategy: strategy,
            citations_checked_count: params.citationsCheckedCount,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async runResponseFinalizeSpan(
    fn: () => Promise<RAGAnswer>,
    params: {
      retrievalCount: number;
      selectedChunks: number;
      model: string;
      correlationId: string;
      requestId: string;
    },
  ): Promise<RAGAnswer> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    return this.runTracer.runInSpan(
      {
        name: RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'rag',
          operation: RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
          model: params.model,
          correlation_id: params.correlationId,
          request_id: params.requestId,
          execution_id: params.requestId,
        },
        tags: ['subsystem:rag', `op:${RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const answer = await fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = answer.grounded ? 'SUCCESS' : 'ABSTAINED';
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
            status,
            outcome: status,
            grounded: answer.grounded,
            retrieval_count: params.retrievalCount,
            selected_chunks: params.selectedChunks,
            citation_count: answer.sources.length,
            ...(answer.metadata?.finishReason
              ? { finish_reason: answer.metadata.finishReason }
              : {}),
            ...(typeof answer.metadata?.latencyMs === 'number'
              ? { total_duration_ms: answer.metadata.latencyMs }
              : {}),
            duration_ms: durationMs,
          });
          return answer;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
            status: 'FAILED',
            outcome: 'FAILED',
            retrieval_count: params.retrievalCount,
            selected_chunks: params.selectedChunks,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }
}
