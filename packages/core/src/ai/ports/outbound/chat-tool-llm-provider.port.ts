export const CHAT_TOOL_LLM_PROVIDER_PORT = Symbol('IChatToolLLMProviderPort');

export type ChatToolMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface ChatToolMessage {
  readonly role: ChatToolMessageRole;
  readonly content: string;
  /** Required when role === 'tool' to correlate with a prior ChatToolCall. */
  readonly toolCallId?: string;
  /** Optional tool name for role === 'tool' messages. */
  readonly toolName?: string;
  /** Present on assistant messages that requested tool executions. */
  readonly toolCalls?: readonly ChatToolCall[];
}

export interface ChatToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface ChatToolGenerationOptions {
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly preferJsonSchemaFormat?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ChatToolResponseMetadata {
  readonly modelIdentifier: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'cancelled' | 'unknown';
  readonly doneReason?: string;
  readonly totalDurationMs?: number;
}

export interface ChatToolGenerationResult {
  readonly content: string;
  readonly toolCalls: readonly ChatToolCall[];
  readonly metadata: ChatToolResponseMetadata;
}

/**
 * Provider-independent outbound port for conversational LLM interactions
 * and structured tool-calling requests.
 */
export interface IChatToolLLMProviderPort {
  generateChatWithTools(
    messages: readonly ChatToolMessage[],
    tools?: readonly ChatToolDefinition[],
    options?: ChatToolGenerationOptions,
  ): Promise<ChatToolGenerationResult>;
  getModelIdentifier(): string;
  checkHealth(): Promise<{ isHealthy: boolean; model: string; latencyMs: number }>;
}
