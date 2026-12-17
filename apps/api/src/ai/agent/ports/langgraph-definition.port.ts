import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';

export const LANGGRAPH_DEFINITIONS = Symbol('ILangGraphDefinition[]');

export interface CompiledGraphStateResult<TState = Record<string, unknown>> {
  readonly values: TState;
  readonly next?: readonly string[];
  readonly config?: {
    readonly configurable?: Record<string, unknown>;
  };
  readonly tasks?: ReadonlyArray<{
    readonly interrupts?: readonly unknown[];
  }>;
}

export interface CompiledGraphHandle<
  TInput = Record<string, unknown>,
  TOutput = Record<string, unknown>,
> {
  invoke(input: TInput | unknown, config?: Record<string, unknown>): Promise<TOutput>;
  getState?(config: Record<string, unknown>): Promise<CompiledGraphStateResult<TOutput>>;
}

/**
 * Contract for registerable LangGraph workflows.
 * Implementations live in apps/api/src/ai/agent/graphs/ and are compiled once by LangGraphRegistryService.
 */
export interface ILangGraphDefinition<
  TInput = Record<string, unknown>,
  TOutput = Record<string, unknown>,
> {
  readonly graphId: string;
  readonly description: string;
  readonly requiresCheckpointer?: boolean;
  buildAndCompile(checkpointer?: BaseCheckpointSaver): CompiledGraphHandle<TInput, TOutput>;
}
