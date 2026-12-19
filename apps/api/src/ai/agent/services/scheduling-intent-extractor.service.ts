import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  CHAT_TOOL_LLM_PROVIDER_PORT,
  ChatToolGenerationResult,
  ChatToolMessage,
  GenerationCancelledException,
  IChatToolLLMProviderPort,
  LLMProviderUnavailableException,
  MalformedToolCallException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '@kinergy-platform/core';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import {
  SchedulingExtractionResult,
  validateSchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import {
  ISchedulingIntentExtractorPort,
  SchedulingExtractionOutcome,
  SchedulingExtractionRequest,
} from '../ports/scheduling-extraction.port';
import {
  SCHEDULING_EXTRACTION_PROMPT_VERSION,
  SCHEDULING_EXTRACTION_TOOL_DEFINITION,
  SCHEDULING_EXTRACTION_TOOL_NAME,
  buildSchedulingExtractionMessages,
} from '../prompts/scheduling-extraction.prompt';

const MAX_EXTRACTION_ATTEMPTS = 2;

/**
 * Application-level structured scheduling intent & entity extractor.
 * Uses IChatToolLLMProviderPort (tool call primary, strict JSON fallback) with
 * runtime Zod + trust-boundary validation and bounded retry on malformed/invalid outputs.
 */
@Injectable()
export class SchedulingIntentExtractorService implements ISchedulingIntentExtractorPort {
  private readonly logger = new Logger(SchedulingIntentExtractorService.name);

  constructor(
    @Optional()
    @Inject(CHAT_TOOL_LLM_PROVIDER_PORT)
    private readonly llmProvider?: IChatToolLLMProviderPort,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public async extract(request: SchedulingExtractionRequest): Promise<SchedulingExtractionOutcome> {
    if (!request.currentMessage || request.currentMessage.trim().length === 0) {
      throw new SchedulingExtractionException(
        'EXTRACTION_INVALID_INPUT',
        'Cannot extract scheduling intent from an empty message.',
      );
    }

    if (!this.llmProvider) {
      throw new SchedulingExtractionException(
        'EXTRACTION_PROVIDER_UNAVAILABLE',
        'No chat/tool LLM provider is configured for scheduling extraction.',
      );
    }

    if (request.signal?.aborted) {
      throw new SchedulingExtractionException(
        'EXTRACTION_CANCELLED',
        'Scheduling extraction was cancelled before execution.',
      );
    }

    const modelIdentifier = this.llmProvider.getModelIdentifier();
    const startedAt = Date.now();
    this.metricsService?.recordRequestStarted({
      operation: 'scheduling.extraction',
      provider: 'ollama',
      model: modelIdentifier,
    });

    try {
      return await this.runWithTracing(request, modelIdentifier, async () => {
        const baseMessages = buildSchedulingExtractionMessages(request);
        let messages: readonly ChatToolMessage[] = baseMessages;
        let lastError: SchedulingExtractionException | null = null;

        for (let attempt = 1; attempt <= MAX_EXTRACTION_ATTEMPTS; attempt += 1) {
          try {
            const rawResult = await this.invokeProvider(messages, request.signal);
            const candidate = this.parseStructuredCandidate(rawResult);
            const extraction = this.validateCandidate(candidate);
            const durationMs = Date.now() - startedAt;

            this.metricsService?.recordRequestCompleted({
              operation: 'scheduling.extraction',
              provider: 'ollama',
              model: rawResult.metadata.modelIdentifier || modelIdentifier,
              status: 'SUCCESS',
              durationMs,
            });

            this.logger.log(
              `Extraction succeeded: intent=${extraction.intentClassification.intent} status=${extraction.metadata.status} attempts=${attempt} model=${rawResult.metadata.modelIdentifier || modelIdentifier} correlationId=${request.correlationId ?? 'none'} executionId=${request.executionId ?? 'none'}`,
            );

            return {
              extraction,
              modelIdentifier: rawResult.metadata.modelIdentifier || modelIdentifier,
              promptVersion: SCHEDULING_EXTRACTION_PROMPT_VERSION,
              attempts: attempt,
              durationMs,
            };
          } catch (error: unknown) {
            const classified = this.classifyError(error);
            lastError = classified;

            const isRetryableFormatError =
              classified.code === 'EXTRACTION_MALFORMED_OUTPUT' ||
              classified.code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED';

            if (!isRetryableFormatError || attempt >= MAX_EXTRACTION_ATTEMPTS) {
              throw classified;
            }

            this.logger.warn(
              `Extraction attempt ${attempt} failed validation (${classified.code}); retrying once. correlationId=${request.correlationId ?? 'none'}`,
            );

            messages = [
              ...baseMessages,
              {
                role: 'user',
                content:
                  'Your previous output was invalid or incomplete. Call `record_scheduling_extraction` with valid JSON matching schemaVersion 1, using null for absent fields and no prohibited IDs.',
              },
            ];
          }
        }

        throw (
          lastError ??
          new SchedulingExtractionException(
            'EXTRACTION_PROVIDER_FAILED',
            'Scheduling extraction failed unexpectedly.',
          )
        );
      });
    } catch (error: unknown) {
      const classified = this.classifyError(error);
      const durationMs = Date.now() - startedAt;

      if (classified.code === 'EXTRACTION_TIMEOUT') {
        this.metricsService?.recordProviderTimeout({
          provider: 'ollama',
          role: 'chat',
          operation: 'scheduling.extraction',
        });
      }

      this.metricsService?.recordRequestFailed({
        operation: 'scheduling.extraction',
        provider: 'ollama',
        model: modelIdentifier,
        errorCategory: classified.code,
        durationMs,
      });

      this.logger.warn(
        `Extraction failed (${classified.code}): model=${modelIdentifier} correlationId=${request.correlationId ?? 'none'} executionId=${request.executionId ?? 'none'}`,
      );

      throw classified;
    }
  }

  private async invokeProvider(
    messages: readonly ChatToolMessage[],
    signal?: AbortSignal,
  ): Promise<ChatToolGenerationResult> {
    return this.llmProvider!.generateChatWithTools(
      messages,
      [SCHEDULING_EXTRACTION_TOOL_DEFINITION],
      {
        temperature: 0,
        signal,
      },
    );
  }

  private parseStructuredCandidate(result: ChatToolGenerationResult): unknown {
    const matchingToolCall = result.toolCalls.find(
      (call) => call.name === SCHEDULING_EXTRACTION_TOOL_NAME,
    );
    if (matchingToolCall) {
      return matchingToolCall.arguments;
    }

    const trimmed = result.content.trim();
    if (!trimmed) {
      throw new SchedulingExtractionException(
        'EXTRACTION_MALFORMED_OUTPUT',
        'LLM returned neither a structured tool call nor JSON content.',
      );
    }

    const unfenced = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    try {
      return JSON.parse(unfenced) as unknown;
    } catch {
      throw new SchedulingExtractionException(
        'EXTRACTION_MALFORMED_OUTPUT',
        'LLM response content is not valid JSON.',
      );
    }
  }

  private validateCandidate(candidate: unknown): SchedulingExtractionResult {
    try {
      return validateSchedulingExtractionResult(candidate);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Schema validation error.';
      throw new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        `Extraction output failed schema validation: ${reason}`,
      );
    }
  }

  private classifyError(error: unknown): SchedulingExtractionException {
    if (error instanceof SchedulingExtractionException) {
      return error;
    }
    if (error instanceof GenerationCancelledException) {
      return new SchedulingExtractionException(
        'EXTRACTION_CANCELLED',
        'Scheduling extraction was cancelled.',
      );
    }
    if (error instanceof ProviderTimeoutException) {
      return new SchedulingExtractionException(
        'EXTRACTION_TIMEOUT',
        'Scheduling extraction timed out waiting for the LLM provider.',
      );
    }
    if (
      error instanceof LLMProviderUnavailableException ||
      error instanceof ModelNotFoundException
    ) {
      return new SchedulingExtractionException(
        'EXTRACTION_PROVIDER_UNAVAILABLE',
        'LLM provider is currently unavailable for scheduling extraction.',
      );
    }
    if (error instanceof MalformedToolCallException) {
      return new SchedulingExtractionException(
        'EXTRACTION_MALFORMED_OUTPUT',
        'LLM provider returned a malformed tool call response.',
      );
    }
    return new SchedulingExtractionException(
      'EXTRACTION_PROVIDER_FAILED',
      'Scheduling extraction failed due to an unexpected provider error.',
    );
  }

  private async runWithTracing<T>(
    request: SchedulingExtractionRequest,
    modelIdentifier: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!this.tracingService) {
      return fn();
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.extraction',
        kind: 'CLIENT',
        attributes: {
          'ai.operation': 'scheduling.extraction',
          'ai.provider': 'ollama',
          'ai.model': modelIdentifier,
          'ai.prompt_version': SCHEDULING_EXTRACTION_PROMPT_VERSION,
          ...(request.correlationId ? { 'ai.correlation_id': request.correlationId } : {}),
          ...(request.executionId ? { 'ai.execution_id': request.executionId } : {}),
        },
      },
      async (span) => {
        try {
          const outcome = await fn();
          span.setOutcome('SUCCESS');
          return outcome;
        } catch (error) {
          span.recordSafeException(error);
          throw error;
        }
      },
    );
  }
}
