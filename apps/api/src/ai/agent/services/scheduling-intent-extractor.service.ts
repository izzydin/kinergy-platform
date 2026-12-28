import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ZodError } from 'zod';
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
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import {
  SchedulingExtractionResult,
  validateSchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import {
  ProhibitedExtractionFieldException,
  SchedulingExtractionException,
  SemanticExtractionValidationException,
} from '../errors/scheduling-extraction.exceptions';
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
const MAX_DIAGNOSTIC_ISSUES = 5;
const RETRYABLE_SEMANTIC_ERROR_CODES: ReadonlySet<string> = new Set([
  'ABSENT_WITH_NON_NULL_RAW_VALUE',
]);

interface SanitizedValidationIssue {
  readonly path: string;
  readonly code: string;
}

class ZodSchemaValidationInternalError extends Error {
  constructor(public readonly issues: readonly SanitizedValidationIssue[]) {
    super('Extraction output failed Zod schema validation.');
    this.name = 'ZodSchemaValidationInternalError';
  }
}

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
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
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
      const executeExtraction = () =>
        this.runWithTracing(request, modelIdentifier, async () => {
          const baseMessages = buildSchedulingExtractionMessages(request);
          let messages: readonly ChatToolMessage[] = baseMessages;
          let lastError: SchedulingExtractionException | null = null;
          const deadlineMonotonicMs =
            request.timeoutMs !== undefined
              ? performance.now() + Math.max(1, request.timeoutMs)
              : undefined;

          for (let attempt = 1; attempt <= MAX_EXTRACTION_ATTEMPTS; attempt += 1) {
            if (request.signal?.aborted) {
              const reason = request.signal.reason;
              if (reason instanceof Error && /deadline|exceeded timeout/i.test(reason.message)) {
                throw new SchedulingExtractionException(
                  'EXTRACTION_TIMEOUT',
                  'Scheduling extraction timed out waiting for the LLM provider.',
                );
              }
              throw new SchedulingExtractionException(
                'EXTRACTION_CANCELLED',
                'Scheduling extraction was cancelled before completion.',
              );
            }
            const remainingMs =
              deadlineMonotonicMs !== undefined
                ? Math.ceil(deadlineMonotonicMs - performance.now())
                : undefined;
            if (remainingMs !== undefined && remainingMs <= 0) {
              throw new SchedulingExtractionException(
                'EXTRACTION_TIMEOUT',
                'Scheduling extraction timed out waiting for the LLM provider.',
              );
            }

            const attemptStartedAt = performance.now();
            let rawResult: ChatToolGenerationResult | undefined;

            try {
              rawResult = await this.invokeProvider(messages, request.signal, remainingMs);
              this.assertAcceptableCompletionState(rawResult);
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
              const isZodValidationFailure = error instanceof ZodSchemaValidationInternalError;
              const validationIssues = isZodValidationFailure ? error.issues : [];
              const classified = this.classifyError(error);
              lastError = classified;

              const attemptDurationMs = Math.max(
                0,
                Math.round(performance.now() - attemptStartedAt),
              );
              const postAttemptRemainingMs =
                deadlineMonotonicMs !== undefined
                  ? Math.max(0, Math.ceil(deadlineMonotonicMs - performance.now()))
                  : undefined;

              const semanticError =
                classified instanceof SemanticExtractionValidationException
                  ? classified
                  : undefined;
              const isEligibleSemanticRetry =
                semanticError !== undefined &&
                RETRYABLE_SEMANTIC_ERROR_CODES.has(semanticError.semanticCode);
              const retryReason = isEligibleSemanticRetry
                ? 'semantic_contradiction'
                : isZodValidationFailure
                  ? 'schema_validation'
                  : classified.code === 'EXTRACTION_MALFORMED_OUTPUT'
                    ? 'malformed_output'
                    : undefined;

              const isRetryable =
                attempt < MAX_EXTRACTION_ATTEMPTS &&
                !(classified instanceof ProhibitedExtractionFieldException) &&
                (classified.code === 'EXTRACTION_MALFORMED_OUTPUT' ||
                  isZodValidationFailure ||
                  isEligibleSemanticRetry);

              this.logAttemptFailure({
                errorCode: classified.code,
                prohibitedField:
                  classified instanceof ProhibitedExtractionFieldException
                    ? classified.field
                    : undefined,
                prohibitedPath:
                  classified instanceof ProhibitedExtractionFieldException
                    ? classified.path
                    : undefined,
                semanticPath: semanticError?.path,
                semanticCode: semanticError?.semanticCode,
                retryReason: isRetryable ? retryReason : undefined,
                attempt,
                attemptDurationMs,
                totalDurationMs: Date.now() - startedAt,
                remainingBudgetMs: postAttemptRemainingMs,
                modelIdentifier: rawResult?.metadata.modelIdentifier || modelIdentifier,
                finishReason: rawResult?.metadata.finishReason,
                doneReason: rawResult?.metadata.doneReason,
                promptTokens: rawResult?.metadata.promptTokens,
                completionTokens: rawResult?.metadata.completionTokens,
                validationIssues,
                retrying: isRetryable,
                correlationId: request.correlationId,
                executionId: request.executionId,
              });

              if (!isRetryable) {
                throw classified;
              }

              messages = [
                ...baseMessages,
                {
                  role: 'user',
                  content:
                    isEligibleSemanticRetry && semanticError
                      ? this.buildSemanticCorrectiveRetryMessage(semanticError)
                      : this.buildCorrectiveRetryMessage(validationIssues),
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

      if (!this.runTracer || !this.runTracer.isEnabled()) {
        return await executeExtraction();
      }

      return await this.runTracer.runInSpan(
        {
          name: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
          runType: 'llm',
          metadata: {
            service: 'kinergy-api',
            environment: process.env.NODE_ENV ?? 'development',
            subsystem: 'scheduling',
            operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
            provider: 'ollama',
            model: modelIdentifier,
            prompt_version: SCHEDULING_EXTRACTION_PROMPT_VERSION,
            extraction_strategy: 'llm_structured_tool',
            ...(request.correlationId ? { correlation_id: request.correlationId } : {}),
            ...(request.executionId ? { execution_id: request.executionId } : {}),
          },
          tags: [
            'subsystem:scheduling',
            `op:${SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT}`,
            `model:${modelIdentifier}`,
          ],
        },
        async (run) => {
          const spanStart = performance.now();
          try {
            const outcome = await executeExtraction();
            const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
            const presentCategories = Object.entries(outcome.extraction.entities)
              .filter(
                ([, field]) =>
                  field &&
                  typeof field === 'object' &&
                  'status' in field &&
                  field.status !== 'ABSENT',
              )
              .map(([category]) => category);

            run.setOutputs({
              operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
              status: 'SUCCESS',
              outcome: 'SUCCESS',
              extraction_strategy: 'llm_structured_tool',
              intent: outcome.extraction.intentClassification.intent,
              extracted_entity_categories: presentCategories,
              extracted_entity_categories_count: presentCategories.length,
              retry_count: Math.max(0, outcome.attempts - 1),
              duration_ms: durationMs,
            });
            return outcome;
          } catch (err: unknown) {
            const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
            const classified = classifyAiException(err);
            run.setOutputs({
              operation: SCHEDULING_TRACE_OPERATIONS.LLM_EXTRACT,
              status: 'FAILED',
              outcome: 'FAILED',
              extraction_strategy: 'llm_structured_tool',
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
              duration_ms: durationMs,
            });
            throw err;
          }
        },
      );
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
    timeoutMs?: number,
  ): Promise<ChatToolGenerationResult> {
    return this.llmProvider!.generateChatWithTools(
      messages,
      [SCHEDULING_EXTRACTION_TOOL_DEFINITION],
      {
        temperature: 0,
        maxTokens: 2048,
        preferJsonSchemaFormat: true,
        timeoutMs,
        signal,
      },
    );
  }

  private assertAcceptableCompletionState(result: ChatToolGenerationResult): void {
    const finishReason = result.metadata?.finishReason;
    if (finishReason === undefined || finishReason === 'stop' || finishReason === 'tool_calls') {
      return;
    }
    if (finishReason === 'cancelled') {
      throw new SchedulingExtractionException(
        'EXTRACTION_CANCELLED',
        'Scheduling extraction was cancelled before completion.',
      );
    }
    if (finishReason === 'length') {
      throw new SchedulingExtractionException(
        'EXTRACTION_MALFORMED_OUTPUT',
        'LLM response was truncated before completion.',
      );
    }
    throw new SchedulingExtractionException(
      'EXTRACTION_PROVIDER_FAILED',
      'LLM provider returned an unknown completion state.',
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
      if (error instanceof ProhibitedExtractionFieldException) {
        throw error;
      }
      if (error instanceof SchedulingExtractionException) {
        throw error;
      }
      if (error instanceof ZodError) {
        throw new ZodSchemaValidationInternalError(this.sanitizeZodIssues(error));
      }
      throw new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        'Extraction output failed schema validation.',
      );
    }
  }

  private sanitizeZodIssues(error: ZodError): readonly SanitizedValidationIssue[] {
    return error.issues.slice(0, MAX_DIAGNOSTIC_ISSUES).map((issue) => {
      const path =
        issue.path
          .map((segment) =>
            typeof segment === 'number'
              ? `[${segment}]`
              : String(segment).replace(/[^a-zA-Z0-9_]/g, ''),
          )
          .filter((segment) => segment.length > 0)
          .join('.') || 'root';
      return {
        path,
        code: issue.code,
      };
    });
  }

  private buildCorrectiveRetryMessage(issues: readonly SanitizedValidationIssue[]): string {
    const parts = [
      'Your previous output was invalid. Return ONLY one valid JSON object matching schemaVersion 1.',
      'Use null for absent or unresolved nullable fields, YYYY-MM-DD for dates, and HH:mm for 24h times.',
      'Do not use Markdown, code fences, explanations, or surrounding prose.',
      'Never include prohibited identity or canonical identifier fields.',
    ];
    if (issues.length > 0) {
      const summary = issues
        .slice(0, MAX_DIAGNOSTIC_ISSUES)
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(', ');
      parts.push(`Validation issues: ${summary}.`);
    }
    return parts.join(' ');
  }

  private buildSemanticCorrectiveRetryMessage(
    error: SemanticExtractionValidationException,
  ): string {
    const safePath = error.path.replace(/[^a-zA-Z0-9_.[\]]/g, '') || 'entities';
    return [
      'Your previous output had an entity-status contradiction. Return ONLY one valid JSON object matching schemaVersion 1.',
      `${safePath}:${error.semanticCode} — use status "PRESENT" when the entity is mentioned (preserving rawMention/rawDescription and leaving unresolved normalized* as null), or use status "ABSENT" ONLY when not mentioned (with all entity fields set to null).`,
      'Do not invent normalized values, do not use Markdown or prose, and never include prohibited identity or canonical identifier fields.',
    ].join(' ');
  }

  private logAttemptFailure(payload: {
    readonly errorCode: string;
    readonly prohibitedField?: string;
    readonly prohibitedPath?: string;
    readonly semanticPath?: string;
    readonly semanticCode?: string;
    readonly retryReason?: 'malformed_output' | 'schema_validation' | 'semantic_contradiction';
    readonly attempt: number;
    readonly attemptDurationMs: number;
    readonly totalDurationMs: number;
    readonly remainingBudgetMs?: number;
    readonly modelIdentifier: string;
    readonly finishReason?: string;
    readonly doneReason?: string;
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly validationIssues: readonly SanitizedValidationIssue[];
    readonly retrying: boolean;
    readonly correlationId?: string;
    readonly executionId?: string;
  }): void {
    this.logger.warn(
      JSON.stringify({
        event: payload.retrying
          ? 'scheduling.extraction.attempt_failed_retrying'
          : 'scheduling.extraction.attempt_failed',
        provider: 'ollama',
        model: payload.modelIdentifier,
        errorCode: payload.errorCode,
        ...(payload.retryReason ? { retryReason: payload.retryReason } : {}),
        ...(payload.prohibitedField ? { prohibitedField: payload.prohibitedField } : {}),
        ...(payload.prohibitedPath ? { prohibitedPath: payload.prohibitedPath } : {}),
        ...(payload.semanticPath ? { semanticPath: payload.semanticPath } : {}),
        ...(payload.semanticCode ? { semanticCode: payload.semanticCode } : {}),
        attempt: payload.attempt,
        maxAttempts: MAX_EXTRACTION_ATTEMPTS,
        attemptDurationMs: payload.attemptDurationMs,
        totalDurationMs: payload.totalDurationMs,
        ...(payload.remainingBudgetMs !== undefined
          ? { remainingBudgetMs: payload.remainingBudgetMs }
          : {}),
        ...(payload.finishReason ? { finishReason: payload.finishReason } : {}),
        ...(payload.doneReason ? { doneReason: payload.doneReason } : {}),
        ...(payload.promptTokens !== undefined ? { promptTokens: payload.promptTokens } : {}),
        ...(payload.completionTokens !== undefined
          ? { completionTokens: payload.completionTokens }
          : {}),
        ...(payload.validationIssues.length > 0
          ? { validationIssues: payload.validationIssues }
          : {}),
        correlationId: payload.correlationId ?? 'none',
        executionId: payload.executionId ?? 'none',
      }),
    );
  }

  private classifyError(error: unknown): SchedulingExtractionException {
    if (error instanceof ProhibitedExtractionFieldException) {
      return error;
    }
    if (error instanceof SchedulingExtractionException) {
      return error;
    }
    if (error instanceof ZodSchemaValidationInternalError) {
      return new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        'Extraction output failed schema validation.',
      );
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
