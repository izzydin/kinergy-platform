import {
  AnswerabilityExpectation,
  ControlledContextFixture,
  EvaluationCaseCategory,
  EvaluationContextSnapshot,
  EvaluationError,
  EvaluationLanguage,
  EvaluationRunConfig,
  ExpectedCitationSource,
  GenerationCompletionStatus,
  IGenerationEvaluationAdapter,
  NormalizedGenerationResult,
} from '../../domain/evaluation/evaluation-contracts';
import {
  AiConfigurationInvalidException,
  GenerationCancelledException,
  InputTooLargeException,
  LLMProviderUnavailableException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { CitationValidationResult } from '../../domain/models/citation-validation-result.model';
import { RAGConstructedContext } from '../../domain/models/rag-constructed-context.model';
import { RAGEvidenceChunk } from '../../domain/models/rag-evidence-chunk.model';
import { StructuredGenerationResult } from '../../domain/models/structured-generation-result.model';
import { RAGSourceCitation } from '../../domain/value-objects/rag-source-citation.vo';
import { ICitationValidatorPort } from '../../ports/inbound/citation-validator.port';
import { IGroundedGenerationPort } from '../../ports/inbound/grounded-generation.port';
import { IRAGContextBuilderPort } from '../../ports/inbound/rag-context-builder.port';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';

export interface GenerationEvaluationInput {
  readonly caseId: string;
  readonly query: string;
  readonly language: EvaluationLanguage;
  readonly category: EvaluationCaseCategory;
  readonly expectedFacts: readonly string[];
  readonly requiredClaims: readonly string[];
  readonly prohibitedClaims: readonly string[];
  readonly expectedSources: readonly ExpectedCitationSource[];
  readonly answerability: AnswerabilityExpectation;
  readonly controlledContext: ControlledContextFixture;
  readonly config: EvaluationRunConfig;
  readonly requestedPromptVersion?: string;
  readonly authContext: RetrievalAuthContext;
  readonly executionMetadata: {
    readonly runId: string;
    readonly correlationId: string;
    readonly requestId: string;
  };
  readonly signal?: AbortSignal;
}

export type GenerationSuccessStatus =
  'SUCCESS_ANSWER' | 'SUCCESS_ABSTENTION' | 'SUCCESS_EMPTY_RESPONSE';

export type GenerationFailureStatus =
  | 'INVALID_INPUT'
  | 'AUTHORIZATION_FAILURE'
  | 'CONTEXT_BUILD_FAILURE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'TOKEN_LIMIT_EXCEEDED'
  | 'CANCELLED'
  | 'GENERATION_FAILURE';

export type GenerationAdapterOutcome =
  | {
      readonly ok: true;
      readonly status: GenerationSuccessStatus;
      readonly result: NormalizedGenerationResult;
      readonly contextSnapshot: EvaluationContextSnapshot;
      readonly verifiedCitations: readonly RAGSourceCitation[];
      readonly citationValidation?: CitationValidationResult;
      readonly adapterDurationMs: number;
      readonly correlationId: string;
    }
  | {
      readonly ok: false;
      readonly status: GenerationFailureStatus;
      readonly error: EvaluationError;
      readonly adapterDurationMs: number;
      readonly correlationId: string;
    };

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.trim().length / 4));
}

function hashContext(formattedContext: string, includedIds: readonly string[]): string {
  const input = `${includedIds.join('|')}::${formattedContext}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `ctx_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function toEvidenceChunks(fixture: ControlledContextFixture): readonly RAGEvidenceChunk[] {
  // Preserve exact caller-supplied chunk ordering
  return fixture.chunks.map((c, idx) =>
    RAGEvidenceChunk.create({
      chunkId: c.chunkKey,
      documentId: c.documentKey,
      documentTitle: c.documentTitle,
      documentVersionNumber: c.revisionNumber,
      content: c.content,
      tokenCount: estimateTokens(c.content),
      similarityScore: 1.0,
      pageNumber: c.pageNumber,
      sectionHierarchy: c.sectionPath ? [...c.sectionPath] : undefined,
      retrievalStrategy: 'CONTROLLED_CONTEXT',
      semanticRank: idx + 1,
    }),
  );
}

function classifyGenerationError(
  err: unknown,
  caseId: string,
): { status: GenerationFailureStatus; error: EvaluationError } {
  const occurredAt = new Date().toISOString();

  if (err instanceof ProviderTimeoutException) {
    return {
      status: 'PROVIDER_TIMEOUT',
      error: {
        code: 'GENERATION_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message: err.message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: true,
        occurredAt,
      },
    };
  }

  if (err instanceof LLMProviderUnavailableException || err instanceof ModelNotFoundException) {
    return {
      status: 'PROVIDER_UNAVAILABLE',
      error: {
        code: 'GENERATION_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message: err.message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: true,
        occurredAt,
      },
    };
  }

  if (err instanceof InputTooLargeException) {
    return {
      status: 'TOKEN_LIMIT_EXCEEDED',
      error: {
        code: 'RESOURCE_EXHAUSTION',
        scope: 'CASE_RECOVERABLE',
        message: err.message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: false,
        occurredAt,
      },
    };
  }

  if (err instanceof GenerationCancelledException) {
    return {
      status: 'CANCELLED',
      error: {
        code: 'CANCELLED',
        scope: 'CASE_RECOVERABLE',
        message: err.message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: false,
        occurredAt,
      },
    };
  }

  if (err instanceof AiConfigurationInvalidException) {
    return {
      status: 'INVALID_INPUT',
      error: {
        code: 'CONFIGURATION_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message: err.message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: false,
        occurredAt,
      },
    };
  }

  const message = err instanceof Error ? err.message : 'Unknown generation error';
  const isTimeout =
    (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) ||
    /timeout|timed out/i.test(message);

  if (isTimeout) {
    return {
      status: 'PROVIDER_TIMEOUT',
      error: {
        code: 'GENERATION_FAILURE',
        scope: 'CASE_RECOVERABLE',
        message,
        component: 'GenerationEvaluationAdapter',
        caseId,
        retryable: true,
        occurredAt,
      },
    };
  }

  return {
    status: 'GENERATION_FAILURE',
    error: {
      code: 'GENERATION_FAILURE',
      scope: 'CASE_RECOVERABLE',
      message,
      component: 'GenerationEvaluationAdapter',
      caseId,
      retryable: false,
      occurredAt,
    },
  };
}

/**
 * Generation-only evaluation adapter wrapping IRAGContextBuilderPort, IGroundedGenerationPort,
 * and optional ICitationValidatorPort. Never invokes retrieval or conversation persistence.
 */
export class GenerationEvaluationAdapter implements IGenerationEvaluationAdapter {
  constructor(
    private readonly contextBuilder: IRAGContextBuilderPort,
    private readonly groundedGeneration: IGroundedGenerationPort,
    private readonly citationValidator?: ICitationValidatorPort,
    private readonly providerName = 'ollama',
    private readonly defaultAuthContext?: RetrievalAuthContext,
  ) {}

  public async evaluateGeneration(params: {
    readonly query: string;
    readonly context: ControlledContextFixture | EvaluationContextSnapshot;
    readonly language: EvaluationLanguage;
    readonly config: EvaluationRunConfig;
    readonly signal?: AbortSignal;
  }): Promise<NormalizedGenerationResult> {
    if (!this.defaultAuthContext) {
      throw new Error(
        'GenerationEvaluationAdapter requires defaultAuthContext for evaluateGeneration().',
      );
    }
    if (!('chunks' in params.context)) {
      throw new Error(
        'evaluateGeneration() requires ControlledContextFixture with explicit chunks.',
      );
    }

    const outcome = await this.executeEvaluationGeneration({
      caseId: 'gen-direct',
      query: params.query,
      language: params.language,
      category: 'gym_operations',
      expectedFacts: [],
      requiredClaims: [],
      prohibitedClaims: [],
      expectedSources: [],
      answerability: { status: 'answerable', abstentionExpected: false },
      controlledContext: params.context,
      config: params.config,
      authContext: this.defaultAuthContext,
      executionMetadata: {
        runId: 'eval-gen-direct',
        correlationId: 'eval-gen-direct',
        requestId: 'eval-gen-direct',
      },
      signal: params.signal,
    });

    if (!outcome.ok) {
      throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
    }
    return outcome.result;
  }

  public async executeEvaluationGeneration(
    input: GenerationEvaluationInput,
  ): Promise<GenerationAdapterOutcome> {
    const adapterStart = performance.now();
    const correlationId = input.executionMetadata.correlationId;

    if (!input.caseId.trim() || !input.query.trim()) {
      return {
        ok: false,
        status: 'INVALID_INPUT',
        error: {
          code: 'INVALID_EVALUATION_CASE',
          scope: 'CASE_RECOVERABLE',
          message: 'GenerationEvaluationInput requires non-empty caseId and query.',
          component: 'GenerationEvaluationAdapter',
          caseId: input.caseId,
          retryable: false,
          occurredAt: new Date().toISOString(),
        },
        adapterDurationMs: performance.now() - adapterStart,
        correlationId,
      };
    }

    if (
      !input.authContext.tenantId.trim() ||
      !input.authContext.userId.trim() ||
      input.authContext.allowedVisibilityScopes.length === 0
    ) {
      return {
        ok: false,
        status: 'AUTHORIZATION_FAILURE',
        error: {
          code: 'AUTHORIZATION_FAILURE',
          scope: 'CASE_RECOVERABLE',
          message: 'Valid server-resolved authContext is required.',
          component: 'GenerationEvaluationAdapter',
          caseId: input.caseId,
          retryable: false,
          occurredAt: new Date().toISOString(),
        },
        adapterDurationMs: performance.now() - adapterStart,
        correlationId,
      };
    }

    let constructedContext: RAGConstructedContext;
    try {
      const evidenceChunks = toEvidenceChunks(input.controlledContext);
      constructedContext = await this.contextBuilder.buildContext({
        query: input.query,
        evidenceChunks,
        options: {
          tenantId: input.authContext.tenantId,
          allowedVisibilityScopes: [...input.authContext.allowedVisibilityScopes],
        },
      });
    } catch (ctxErr: unknown) {
      return {
        ok: false,
        status: 'CONTEXT_BUILD_FAILURE',
        error: {
          code: 'GENERATION_FAILURE',
          scope: 'CASE_RECOVERABLE',
          message: ctxErr instanceof Error ? ctxErr.message : 'Failed to construct context.',
          component: 'RAGContextBuilderPort',
          caseId: input.caseId,
          retryable: false,
          occurredAt: new Date().toISOString(),
        },
        adapterDurationMs: performance.now() - adapterStart,
        correlationId,
      };
    }

    const genStart = performance.now();
    let structured: StructuredGenerationResult;
    try {
      structured = await this.groundedGeneration.generateGroundedAnswer({
        query: input.query,
        constructedContext,
        language: input.language,
        temperature: input.config.temperature,
        maxTokens: input.config.maxTokens,
        signal: input.signal,
      });
    } catch (genErr: unknown) {
      const classified = classifyGenerationError(genErr, input.caseId);
      return {
        ok: false,
        status: classified.status,
        error: classified.error,
        adapterDurationMs: performance.now() - adapterStart,
        correlationId,
      };
    }
    const generationDurationMs = performance.now() - genStart;

    const includedIds = constructedContext.includedChunks.map((c) => c.chunkId);
    const excludedIds = constructedContext.excludedChunks.map((c) => c.chunkId);
    const contextHash = hashContext(constructedContext.formattedContext, includedIds);

    const contextSnapshot: EvaluationContextSnapshot = {
      query: input.query,
      selectedChunkIds: includedIds,
      excludedChunkIds: excludedIds,
      orderingPreserved: true,
      tokenUsage: {
        systemPromptTokens: constructedContext.systemPromptTokens,
        historyTokens: constructedContext.historyTokens,
        evidenceTokens: constructedContext.evidenceTokens,
        totalContextTokens: constructedContext.totalContextTokens,
        budgetRemaining: constructedContext.budgetRemaining,
      },
      truncatedChunkCount: constructedContext.omittedChunkCount,
      promptVersion: structured.promptVersion,
      promptTemplateId: structured.promptVersion,
      contextHash,
    };

    let citationValidation: CitationValidationResult | undefined;
    let verifiedCitations: readonly RAGSourceCitation[] = [];
    let citedChunkIds = structured.citedChunkIds;
    let unverifiedChunkIds = structured.unverifiedChunkIds;
    let grounded = structured.grounded;
    let abstentionReason = structured.abstentionReason ?? null;

    if (this.citationValidator) {
      citationValidation = this.citationValidator.validateResponse({
        query: input.query,
        constructedContext,
        generationResult: structured,
      });
      verifiedCitations = citationValidation.verifiedCitations;
      citedChunkIds = citationValidation.verifiedCitations.map((v) => v.chunkId);
      unverifiedChunkIds = citationValidation.unverifiedChunkIds;
      grounded = citationValidation.isGrounded;
      abstentionReason = citationValidation.abstentionReason ?? null;
    }

    const trimmedAnswer = structured.answer.trim();
    const completionStatus: GenerationCompletionStatus = !grounded ? 'ABSTAINED' : 'COMPLETED';
    const outcomeStatus: GenerationSuccessStatus =
      trimmedAnswer.length === 0
        ? 'SUCCESS_EMPTY_RESPONSE'
        : !grounded
          ? 'SUCCESS_ABSTENTION'
          : 'SUCCESS_ANSWER';

    const result: NormalizedGenerationResult = {
      query: input.query,
      contextRef: {
        contextHash,
        includedChunkIds: includedIds,
      },
      answer: structured.answer,
      grounded,
      citedChunkIds,
      unverifiedChunkIds,
      abstentionReason,
      modelProvider: this.providerName,
      modelIdentifier: structured.modelIdentifier,
      promptVersion: structured.promptVersion,
      generationParameters: {
        temperature: input.config.temperature ?? 0.2,
        maxTokens: input.config.maxTokens ?? 512,
        contextWindow: 4096,
      },
      inputTokens: { available: true, value: structured.promptTokens },
      outputTokens: { available: true, value: structured.completionTokens },
      timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
      totalDurationMs: generationDurationMs,
      status: completionStatus,
    };

    return {
      ok: true,
      status: outcomeStatus,
      result,
      contextSnapshot,
      verifiedCitations,
      citationValidation,
      adapterDurationMs: performance.now() - adapterStart,
      correlationId,
    };
  }
}
