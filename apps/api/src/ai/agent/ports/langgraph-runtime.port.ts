import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { LangGraphCheckpointerBackend } from './langgraph-checkpointer.port';

export const LANGGRAPH_RUNTIME_PORT = Symbol('ILangGraphRuntimePort');

export interface LangGraphRuntimeInvocationOptions {
  readonly threadId: string;
  readonly tenantId?: string;
  readonly recursionLimit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly configurable?: Readonly<Record<string, unknown>>;
}

export interface LangGraphRuntimeHealth {
  readonly isEnabled: boolean;
  readonly isHealthy: boolean;
  readonly checkpointerBackend: LangGraphCheckpointerBackend;
  readonly recursionLimit: number;
  readonly executionTimeoutMs: number;
  readonly errorMessage?: string;
}

export interface InvocableLangGraph<TInput, TOutput> {
  invoke(input: TInput, config?: Record<string, unknown>): Promise<TOutput>;
}

/**
 * Application-facing boundary for LangGraph compilation and bounded execution.
 * Isolates @langchain/langgraph runtime concerns from NestJS controllers and core use cases.
 */
export interface ILangGraphRuntimePort {
  isEnabled(): boolean;
  isEnabledForContext?(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean;
  getCheckpointer(): BaseCheckpointSaver;
  compile<TCompiled>(factory: (checkpointer: BaseCheckpointSaver) => TCompiled): TCompiled;
  invoke<TInput, TOutput>(
    compiledGraph: InvocableLangGraph<TInput, TOutput>,
    input: TInput,
    options: LangGraphRuntimeInvocationOptions,
  ): Promise<TOutput>;
  checkHealth(): Promise<LangGraphRuntimeHealth>;
}
