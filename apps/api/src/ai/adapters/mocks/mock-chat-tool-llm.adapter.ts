import { Injectable } from '@nestjs/common';
import {
  ChatToolDefinition,
  ChatToolGenerationOptions,
  ChatToolGenerationResult,
  ChatToolMessage,
  GenerationCancelledException,
  IChatToolLLMProviderPort,
} from '@kinergy-platform/core';

/**
 * Deterministic mock implementation of IChatToolLLMProviderPort for isolated unit/module tests
 * and environments where AI_LLM_PROVIDER=mock.
 */
@Injectable()
export class MockChatToolLLMAdapter implements IChatToolLLMProviderPort {
  public async generateChatWithTools(
    messages: readonly ChatToolMessage[],
    _tools?: readonly ChatToolDefinition[],
    options?: ChatToolGenerationOptions,
  ): Promise<ChatToolGenerationResult> {
    if (options?.signal?.aborted) {
      throw new GenerationCancelledException();
    }

    const lastMessage = messages[messages.length - 1];
    return {
      content: `Mock chat response for: ${lastMessage?.content ?? ''}`,
      toolCalls: [],
      metadata: {
        modelIdentifier: this.getModelIdentifier(),
        promptTokens: 10,
        completionTokens: 10,
        finishReason: 'stop',
      },
    };
  }

  public getModelIdentifier(): string {
    return 'mock-chat-tool-llm';
  }

  public async checkHealth(): Promise<{ isHealthy: boolean; model: string; latencyMs: number }> {
    return {
      isHealthy: true,
      model: this.getModelIdentifier(),
      latencyMs: 1,
    };
  }
}
