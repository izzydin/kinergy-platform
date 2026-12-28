import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  AiConfigurationInvalidException,
  ChatToolCall,
  ChatToolDefinition,
  ChatToolGenerationOptions,
  ChatToolGenerationResult,
  ChatToolMessage,
  GenerationCancelledException,
  GenerationFailedException,
  IChatToolLLMProviderPort,
  LLMProviderUnavailableException,
  MalformedToolCallException,
  ModelNotFoundException,
  ProviderTimeoutException,
  UnsupportedToolCallingException,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../../observability/structured-ai-logger.service';

interface OllamaChatToolCallRaw {
  id?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
}

interface OllamaChatResponseRaw {
  model?: string;
  message?: {
    role?: string;
    content?: unknown;
    tool_calls?: unknown;
  };
  done?: boolean;
  done_reason?: string;
  total_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

/**
 * Ollama /api/chat adapter implementing IChatToolLLMProviderPort.
 * Normalizes text and structured tool_calls responses without executing tools.
 */
@Injectable()
export class OllamaChatToolLLMAdapter implements IChatToolLLMProviderPort {
  private readonly logger = new Logger(OllamaChatToolLLMAdapter.name);
  private readonly config: AiConfiguration;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;
  private readonly structuredLogger: StructuredAiLoggerService;

  constructor(
    config?: Partial<AiConfiguration>,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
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
      throw new AiConfigurationInvalidException(
        'Invalid AI_OLLAMA_BASE_URL for OllamaChatToolLLMAdapter.',
      );
    }
  }

  public getModelIdentifier(): string {
    return this.config.chatModel;
  }

  public async checkHealth(): Promise<{ isHealthy: boolean; model: string; latencyMs: number }> {
    const start = Date.now();
    const model = this.getModelIdentifier();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.healthTimeoutMs);

    try {
      const response = await fetch(`${this.config.ollamaBaseUrl}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      return {
        isHealthy: response.ok,
        model,
        latencyMs: Date.now() - start,
      };
    } catch {
      return {
        isHealthy: false,
        model,
        latencyMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async generateChatWithTools(
    messages: readonly ChatToolMessage[],
    tools?: readonly ChatToolDefinition[],
    options?: ChatToolGenerationOptions,
  ): Promise<ChatToolGenerationResult> {
    const model = this.getModelIdentifier();
    const startPerf = performance.now();

    return this.tracingService.startSpan(
      {
        name: 'ai.llm.chat_with_tools',
        kind: 'CLIENT',
        attributes: {
          component: OllamaChatToolLLMAdapter.name,
          operation: 'llm.chat_with_tools',
          'ai.provider': 'ollama',
          'ai.model': model,
        },
      },
      async (span) => {
        try {
          const result = await this.executeChatWithTools(messages, tools, options);
          const durationMs = performance.now() - startPerf;
          span.setAttributes({
            'ai.llm.prompt_tokens': result.metadata.promptTokens,
            'ai.llm.completion_tokens': result.metadata.completionTokens,
          });
          span.setOutcome('SUCCESS');
          this.metricsService.recordGenerationDuration({
            operation: 'llm.chat_with_tools',
            provider: 'ollama',
            model,
            status: 'SUCCESS',
            durationMs,
          });
          if (
            typeof result.metadata.promptTokens === 'number' &&
            typeof result.metadata.completionTokens === 'number'
          ) {
            this.metricsService.recordTokenUsage({
              provider: 'ollama',
              model,
              operation: 'llm.chat_with_tools',
              outcome: 'SUCCESS',
              promptTokens: result.metadata.promptTokens,
              completionTokens: result.metadata.completionTokens,
            });
          }
          return result;
        } catch (error: unknown) {
          const durationMs = performance.now() - startPerf;
          const classified = classifyAiException(error);
          span.recordSafeException(error);
          this.metricsService.recordGenerationDuration({
            operation: 'llm.chat_with_tools',
            provider: 'ollama',
            model,
            status: classified.errorCategory === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
            durationMs,
          });
          if (classified.errorCategory !== 'CANCELLED') {
            this.metricsService.recordGenerationFailure({
              operation: 'llm.chat_with_tools',
              provider: 'ollama',
              model,
              errorCategory: classified.errorCategory,
              errorCode: classified.errorCode,
            });
          }
          this.structuredLogger.warn({
            event: 'ai.provider.request_failed',
            component: OllamaChatToolLLMAdapter.name,
            operation: 'llm.chat_with_tools',
            provider: 'ollama',
            model,
            status: classified.errorCategory === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
            durationMs,
            errorCategory: classified.errorCategory,
            errorCode: classified.errorCode,
            message: classified.safeMessage,
          });
          throw error;
        }
      },
    );
  }

  private async executeChatWithTools(
    messages: readonly ChatToolMessage[],
    tools?: readonly ChatToolDefinition[],
    options?: ChatToolGenerationOptions,
  ): Promise<ChatToolGenerationResult> {
    const model = this.getModelIdentifier();
    const configuredTimeoutMs = this.config.generationTimeoutMs ?? this.config.requestTimeoutMs;
    const timeoutMs =
      options?.timeoutMs !== undefined
        ? Math.min(configuredTimeoutMs, Math.max(1, options.timeoutMs))
        : configuredTimeoutMs;

    if (options?.signal?.aborted) {
      this.throwForExternalAbort(options.signal, timeoutMs);
    }
    const controller = new AbortController();

    const onExternalAbort = () => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const timer = setTimeout(() => {
      controller.abort(new Error(`Ollama /api/chat request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const payload: Record<string, unknown> = {
      model,
      messages: messages.map((msg) => this.serializeMessage(msg)),
      stream: false,
      think: false,
      options: {
        temperature: options?.temperature ?? this.config.chatTemperature,
        num_predict: options?.maxTokens ?? this.config.chatMaxTokens,
        num_ctx: this.config.chatContextWindow,
        ...(options?.stopSequences?.length ? { stop: [...options.stopSequences] } : {}),
      },
    };

    const schemaTargetTool =
      options?.preferJsonSchemaFormat && tools && tools.length === 1 ? tools[0] : undefined;

    if (schemaTargetTool) {
      payload['format'] = schemaTargetTool.parameters;
    } else if (tools && tools.length > 0) {
      payload['tools'] = tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    let response: Response;
    try {
      response = await fetch(`${this.config.ollamaBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error: unknown) {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);

      if (options?.signal?.aborted) {
        this.throwForExternalAbort(options.signal, timeoutMs);
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new ProviderTimeoutException(`Ollama /api/chat timed out after ${timeoutMs}ms.`);
      }
      const message = error instanceof Error ? error.message : 'Network error';
      this.logger.warn(`Ollama /api/chat unavailable: ${message}`);
      throw new LLMProviderUnavailableException(`Ollama /api/chat unreachable: ${message}`);
    }

    try {
      if (!response.ok) {
        const errorBody = await this.safeReadText(response);
        if (response.status === 404) {
          throw new ModelNotFoundException(model);
        }
        if (
          response.status === 400 &&
          /does not support tools|tool.*not supported/i.test(errorBody)
        ) {
          throw new UnsupportedToolCallingException(model, errorBody);
        }
        throw new GenerationFailedException(
          `Ollama /api/chat returned HTTP ${response.status}: ${errorBody || response.statusText}`,
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        throw new GenerationFailedException('Ollama /api/chat returned invalid JSON.');
      }

      return this.normalizeResponse(rawJson as OllamaChatResponseRaw, model, schemaTargetTool);
    } catch (error: unknown) {
      if (options?.signal?.aborted) {
        this.throwForExternalAbort(options.signal, timeoutMs);
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new ProviderTimeoutException(`Ollama /api/chat timed out after ${timeoutMs}ms.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private throwForExternalAbort(signal: AbortSignal, timeoutMs: number): never {
    const reason = signal.reason;
    if (reason instanceof Error && /deadline|exceeded timeout/i.test(reason.message)) {
      throw new ProviderTimeoutException(`Ollama /api/chat timed out after ${timeoutMs}ms.`);
    }
    throw new GenerationCancelledException();
  }

  private serializeMessage(msg: ChatToolMessage): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
      role: msg.role,
      content: msg.content,
    };

    if (msg.role === 'tool' && msg.toolName) {
      serialized['tool_name'] = msg.toolName;
    }

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      serialized['tool_calls'] = msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.arguments,
        },
      }));
    }

    return serialized;
  }

  private normalizeResponse(
    raw: OllamaChatResponseRaw,
    model: string,
    schemaTargetTool?: ChatToolDefinition,
  ): ChatToolGenerationResult {
    if (!raw || typeof raw !== 'object' || !raw.message || typeof raw.message !== 'object') {
      throw new GenerationFailedException('Ollama /api/chat response is missing message payload.');
    }

    const content = typeof raw.message.content === 'string' ? raw.message.content : '';
    const rawToolCalls = raw.message.tool_calls;
    const toolCalls: ChatToolCall[] = [];

    if (rawToolCalls !== undefined && rawToolCalls !== null) {
      if (!Array.isArray(rawToolCalls)) {
        throw new MalformedToolCallException('Ollama tool_calls field must be an array.');
      }

      for (let i = 0; i < rawToolCalls.length; i += 1) {
        toolCalls.push(this.normalizeToolCall(rawToolCalls[i] as OllamaChatToolCallRaw, i));
      }
    }

    if (toolCalls.length === 0 && schemaTargetTool && content.trim().length > 0) {
      try {
        const parsed = JSON.parse(content.trim()) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          toolCalls.push({
            id: `call_${randomUUID()}`,
            name: schemaTargetTool.name,
            arguments: parsed as Readonly<Record<string, unknown>>,
          });
        }
      } catch {
        // Fall back to raw content so caller's JSON/validation handler can inspect or retry
      }
    }

    const rawDoneReason =
      typeof raw.done_reason === 'string' && raw.done_reason.trim().length > 0
        ? raw.done_reason.trim()
        : undefined;

    let finishReason: ChatToolGenerationResult['metadata']['finishReason'];
    if (rawDoneReason === 'length') {
      finishReason = 'length';
    } else if ((rawDoneReason !== undefined && rawDoneReason !== 'stop') || raw.done === false) {
      finishReason = 'unknown';
    } else if (toolCalls.length > 0) {
      finishReason = 'tool_calls';
    } else {
      finishReason = 'stop';
    }

    return {
      content,
      toolCalls,
      metadata: {
        modelIdentifier: typeof raw.model === 'string' && raw.model ? raw.model : model,
        promptTokens: typeof raw.prompt_eval_count === 'number' ? raw.prompt_eval_count : 0,
        completionTokens: typeof raw.eval_count === 'number' ? raw.eval_count : 0,
        finishReason,
        ...(rawDoneReason ? { doneReason: rawDoneReason } : {}),
        ...(typeof raw.total_duration === 'number'
          ? { totalDurationMs: Math.round(raw.total_duration / 1_000_000) }
          : {}),
      },
    };
  }

  private normalizeToolCall(raw: OllamaChatToolCallRaw, index: number): ChatToolCall {
    if (!raw || typeof raw !== 'object' || !raw.function || typeof raw.function !== 'object') {
      throw new MalformedToolCallException(
        `Tool call at index ${index} is missing function object.`,
      );
    }

    const fnName = raw.function.name;
    if (typeof fnName !== 'string' || fnName.trim().length === 0) {
      throw new MalformedToolCallException(
        `Tool call at index ${index} is missing a valid function.name.`,
      );
    }

    const rawArgs = raw.function.arguments;
    let parsedArgs: Record<string, unknown>;

    if (rawArgs === undefined || rawArgs === null) {
      parsedArgs = {};
    } else if (typeof rawArgs === 'string') {
      try {
        const parsed = JSON.parse(rawArgs) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new MalformedToolCallException(
            `Tool call '${fnName}' arguments JSON must decode to an object.`,
          );
        }
        parsedArgs = parsed as Record<string, unknown>;
      } catch (err) {
        if (err instanceof MalformedToolCallException) {
          throw err;
        }
        throw new MalformedToolCallException(
          `Tool call '${fnName}' arguments string is not valid JSON.`,
        );
      }
    } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      parsedArgs = rawArgs as Record<string, unknown>;
    } else {
      throw new MalformedToolCallException(
        `Tool call '${fnName}' arguments must be an object or JSON object string.`,
      );
    }

    const id =
      typeof raw.id === 'string' && raw.id.trim().length > 0
        ? raw.id.trim()
        : `call_${index}_${randomUUID()}`;

    return {
      id,
      name: fnName.trim(),
      arguments: parsedArgs,
    };
  }

  private async safeReadText(response: Response): Promise<string> {
    try {
      return (await response.text()).slice(0, 512);
    } catch {
      return '';
    }
  }
}
