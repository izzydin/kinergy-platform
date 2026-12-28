import { Injectable, Inject, Optional, Logger } from '@nestjs/common';
import {
  IGroundedGenerationPort,
  GenerateGroundedPromptCommand,
  StructuredGenerationResult,
  ILLMProviderPort,
  buildRAGSystemPrompt,
  buildRAGUserPrompt,
  validatePromptStructure,
  KINERGY_RAG_PROMPT_VERSION,
  ChatMessage,
  GenerationCancelledException,
  ModelNotFoundException,
  AiConfigurationInvalidException,
  InputTooLargeException,
  StructuredOutputValidator,
  EvidenceAliasRegistry,
} from '@kinergy-platform/core';
import { AI_CONFIG_TOKEN, AI_LLM_PROVIDER_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { RAG_TRACE_OPERATIONS } from '../../observability/rag-trace-topology';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../../observability/structured-ai-logger.service';

/**
 * Production implementation of IGroundedGenerationPort.
 *
 * Enforces:
 * 1. Versioned system prompt integration (KINERGY_RAG_PROMPT_VERSION).
 * 2. Provider-agnostic structured JSON decoding via ILLMProviderPort.
 * 3. Strict citation validation: cross-checks cited chunk IDs against the authorized
 *    retrieval evidence pool, filtering out hallucinated citations.
 * 4. Resilient fallback for malformed or unparseable JSON outputs.
 * 5. Bounded generation parameters (temperature, maxTokens, context limits).
 */
@Injectable()
export class GroundedGenerationService implements IGroundedGenerationPort {
  private readonly logger = new Logger(GroundedGenerationService.name);
  private readonly config: AiConfiguration;
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly tracingService: AiTracingService;

  constructor(
    @Inject(AI_LLM_PROVIDER_TOKEN)
    private readonly llmProvider: ILLMProviderPort,
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: AiConfiguration,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.tracingService = tracingService ?? new AiTracingService();
  }

  public async generateGroundedAnswer(
    command: GenerateGroundedPromptCommand,
  ): Promise<StructuredGenerationResult> {
    const modelIdentifier = this.llmProvider.getModelIdentifier();
    const provider = this.config.llmProvider;

    return this.tracingService.startSpan(
      {
        name: 'ai.grounded_generation',
        kind: 'INTERNAL',
        attributes: {
          component: GroundedGenerationService.name,
          operation: 'rag.grounded_generation',
          'ai.provider': provider,
          'ai.model': modelIdentifier,
        },
      },
      async (span) => {
        const runCore = async (): Promise<StructuredGenerationResult> => {
          const res = await this.executeGroundedAnswer(command, span);
          if (!res.grounded) {
            span.setOutcome('ABSTAINED');
          }
          return res;
        };

        if (!this.runTracer || !this.runTracer.isEnabled()) {
          return runCore();
        }

        const temperature = command.temperature ?? this.config.chatTemperature ?? 0.2;
        const maxTokens = command.maxTokens ?? this.config.chatMaxTokens ?? 512;
        const modelConfig = `temp_${temperature}_max_${maxTokens}`;

        return this.runTracer.runInSpan(
          {
            name: RAG_TRACE_OPERATIONS.LLM_GENERATE,
            runType: 'llm',
            metadata: {
              service: 'kinergy-api',
              environment: process.env.NODE_ENV ?? 'development',
              subsystem: 'rag',
              operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
              provider,
              model: modelIdentifier,
              prompt_version: KINERGY_RAG_PROMPT_VERSION,
              model_config: modelConfig,
            },
            tags: [
              'subsystem:rag',
              `op:${RAG_TRACE_OPERATIONS.LLM_GENERATE}`,
              `provider:${provider}`,
              `model:${modelIdentifier}`,
            ],
          },
          async (run) => {
            const spanStart = performance.now();
            try {
              const res = await runCore();
              const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
              const status = res.grounded ? 'SUCCESS' : 'ABSTAINED';
              const hasPromptTokens = typeof res.promptTokens === 'number' && res.promptTokens > 0;
              const hasCompletionTokens =
                typeof res.completionTokens === 'number' && res.completionTokens > 0;

              run.setOutputs({
                operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
                status,
                outcome: status,
                grounded: res.grounded,
                finish_reason: res.finishReason ?? 'stop',
                ...(hasPromptTokens ? { prompt_tokens: res.promptTokens } : {}),
                ...(hasCompletionTokens ? { completion_tokens: res.completionTokens } : {}),
                ...(hasPromptTokens && hasCompletionTokens
                  ? { total_tokens: res.promptTokens + res.completionTokens }
                  : {}),
                timeout_status: false,
                cancelled_status: false,
                duration_ms: durationMs,
              });
              return res;
            } catch (err: unknown) {
              const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
              const classified = classifyAiException(err);
              const isCancelled =
                classified.errorCategory === 'CANCELLED' || command.signal?.aborted === true;
              const isTimeout = classified.errorCategory === 'PROVIDER_TIMEOUT';
              const status = isCancelled ? 'CANCELLED' : isTimeout ? 'TIMEOUT' : 'FAILED';

              run.setOutputs({
                operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
                status,
                outcome: status,
                timeout_status: isTimeout,
                cancelled_status: isCancelled,
                error_category: classified.errorCategory,
                error_code: classified.errorCode,
                duration_ms: durationMs,
              });
              throw err;
            }
          },
        );
      },
    );
  }

  private async executeGroundedAnswer(
    command: GenerateGroundedPromptCommand,
    activeSpan?: { setAttribute(key: string, value: string | number | boolean): void },
  ): Promise<StructuredGenerationResult> {
    const startPerf = performance.now();
    const promptVersion = KINERGY_RAG_PROMPT_VERSION;
    const modelIdentifier = this.llmProvider.getModelIdentifier();
    const provider = this.config.llmProvider;

    this.structuredLogger.info({
      event: 'ai.generation.started',
      component: GroundedGenerationService.name,
      operation: 'rag.grounded_generation',
      provider,
      model: modelIdentifier,
    });

    // 0. Prompt-construction validation: fail closed on missing/malformed context
    if (!command.query || typeof command.query !== 'string' || command.query.trim().length === 0) {
      this.structuredLogger.warn({
        event: 'ai.generation.failed',
        component: GroundedGenerationService.name,
        operation: 'rag.grounded_generation',
        provider,
        model: modelIdentifier,
        status: 'FAILED',
        durationMs: performance.now() - startPerf,
        errorCategory: 'VALIDATION',
        errorCode: 'INVALID_PROMPT_INPUT',
      });
      throw new Error('Query cannot be empty for grounded generation.');
    }

    if (
      !command.constructedContext ||
      typeof command.constructedContext.formattedContext !== 'string'
    ) {
      this.structuredLogger.warn({
        event: 'ai.generation.failed',
        component: GroundedGenerationService.name,
        operation: 'rag.grounded_generation',
        provider,
        model: modelIdentifier,
        status: 'FAILED',
        durationMs: performance.now() - startPerf,
        errorCategory: 'VALIDATION',
        errorCode: 'INVALID_PROMPT_CONTEXT',
      });
      throw new Error('Constructed context is invalid or missing.');
    }

    // 1. Build authoritative versioned system prompt
    const systemPrompt = buildRAGSystemPrompt({ language: command.language });

    // 2. Format conversation history summary if provided
    const conversationHistorySummary = this.formatConversationHistory(
      command.conversationHistory ?? [],
    );

    // 2b. Create request-scoped evidence alias registry (S1, S2, ...) so internal UUIDs are never exposed to the LLM
    const aliasRegistry = EvidenceAliasRegistry.fromChunks(
      command.constructedContext.includedChunks,
    );
    const aliasedFormattedEvidence = aliasRegistry.rewriteContextWithAliases(
      command.constructedContext.formattedContext,
    );

    // 3. Format user prompt with untrusted aliased evidence and user question
    const userPrompt = buildRAGUserPrompt({
      query: command.query,
      formattedEvidence: aliasedFormattedEvidence,
      conversationHistorySummary,
    });

    // 3b. Validate structured prompt boundaries before model invocation
    const validation = validatePromptStructure({ systemPrompt, userPrompt });
    if (!validation.isValid) {
      this.logger.error(
        `Prompt structural integrity validation failed: ${validation.errors.join('; ')}`,
      );
      throw new Error(`Prompt structural validation failed: ${validation.errors.join('; ')}`);
    }

    // 4. Resolve generation options & retry policy
    const temperature = command.temperature ?? this.config.chatTemperature ?? 0.2;
    const maxTokens = command.maxTokens ?? this.config.chatMaxTokens ?? 512;
    const maxRetries = this.config.generationMaxRetries ?? 1;
    let attempt = 0;
    let lastError: unknown = null;
    let lastRawText = '';

    while (true) {
      if (command.signal?.aborted) {
        throw new GenerationCancelledException();
      }

      try {
        // 5. Invoke LLM provider with JSON structure enforcement
        activeSpan?.setAttribute('ai.retry.attempt', attempt + 1);
        const result = await this.llmProvider.generateText(userPrompt, {
          systemPrompt,
          temperature,
          maxTokens,
          format: 'json',
          signal: command.signal,
        });

        if (!result || typeof result.text !== 'string') {
          if (lastError) {
            throw lastError;
          }
          return StructuredGenerationResult.malformed(lastRawText, modelIdentifier, promptVersion);
        }

        lastRawText = result.text;

        // 6. Deterministic Runtime Validation via StructuredOutputValidator
        const validation = StructuredOutputValidator.validate(result.text);
        if (!validation.success) {
          if (attempt < maxRetries && !command.signal?.aborted) {
            attempt++;
            this.logger.warn(
              `Model produced unparseable or non-compliant output on attempt ${attempt} (${validation.error}): ${validation.issues.join('; ')}. Retrying...`,
            );
            await this.delay(this.config.generationRetryBaseDelayMs * attempt);
            continue;
          }
          this.logger.warn(
            `Model output failed runtime schema validation after ${attempt + 1} attempt(s) (${validation.error}): ${validation.issues.join('; ')}`,
          );
          this.structuredLogger.warn({
            event: 'ai.generation.abstained',
            component: GroundedGenerationService.name,
            operation: 'rag.grounded_generation',
            provider,
            model: modelIdentifier,
            status: 'ABSTAINED',
            durationMs: performance.now() - startPerf,
            outputTokenCount:
              typeof result.completionTokens === 'number' && result.completionTokens > 0
                ? result.completionTokens
                : undefined,
          });
          return StructuredGenerationResult.malformed(
            result.text,
            modelIdentifier,
            promptVersion,
            undefined,
            result.finishReason,
          );
        }

        // 7. Validate and sanitize model output fields
        const {
          answer,
          grounded: rawGrounded,
          abstentionReason,
          confidence,
          citedChunkIds: candidateCitedIds,
        } = validation.data;

        // 8. Citation verification: strictly resolve request-scoped aliases (S1..Sn) to authorized chunk IDs
        const { resolvedChunkIds: verifiedChunkIds, rejectedReferences: unverifiedChunkIds } =
          aliasRegistry.resolveCitations(candidateCitedIds);

        if (unverifiedChunkIds.length > 0) {
          this.logger.warn(
            `Model emitted ${unverifiedChunkIds.length} unverified citation reference(s): [${unverifiedChunkIds.join(', ')}]. Stripped from citations.`,
          );
        }

        // 9. Enforce groundedness invariant:
        // If no authorized evidence chunks were included or verified, answer cannot be grounded
        let finalGrounded = Boolean(rawGrounded);
        let finalAbstentionReason = abstentionReason ?? null;

        if (finalGrounded && aliasRegistry.size === 0) {
          finalGrounded = false;
          finalAbstentionReason = finalAbstentionReason ?? 'INSUFFICIENT_EVIDENCE';
        }

        if (finalGrounded && verifiedChunkIds.length === 0 && candidateCitedIds.length > 0) {
          // Model claimed groundedness but only cited fabricated chunks
          finalGrounded = false;
          finalAbstentionReason = 'UNVERIFIED_EVIDENCE';
        }

        this.structuredLogger.info({
          event: finalGrounded ? 'ai.generation.completed' : 'ai.generation.abstained',
          component: GroundedGenerationService.name,
          operation: 'rag.grounded_generation',
          provider,
          model: modelIdentifier,
          status: finalGrounded ? 'SUCCESS' : 'ABSTAINED',
          durationMs: performance.now() - startPerf,
          outputTokenCount:
            typeof result.completionTokens === 'number' && result.completionTokens > 0
              ? result.completionTokens
              : undefined,
        });

        return StructuredGenerationResult.create({
          rawText: result.text,
          answer,
          grounded: finalGrounded,
          citedChunkIds: verifiedChunkIds,
          unverifiedChunkIds,
          abstentionReason: finalAbstentionReason,
          confidence: confidence ?? 'medium',
          modelIdentifier,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          promptVersion,
          finishReason: result.finishReason,
        });
      } catch (error: unknown) {
        lastError = error;
        if (command.signal?.aborted || error instanceof GenerationCancelledException) {
          this.structuredLogger.warn({
            event: 'ai.generation.cancelled',
            component: GroundedGenerationService.name,
            operation: 'rag.grounded_generation',
            provider,
            model: modelIdentifier,
            status: 'CANCELLED',
            durationMs: performance.now() - startPerf,
            errorCategory: 'CANCELLED',
            errorCode: 'GENERATION_CANCELLED',
          });
          throw new GenerationCancelledException();
        }

        if (
          error instanceof ModelNotFoundException ||
          error instanceof AiConfigurationInvalidException ||
          error instanceof InputTooLargeException
        ) {
          const classified = classifyAiException(error);
          this.structuredLogger.error({
            event: 'ai.generation.failed',
            component: GroundedGenerationService.name,
            operation: 'rag.grounded_generation',
            provider,
            model: modelIdentifier,
            status: 'FAILED',
            durationMs: performance.now() - startPerf,
            errorCategory: classified.errorCategory,
            errorCode: classified.errorCode,
          });
          throw error;
        }

        if (attempt < maxRetries) {
          attempt++;
          const delayMs = Math.min(
            this.config.generationRetryMaxDelayMs,
            this.config.generationRetryBaseDelayMs * Math.pow(2, attempt - 1),
          );
          this.logger.warn(
            `Transient generation error on attempt ${attempt}/${maxRetries + 1} (${error instanceof Error ? error.message : String(error)}). Retrying in ${delayMs}ms...`,
          );
          await this.delay(delayMs);
          continue;
        }

        this.logger.error(
          `Grounded generation error after ${attempt + 1} attempt(s): ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
        const classified = classifyAiException(error);
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: GroundedGenerationService.name,
          operation: 'rag.grounded_generation',
          provider,
          model: modelIdentifier,
          status: classified.errorCategory === 'PROVIDER_TIMEOUT' ? 'TIMEOUT' : 'FAILED',
          durationMs: performance.now() - startPerf,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
        });
        throw error;
      }
    }
  }

  private async delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private formatConversationHistory(history: readonly ChatMessage[]): string {
    if (!history || history.length === 0) return '';
    const validRoles = new Set(['user', 'assistant']);
    return history
      .filter((msg) => msg && validRoles.has(msg.role) && typeof msg.content === 'string')
      .map((msg) => {
        const sanitized = this.escapeUntrustedContent(msg.content.trim());
        return `  <turn role="${msg.role}">\n${msg.role.toUpperCase()}: ${sanitized}\n  </turn>`;
      })
      .join('\n');
  }

  private escapeUntrustedContent(text: string): string {
    if (!text) return '';
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
