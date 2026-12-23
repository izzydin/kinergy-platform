export const LANGGRAPH_EXECUTION_PORT = Symbol('ILangGraphExecutionPort');

/**
 * Trusted backend execution context propagated via LangGraph RunnableConfig.
 * Originating strictly from authenticated backend guards; never generated or overridden by LLMs.
 */
export interface TrustedGraphExecutionContext {
  readonly actorId: string;
  readonly tenantId: string;
  readonly facilityId?: string | null;
  readonly authorizedFacilityIds?: readonly string[];
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly conversationId: string;
  readonly executionId: string;
  readonly correlationId?: string;
  readonly requestId?: string;
}

export interface GraphExecutionRequest<TInput = Record<string, unknown>> {
  readonly graphId: string;
  readonly threadId: string;
  readonly trustedContext: TrustedGraphExecutionContext;
  readonly input?: TInput;
  readonly turnInput?: Readonly<Record<string, unknown>>;
  readonly resumePayload?: unknown;
  readonly recursionLimit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type GraphExecutionLifecycleStatus =
  'CREATED' | 'RUNNING' | 'INTERRUPTED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type GraphExecutionStatus = 'COMPLETED' | 'INTERRUPTED';

export interface GraphExecutionResult<TOutput = Record<string, unknown>> {
  readonly graphId: string;
  readonly threadId: string;
  readonly executionId: string;
  readonly status: GraphExecutionStatus;
  readonly lifecycleStatus?: GraphExecutionLifecycleStatus;
  readonly deduplicated?: boolean;
  readonly output?: TOutput;
  readonly interrupts?: readonly unknown[];
}

export interface GraphStateSnapshot<TState = Record<string, unknown>> {
  readonly graphId: string;
  readonly threadId: string;
  readonly checkpointId?: string;
  readonly values: TState;
  readonly next: readonly string[];
  readonly isInterrupted: boolean;
}

/**
 * Application-facing LangGraph execution abstraction.
 * Allows application services to execute and resume workflows without importing LangGraph internals.
 */
export interface ILangGraphExecutionPort {
  isEnabled(): boolean;
  isEnabledForContext?(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean;
  listRegisteredGraphIds(): readonly string[];
  execute<TInput = Record<string, unknown>, TOutput = Record<string, unknown>>(
    request: GraphExecutionRequest<TInput>,
  ): Promise<GraphExecutionResult<TOutput>>;
  getState<TState = Record<string, unknown>>(params: {
    graphId: string;
    threadId: string;
    trustedContext: TrustedGraphExecutionContext;
  }): Promise<GraphStateSnapshot<TState> | null>;
}
