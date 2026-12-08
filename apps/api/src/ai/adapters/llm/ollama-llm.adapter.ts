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
  private activeGenerations = 0;

  constructor(
    config?: Partial<AiConfiguration>,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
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
        throw new ModelNotFoundException(this.config.llmModel);
      }

      if (!response.ok) {
        this.recordFailure();
        const durationMs = performance.now() - startPerf;
        const isAuthFailure = response.status === 401 || response.status === 403;
        const errorCategory = isAuthFailure ? 'AUTHENTICATION' : 'GENERATION_FAILED';
        const errorCode = isAuthFailure ? 'PROVIDER_AUTH_FAILED' : 'GENERATION_FAILED';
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
        throw new GenerationFailedException(
          `Ollama generation request failed with status HTTP ${response.status}`,
        );
      }

      const data = (await response.json()) as OllamaGenerateResponse;
      this.recordSuccess();

      let finishReason: 'stop' | 'length' | 'cancelled' = 'stop';
      if (data.done_reason === 'length') {
        finishReason = 'length';
      }

      const text = typeof data.response === 'string' ? data.response : '';
      const outputTokenCount =
        typeof data.eval_count === 'number' && Number.isFinite(data.eval_count)
          ? data.eval_count
          : undefined;

      this.structuredLogger.info({
        event: 'ai.generation.completed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'SUCCESS',
        durationMs: performance.now() - startPerf,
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
      throw err;
    }

    const controller = new AbortController();
    if (options?.signal) {
      options.signal.addEventListener('abort', () => controller.abort());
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
        throw new GenerationCancelledException();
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
      throw new GenerationFailedException(
        `Ollama streaming failed with status HTTP ${response.status}`,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let ttftMs: number | undefined;
    let outputTokenCount: number | undefined;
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
            if (typeof parsed.eval_count === 'number' && Number.isFinite(parsed.eval_count)) {
              outputTokenCount = parsed.eval_count;
            }
            if (typeof parsed.response === 'string' && parsed.response.length > 0) {
              if (ttftMs === undefined) {
                ttftMs = performance.now() - streamStart;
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
      this.structuredLogger.info({
        event: 'ai.generation.completed',
        component: OllamaLLMAdapter.name,
        operation: 'llm.generate_stream',
        provider: 'ollama',
        model: this.config.llmModel,
        status: 'SUCCESS',
        durationMs: performance.now() - streamStart,
        ttftMs,
        outputTokenCount,
        streamingOutcome: 'COMPLETED',
      });
    } catch (err: unknown) {
      streamFailed = true;
      this.recordFailure();
      const durationMs = performance.now() - streamStart;
      if (options?.signal?.aborted) {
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
        throw new GenerationCancelledException();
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
      throw new GenerationFailedException(
        `Error streaming tokens: ${err instanceof Error ? err.message : 'Unknown stream error'}`,
      );
    } finally {
      if (!streamCompleted && !streamFailed) {
        this.structuredLogger.warn({
          event: 'ai.generation.cancelled',
          component: OllamaLLMAdapter.name,
          operation: 'llm.generate_stream',
          provider: 'ollama',
          model: this.config.llmModel,
          status: 'CANCELLED',
          durationMs: performance.now() - streamStart,
          ttftMs,
          streamingOutcome: 'INTERRUPTED',
          errorCategory: 'CANCELLED',
          errorCode: 'GENERATION_CANCELLED',
        });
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

  private recordSuccess(): void {
    this.circuitBreaker.failures = 0;
    this.circuitBreaker.isOpen = false;
  }
}
