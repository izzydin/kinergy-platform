import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  ILLMProviderPort,
  LLMGenerationOptions,
  LLMGenerationResult,
  LLMProviderUnavailableException,
  GenerationFailedException,
  GenerationCancelledException,
  ModelNotFoundException,
  ProviderTimeoutException,
  AiConfigurationInvalidException,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import {
  INFERENCE_HEALTH_TRACKER,
  InferenceErrorCategory,
} from '../../observability/inference-health.types';
import {
  InferenceHealthTrackerService,
  classifyOllamaInferenceError,
} from '../../observability/inference-health-tracker.service';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../../observability/structured-ai-logger.service';

interface CircuitBreakerState {
  isOpen: boolean;
  failures: number;
  lastFailureTime: number;
}

interface OllamaGenerateResponse {
  response?: string;
  thinking?: string;
  done: boolean;
  done_reason?: string;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaTagModel {
  name: string;
  model: string;
  modified_at: string;
  size: number;
  digest: string;
}

interface OllamaTagsResponse {
  models: OllamaTagModel[];
}

@Injectable()
export class OllamaLLMAdapter implements ILLMProviderPort {
  private readonly logger = new Logger(OllamaLLMAdapter.name);
  private readonly config: AiConfiguration;
  private readonly circuitBreaker: CircuitBreakerState = {
    isOpen: false,
    failures: 0,
    lastFailureTime: 0,
  };
  private readonly failureThreshold: number;
  private readonly cooldownPeriodMs: number;
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;
  private readonly inferenceTracker?: InferenceHealthTrackerService;
  private activeGenerations = 0;

  constructor(
    config?: Partial<AiConfiguration>,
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
    @Inject(INFERENCE_HEALTH_TRACKER)
    inferenceTracker?: InferenceHealthTrackerService,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
    this.inferenceTracker = inferenceTracker;
    this.failureThreshold = this.config.failureThreshold ?? 3;
    this.cooldownPeriodMs = this.config.retrievalRerankerRecoveryIntervalMs ?? 15000;
    this.validateConfiguration();
  }

  private validateConfiguration(): void {
    let parsedUrl: URL | null;
    try {
      parsedUrl = new URL(this.config.ollamaBaseUrl);
    } catch {
      parsedUrl = null;
    }
    if (
      !parsedUrl ||
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      Boolean(parsedUrl.username || parsedUrl.password)
    ) {
      this.structuredLogger.error({
        event: 'ai.provider.request_failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.validate_config',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        errorCategory: 'VALIDATION',
        errorCode: 'AI_CONFIGURATION_INVALID',
      });
      throw new AiConfigurationInvalidException(
        'Invalid Ollama base URL configuration (must be HTTP/HTTPS without embedded credentials).',
      );
    }
    if (!this.config.llmModel || !this.config.llmModel.trim()) {
      this.structuredLogger.error({
        event: 'ai.provider.request_failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.validate_config',
        provider: 'ollama',
        status: 'FAILED',
        errorCategory: 'VALIDATION',
        errorCode: 'AI_CONFIGURATION_INVALID',
      });
      throw new AiConfigurationInvalidException('LLM model identifier must not be empty.');
    }
  }

  public getModelIdentifier(): string {
    return this.config.llmModel;
  }

  public async checkHealth(): Promise<{ isHealthy: boolean; model: string; latencyMs: number }> {
    const startTime = Date.now();
    try {
      const response = await fetch(`${this.config.ollamaBaseUrl}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });

      if (!response.ok) {
        return { isHealthy: false, model: this.config.llmModel, latencyMs: Date.now() - startTime };
      }

      const data = (await response.json()) as OllamaTagsResponse;
      const modelExists = data.models?.some(
        (m) =>
          m.name === this.config.llmModel ||
          m.name.startsWith(`${this.config.llmModel}:`) ||
          m.model === this.config.llmModel,
      );

      return {
        isHealthy: Boolean(modelExists),
        model: this.config.llmModel,
        latencyMs: Date.now() - startTime,
      };
    } catch {
      return {
        isHealthy: false,
        model: this.config.llmModel,
        latencyMs: Date.now() - startTime,
      };
    }
  }

  public async generateText(
    prompt: string,
    options?: LLMGenerationOptions,
  ): Promise<LLMGenerationResult> {
    return this.tracingService.startSpan(
      {
        name: 'ai.generation',
        kind: 'CLIENT',
        attributes: {
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          'ai.provider': 'ollama',
          'ai.model': this.config.llmModel,
          'ai.generation.streaming': false,
        },
      },
      async (span) => {
        span.addEvent('ai.generation.started');
        const result = await this.executeGenerateText(prompt, options);
        span.addEvent('ai.generation.completed');
        span.setOutcome('SUCCESS');
        return result;
      },
    );
  }

  private async executeGenerateText(
    prompt: string,
    options?: LLMGenerationOptions,
  ): Promise<LLMGenerationResult> {
    const startPerf = performance.now();
    this.structuredLogger.info({
      event: 'ai.generation.started',
      component: OllamaLLMAdapter.name,
      operation: 'llm.generate',
      provider: 'ollama',
      model: this.config.llmModel,
    });

    try {
      this.assertCircuitClosed();
    } catch (err: unknown) {
      const durationMs = performance.now() - startPerf;
      this.structuredLogger.error({
        event: 'ai.provider.unavailable',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.recordGenerationOutcome({
        operation: 'llm.generate',
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      throw err;
    }

    if (this.activeGenerations >= this.config.chatMaxConcurrent) {
      const durationMs = performance.now() - startPerf;
      this.structuredLogger.warn({
        event: 'ai.provider.unavailable',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_CAPACITY_SATURATED',
      });
      this.structuredLogger.warn({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_CAPACITY_SATURATED',
      });
      this.recordGenerationOutcome({
        operation: 'llm.generate',
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_CAPACITY_SATURATED',
      });
      throw new LLMProviderUnavailableException(
        'AI generation capacity saturated. Maximum concurrent requests reached.',
      );
    }
    this.activeGenerations++;

    const timeoutMs = this.config.timeoutMs;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    if (options?.signal) {
      options.signal.addEventListener('abort', () => controller.abort());
    }

    try {
      const payload: Record<string, unknown> = {
        model: this.config.llmModel,
        prompt,
        system: options?.systemPrompt,
        stream: false,
        think: false,
        options: {
          temperature: options?.temperature ?? 0.2,
          num_predict: options?.maxTokens ?? 512,
          stop: options?.stopSequences,
          num_ctx: this.config.chatContextWindow ?? 4096,
        },
      };

      if (options?.format) {
        payload.format = options.format;
      }
      if (this.config.ollamaKeepAlive) {
        payload.keep_alive = this.config.ollamaKeepAlive;
      }

      const response = await fetch(`${this.config.ollamaBaseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.status === 404) {
        this.recordFailure();
        const durationMs = performance.now() - startPerf;
        this.structuredLogger.error({
          event: 'ai.provider.model_unavailable',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          errorCategory: 'MODEL_UNAVAILABLE',
          errorCode: 'MODEL_NOT_FOUND',
        });
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          errorCategory: 'MODEL_UNAVAILABLE',
          errorCode: 'MODEL_NOT_FOUND',
        });
        this.recordGenerationOutcome({
          operation: 'llm.generate',
          status: 'FAILED',
          durationMs,
          errorCategory: 'MODEL_UNAVAILABLE',
          errorCode: 'MODEL_NOT_FOUND',
        });
        throw new ModelNotFoundException(this.config.llmModel);
      }

      if (!response.ok) {
        this.recordFailure();
        const durationMs = performance.now() - startPerf;
        const bodyText =
          typeof response.text === 'function'
            ? await Promise.resolve(response.text()).catch(() => '')
            : '';
        const isAuthFailure = response.status === 401 || response.status === 403;
        const inferenceClass = classifyOllamaInferenceError({
          httpStatus: response.status,
          bodyText,
        });
        const errorCategory = isAuthFailure
          ? 'AUTHENTICATION'
          : inferenceClass === 'MODEL_LOAD_FAILURE'
            ? 'MODEL_UNAVAILABLE'
            : inferenceClass === 'RESOURCE_EXHAUSTION'
              ? 'RATE_LIMITED'
              : 'GENERATION_FAILED';
        const errorCode = isAuthFailure
          ? 'PROVIDER_AUTH_FAILED'
          : inferenceClass === 'MODEL_LOAD_FAILURE'
            ? 'MODEL_LOAD_FAILURE'
            : inferenceClass === 'RESOURCE_EXHAUSTION'
              ? 'RESOURCE_EXHAUSTION'
              : 'GENERATION_FAILED';
        this.structuredLogger.error({
          event: 'ai.provider.request_failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          errorCategory,
          errorCode,
        });
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          errorCategory,
          errorCode,
        });
        this.recordGenerationOutcome({
          operation: 'llm.generate',
          status: 'FAILED',
          durationMs,
          errorCategory,
          errorCode,
        });
        throw new GenerationFailedException(
          `Ollama generation request failed with status HTTP ${response.status}`,
        );
      }

      let data: OllamaGenerateResponse;
      try {
        data = (await response.json()) as OllamaGenerateResponse;
        if (!data || typeof data !== 'object') {
          throw new Error('Malformed provider JSON payload');
        }
      } catch {
        this.recordFailure();
        const durationMs = performance.now() - startPerf;
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'INVALID_PROVIDER_RESPONSE',
        });
        this.recordGenerationOutcome({
          operation: 'llm.generate',
          status: 'FAILED',
          durationMs,
          errorCategory: 'INVALID_RESPONSE',
          errorCode: 'INVALID_PROVIDER_RESPONSE',
        });
        throw new GenerationFailedException('Ollama generation returned an invalid response.');
      }

      this.recordSuccess();

      let finishReason: 'stop' | 'length' | 'cancelled' = 'stop';
      if (data.done_reason === 'length') {
        finishReason = 'length';
      }

      const text = typeof data.response === 'string' ? data.response : '';
      const promptTokenCount =
        typeof data.prompt_eval_count === 'number' &&
        Number.isFinite(data.prompt_eval_count) &&
        data.prompt_eval_count > 0
          ? data.prompt_eval_count
          : undefined;
      const outputTokenCount =
        typeof data.eval_count === 'number' &&
        Number.isFinite(data.eval_count) &&
        data.eval_count > 0
          ? data.eval_count
          : undefined;
      const durationMs = performance.now() - startPerf;

      this.recordGenerationOutcome({
        operation: 'llm.generate',
        status: 'SUCCESS',
        durationMs,
      });
      if (promptTokenCount !== undefined || outputTokenCount !== undefined) {
        this.metricsService.recordTokenUsage({
          provider: 'ollama',
          model: this.config.llmModel,
          operation: 'llm.generate',
          outcome: 'SUCCESS',
          promptTokens: promptTokenCount,
          completionTokens: outputTokenCount,
        });
      }

      this.structuredLogger.info({
        event: 'ai.generation.completed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'SUCCESS',
        durationMs,
        outputTokenCount,
      });

      return {
        text,
        promptTokens: data.prompt_eval_count ?? 0,
        completionTokens: data.eval_count ?? 0,
        modelIdentifier: this.config.llmModel,
        finishReason,
      };
    } catch (error: unknown) {
      clearTimeout(timeoutId);
      const durationMs = performance.now() - startPerf;

      if (options?.signal?.aborted) {
        this.structuredLogger.warn({
          event: 'ai.generation.cancelled',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'CANCELLED',
          durationMs,
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
        this.recordGenerationOutcome({
          operation: 'llm.generate',
          status: 'CANCELLED',
          durationMs,
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
        throw new GenerationCancelledException();
      }

      if (error instanceof GenerationFailedException || error instanceof ModelNotFoundException) {
        throw error;
      }

      this.recordFailure();

      if (error instanceof Error && error.name === 'AbortError') {
        this.structuredLogger.error({
          event: 'ai.provider.request_failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'TIMEOUT',
          durationMs,
          errorCategory: 'PROVIDER_TIMEOUT',
          errorCode: 'PROVIDER_TIMEOUT',
        });
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'TIMEOUT',
          durationMs,
          errorCategory: 'PROVIDER_TIMEOUT',
          errorCode: 'PROVIDER_TIMEOUT',
        });
        this.recordGenerationOutcome({
          operation: 'llm.generate',
          status: 'TIMEOUT',
          durationMs,
          errorCategory: 'PROVIDER_TIMEOUT',
          errorCode: 'PROVIDER_TIMEOUT',
        });
        throw new ProviderTimeoutException(`Ollama generation timed out after ${timeoutMs}ms.`);
      }

      const message = error instanceof Error ? error.message : 'Unknown inference error';
      this.logger.error(`Ollama inference failure: ${message}`);
      this.structuredLogger.error({
        event: 'ai.provider.unavailable',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.recordGenerationOutcome({
        operation: 'llm.generate',
        status: 'FAILED',
        durationMs,
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      throw new LLMProviderUnavailableException(`Ollama service unreachable: ${message}`);
    } finally {
      this.activeGenerations--;
    }
  }

  public async *generateStream(
    prompt: string,
    options?: LLMGenerationOptions,
  ): AsyncIterable<string> {
    const streamStart = performance.now();
    let ttftMs: number | undefined;
    let promptTokenCount: number | undefined;
    let outputTokenCount: number | undefined;
    let tokenUsageRecorded = false;
    let terminalRecorded = false;

    const activeTrace = this.tracingService.beginSpan({
      name: 'ai.generation.stream',
      kind: 'CLIENT',
      attributes: {
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        'ai.provider': 'ollama',
        'ai.model': this.config.llmModel,
        'ai.generation.streaming': true,
      },
    });
    activeTrace.span.addEvent('ai.generation.started');

    const recordStreamTerminal = (
      status: 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'TIMEOUT',
      outcome:
        | 'COMPLETED'
        | 'PROVIDER_FAILED'
        | 'CLIENT_CANCELLED'
        | 'APP_CANCELLED'
        | 'INTERRUPTED'
        | 'TIMEOUT',
      durationMs: number,
      errorCategory?: string,
      errorCode?: string,
    ): void => {
      if (terminalRecorded) return;
      terminalRecorded = true;
      this.recordGenerationOutcome({
        operation: 'llm.generate_stream',
        status,
        durationMs,
        errorCategory,
        errorCode,
      });
      this.metricsService.recordStreamingDuration({
        provider: 'ollama',
        model: this.config.llmModel,
        outcome,
        durationMs,
      });
      activeTrace.span.setAttribute('ai.generation.streaming_outcome', outcome);
      if (errorCategory) {
        activeTrace.span.setAttribute('error.category', errorCategory);
      }
      if (errorCode) {
        activeTrace.span.setAttribute('error.code', errorCode);
      }
      if (status === 'SUCCESS') {
        activeTrace.span.addEvent('ai.generation.completed');
        activeTrace.span.setOutcome('SUCCESS');
      } else if (status === 'CANCELLED') {
        activeTrace.span.setOutcome('CANCELLED');
      } else if (status === 'TIMEOUT') {
        activeTrace.span.setOutcome('TIMEOUT');
      } else {
        activeTrace.span.setOutcome('FAILED');
      }
      activeTrace.end();
    };

    const recordStreamTokensOnce = (outcome: string): void => {
      if (tokenUsageRecorded) return;
      tokenUsageRecorded = true;
      const validPrompt =
        typeof promptTokenCount === 'number' &&
        Number.isFinite(promptTokenCount) &&
        promptTokenCount > 0
          ? promptTokenCount
          : undefined;
      const validCompletion =
        typeof outputTokenCount === 'number' &&
        Number.isFinite(outputTokenCount) &&
        outputTokenCount > 0
          ? outputTokenCount
          : undefined;
      if (validPrompt !== undefined || validCompletion !== undefined) {
        this.metricsService.recordTokenUsage({
          provider: 'ollama',
          model: this.config.llmModel,
          operation: 'llm.generate_stream',
          outcome,
          promptTokens: validPrompt,
          completionTokens: validCompletion,
        });
      }
    };

    this.structuredLogger.info({
      event: 'ai.generation.started',
      component: OllamaLLMAdapter.name,
      operation: 'llm.generate_stream',
      provider: 'ollama',
      model: this.config.llmModel,
    });

    try {
      this.assertCircuitClosed();
    } catch (err: unknown) {
      const durationMs = performance.now() - streamStart;
      this.structuredLogger.error({
        event: 'ai.provider.unavailable',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      recordStreamTerminal(
        'FAILED',
        'PROVIDER_FAILED',
        durationMs,
        'PROVIDER_UNAVAILABLE',
        'LLM_PROVIDER_UNAVAILABLE',
      );
      throw err;
    }

    const controller = new AbortController();
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', () => controller.abort());
      }
    }

    let response: Response;
    try {
      response = await fetch(`${this.config.ollamaBaseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.llmModel,
          prompt,
          system: options?.systemPrompt,
          stream: true,
          think: false,
          ...(this.config.ollamaKeepAlive ? { keep_alive: this.config.ollamaKeepAlive } : {}),
          options: {
            temperature: options?.temperature ?? 0.2,
            num_predict: options?.maxTokens ?? 512,
            stop: options?.stopSequences,
            num_ctx: this.config.chatContextWindow ?? 4096,
          },
        }),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      this.recordFailure();
      const durationMs = performance.now() - streamStart;
      if (options?.signal?.aborted) {
        const cancelOutcome = this.resolveCancelOutcome(options.signal);
        this.structuredLogger.warn({
          event: 'ai.generation.cancelled',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'CANCELLED',
          durationMs,
          streamingOutcome: 'CANCELLED',
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
        recordStreamTerminal(
          'CANCELLED',
          cancelOutcome,
          durationMs,
          'CANCELLED',
          'GENERATION_CANCELLED',
        );
        throw new GenerationCancelledException();
      }
      if (err instanceof Error && err.name === 'AbortError') {
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'TIMEOUT',
          durationMs,
          streamingOutcome: 'FAILED',
          errorCategory: 'PROVIDER_TIMEOUT',
          errorCode: 'PROVIDER_TIMEOUT',
        });
        recordStreamTerminal(
          'TIMEOUT',
          'TIMEOUT',
          durationMs,
          'PROVIDER_TIMEOUT',
          'PROVIDER_TIMEOUT',
        );
        throw new ProviderTimeoutException('Ollama stream connection timed out.');
      }
      this.structuredLogger.error({
        event: 'ai.provider.unavailable',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'LLM_PROVIDER_UNAVAILABLE',
      });
      recordStreamTerminal(
        'FAILED',
        'PROVIDER_FAILED',
        durationMs,
        'PROVIDER_UNAVAILABLE',
        'LLM_PROVIDER_UNAVAILABLE',
      );
      const message = err instanceof Error ? err.message : 'Unknown connection error';
      throw new LLMProviderUnavailableException(`Ollama stream unreachable: ${message}`);
    }

    if (!response.ok || !response.body) {
      this.recordFailure();
      const durationMs = performance.now() - streamStart;
      if (response.status === 404) {
        this.structuredLogger.error({
          event: 'ai.provider.model_unavailable',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          streamingOutcome: 'FAILED',
          errorCategory: 'MODEL_UNAVAILABLE',
          errorCode: 'MODEL_NOT_FOUND',
        });
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'FAILED',
          durationMs,
          streamingOutcome: 'FAILED',
          errorCategory: 'MODEL_UNAVAILABLE',
          errorCode: 'MODEL_NOT_FOUND',
        });
        recordStreamTerminal(
          'FAILED',
          'PROVIDER_FAILED',
          durationMs,
          'MODEL_UNAVAILABLE',
          'MODEL_NOT_FOUND',
        );
        throw new ModelNotFoundException(this.config.llmModel);
      }
      this.structuredLogger.error({
        event: 'ai.provider.request_failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'GENERATION_FAILED',
        errorCode: 'GENERATION_FAILED',
      });
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'GENERATION_FAILED',
        errorCode: 'GENERATION_FAILED',
      });
      recordStreamTerminal(
        'FAILED',
        'PROVIDER_FAILED',
        durationMs,
        'GENERATION_FAILED',
        'GENERATION_FAILED',
      );
      throw new GenerationFailedException(
        `Ollama streaming failed with status HTTP ${response.status}`,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let streamCompleted = false;
    let streamFailed = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as OllamaGenerateResponse;
            if (
              typeof parsed.prompt_eval_count === 'number' &&
              Number.isFinite(parsed.prompt_eval_count)
            ) {
              promptTokenCount = parsed.prompt_eval_count;
            }
            if (typeof parsed.eval_count === 'number' && Number.isFinite(parsed.eval_count)) {
              outputTokenCount = parsed.eval_count;
            }
            if (typeof parsed.response === 'string' && parsed.response.length > 0) {
              if (ttftMs === undefined) {
                ttftMs = performance.now() - streamStart;
                activeTrace.span.addEvent('ai.generation.first_token', {
                  'ai.generation.ttft_ms': ttftMs,
                });
                this.metricsService.recordTimeToFirstToken({
                  provider: 'ollama',
                  model: this.config.llmModel,
                  ttftMs,
                });
              }
              yield parsed.response;
            }
          } catch {
            // Ignore partial non-json lines in stream chunk
          }
        }
      }
      streamCompleted = true;
      this.recordSuccess();
      const durationMs = performance.now() - streamStart;
      recordStreamTerminal('SUCCESS', 'COMPLETED', durationMs);
      recordStreamTokensOnce('COMPLETED');
      this.structuredLogger.info({
        event: 'ai.generation.completed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'SUCCESS',
        durationMs,
        ttftMs,
        outputTokenCount,
        streamingOutcome: 'COMPLETED',
      });
    } catch (err: unknown) {
      streamFailed = true;
      this.recordFailure();
      const durationMs = performance.now() - streamStart;
      if (options?.signal?.aborted) {
        const cancelOutcome = this.resolveCancelOutcome(options.signal);
        this.structuredLogger.warn({
          event: 'ai.generation.cancelled',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'CANCELLED',
          durationMs,
          ttftMs,
          streamingOutcome: 'CANCELLED',
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
        recordStreamTerminal(
          'CANCELLED',
          cancelOutcome,
          durationMs,
          'CANCELLED',
          'GENERATION_CANCELLED',
        );
        recordStreamTokensOnce(cancelOutcome);
        throw new GenerationCancelledException();
      }
      if (err instanceof Error && err.name === 'AbortError') {
        this.structuredLogger.error({
          event: 'ai.generation.failed',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'TIMEOUT',
          durationMs,
          ttftMs,
          streamingOutcome: 'FAILED',
          errorCategory: 'PROVIDER_TIMEOUT',
          errorCode: 'PROVIDER_TIMEOUT',
        });
        recordStreamTerminal(
          'TIMEOUT',
          'TIMEOUT',
          durationMs,
          'PROVIDER_TIMEOUT',
          'PROVIDER_TIMEOUT',
        );
        recordStreamTokensOnce('TIMEOUT');
        throw new ProviderTimeoutException('Ollama stream timed out.');
      }
      this.structuredLogger.error({
        event: 'ai.generation.failed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'FAILED',
        durationMs,
        ttftMs,
        streamingOutcome: 'FAILED',
        errorCategory: 'GENERATION_FAILED',
        errorCode: 'GENERATION_FAILED',
      });
      recordStreamTerminal(
        'FAILED',
        'PROVIDER_FAILED',
        durationMs,
        'GENERATION_FAILED',
        'GENERATION_FAILED',
      );
      recordStreamTokensOnce('PROVIDER_FAILED');
      throw new GenerationFailedException(
        `Error streaming tokens: ${err instanceof Error ? err.message : 'Unknown stream error'}`,
      );
    } finally {
      if (!streamCompleted && !streamFailed) {
        const durationMs = performance.now() - streamStart;
        this.structuredLogger.warn({
          event: 'ai.generation.cancelled',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'CANCELLED',
          durationMs,
          ttftMs,
          streamingOutcome: 'INTERRUPTED',
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
        recordStreamTerminal(
          'CANCELLED',
          'INTERRUPTED',
          durationMs,
          'CANCELLED',
          'GENERATION_CANCELLED',
        );
        recordStreamTokensOnce('INTERRUPTED');
      }
      reader.releaseLock();
    }
  }

  private assertCircuitClosed(): void {
    if (!this.circuitBreaker.isOpen) return;

    const timeSinceFailure = Date.now() - this.circuitBreaker.lastFailureTime;
    if (timeSinceFailure > this.cooldownPeriodMs) {
      // Half-open transition: allow test request
      this.circuitBreaker.isOpen = false;
      this.circuitBreaker.failures = 0;
      return;
    }

    throw new LLMProviderUnavailableException(
      'Circuit breaker is open: LLM service is currently marked offline.',
    );
  }

  private recordFailure(): void {
    this.circuitBreaker.failures += 1;
    this.circuitBreaker.lastFailureTime = Date.now();
    if (this.circuitBreaker.failures >= this.failureThreshold) {
      this.circuitBreaker.isOpen = true;
      this.logger.warn(
        `Circuit breaker tripped open after ${this.circuitBreaker.failures} consecutive failures. Cooldown: ${this.cooldownPeriodMs}ms`,
      );
    }
  }

  public getCircuitBreakerStatus(): {
    state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
    failures: number;
    lastFailureTime: number;
    isOpen: boolean;
  } {
    if (!this.circuitBreaker.isOpen) {
      return {
        state: 'CLOSED',
        failures: this.circuitBreaker.failures,
        lastFailureTime: this.circuitBreaker.lastFailureTime,
        isOpen: false,
      };
    }
    const timeSinceFailure = Date.now() - this.circuitBreaker.lastFailureTime;
    if (timeSinceFailure > this.cooldownPeriodMs) {
      return {
        state: 'HALF_OPEN',
        failures: this.circuitBreaker.failures,
        lastFailureTime: this.circuitBreaker.lastFailureTime,
        isOpen: false,
      };
    }
    return {
      state: 'OPEN',
      failures: this.circuitBreaker.failures,
      lastFailureTime: this.circuitBreaker.lastFailureTime,
      isOpen: true,
    };
  }

  private recordGenerationOutcome(params: {
    operation: 'llm.generate' | 'llm.generate_stream';
    status: 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'TIMEOUT';
    durationMs: number;
    errorCategory?: string;
    errorCode?: string;
  }): void {
    this.metricsService.recordGenerationDuration({
      operation: params.operation,
      provider: 'ollama',
      model: this.config.llmModel,
      status: params.status,
      durationMs: params.durationMs,
    });
    if (params.status !== 'SUCCESS' && params.errorCategory) {
      this.metricsService.recordGenerationFailure({
        operation: params.operation,
        provider: 'ollama',
        model: this.config.llmModel,
        errorCategory: params.errorCategory,
        errorCode: params.errorCode,
      });
    }
    if (this.inferenceTracker) {
      const nowIso = new Date().toISOString();
      const mappedCategory: InferenceErrorCategory | null =
        params.status === 'SUCCESS'
          ? null
          : params.errorCode === 'MODEL_LOAD_FAILURE'
            ? 'MODEL_LOAD_FAILURE'
            : params.errorCode === 'MODEL_NOT_FOUND'
              ? 'MODEL_NOT_FOUND'
              : params.errorCode === 'RESOURCE_EXHAUSTION'
                ? 'RESOURCE_EXHAUSTION'
                : params.errorCode === 'INVALID_PROVIDER_RESPONSE'
                  ? 'INVALID_PROVIDER_RESPONSE'
                  : params.status === 'TIMEOUT'
                    ? 'INFERENCE_TIMEOUT'
                    : params.status === 'CANCELLED'
                      ? 'CANCELLED'
                      : params.errorCategory === 'PROVIDER_UNAVAILABLE'
                        ? 'PROVIDER_UNAVAILABLE'
                        : 'INFERENCE_EXECUTION_FAILURE';
      this.inferenceTracker.recordExecution({
        provider: 'ollama',
        model: this.config.llmModel,
        role: 'LLM',
        operation: params.operation,
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: params.durationMs,
        outcome:
          params.status === 'SUCCESS'
            ? 'SUCCESS'
            : params.status === 'TIMEOUT'
              ? 'TIMEOUT'
              : params.status === 'CANCELLED'
                ? 'CANCELLED'
                : 'FAILURE',
        errorCategory: mappedCategory,
      });
    }
  }

  private resolveCancelOutcome(signal: AbortSignal): 'CLIENT_CANCELLED' | 'APP_CANCELLED' {
    return signal.reason === 'client_disconnect' ? 'CLIENT_CANCELLED' : 'APP_CANCELLED';
  }

  private recordSuccess(): void {
    this.circuitBreaker.failures = 0;
    this.circuitBreaker.isOpen = false;
  }
}
