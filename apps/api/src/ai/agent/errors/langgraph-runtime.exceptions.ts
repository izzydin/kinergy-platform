import { AiDomainException } from '@kinergy-platform/core';

export class LangGraphRuntimeException extends AiDomainException {
  constructor(message: string, code = 'LANGGRAPH_RUNTIME_ERROR') {
    super(message, code);
  }
}

export class GraphConstructionException extends LangGraphRuntimeException {
  constructor(graphId: string, details?: string) {
    super(
      details
        ? `Failed to construct LangGraph '${graphId}': ${details}`
        : `Failed to construct LangGraph '${graphId}'.`,
      'GRAPH_CONSTRUCTION_FAILED',
    );
  }
}

export class GraphCompilationException extends LangGraphRuntimeException {
  constructor(graphId: string, details?: string) {
    super(
      details
        ? `Failed to compile LangGraph '${graphId}': ${details}`
        : `Failed to compile LangGraph '${graphId}'.`,
      'GRAPH_COMPILATION_FAILED',
    );
  }
}

export class GraphDuplicateRegistrationException extends LangGraphRuntimeException {
  constructor(graphId: string) {
    super(`LangGraph '${graphId}' is already registered.`, 'GRAPH_DUPLICATE_REGISTRATION');
  }
}

export class GraphNotFoundException extends LangGraphRuntimeException {
  constructor(graphId: string) {
    super(`LangGraph '${graphId}' is not registered.`, 'GRAPH_NOT_FOUND');
  }
}

export class InvalidGraphExecutionConfigException extends LangGraphRuntimeException {
  constructor(message: string) {
    super(message, 'INVALID_GRAPH_EXECUTION_CONFIG');
  }
}

export class GraphCheckpointException extends LangGraphRuntimeException {
  constructor(message: string, code = 'GRAPH_CHECKPOINT_FAILED') {
    super(message, code);
  }
}

export class GraphCheckpointIncompatibleException extends GraphCheckpointException {
  constructor(message: string) {
    super(message, 'GRAPH_CHECKPOINT_INCOMPATIBLE');
  }
}

export class GraphExecutionException extends LangGraphRuntimeException {
  constructor(graphId: string, details?: string) {
    super(
      details
        ? `Execution failed for LangGraph '${graphId}': ${details}`
        : `Execution failed for LangGraph '${graphId}'.`,
      'GRAPH_EXECUTION_FAILED',
    );
  }
}

export class GraphCancelledException extends LangGraphRuntimeException {
  constructor(graphId: string) {
    super(`Execution of LangGraph '${graphId}' was cancelled.`, 'GRAPH_CANCELLED');
  }
}

export class GraphTimeoutException extends LangGraphRuntimeException {
  constructor(graphId: string, timeoutMs: number) {
    super(`Execution of LangGraph '${graphId}' timed out after ${timeoutMs}ms.`, 'GRAPH_TIMEOUT');
  }
}

export class GraphThreadBusyException extends LangGraphRuntimeException {
  constructor(threadId: string) {
    super(
      `LangGraph thread '${threadId}' already has an active execution in progress.`,
      'GRAPH_THREAD_BUSY',
    );
  }
}

export class InvalidGraphLifecycleTransitionException extends LangGraphRuntimeException {
  constructor(message: string) {
    super(message, 'INVALID_GRAPH_LIFECYCLE_TRANSITION');
  }
}

export class UnauthorizedGraphAccessException extends LangGraphRuntimeException {
  constructor(message = 'Authentication context is missing or invalid for graph execution.') {
    super(message, 'UNAUTHORIZED_GRAPH_ACCESS');
  }
}

export class ForbiddenGraphAccessException extends LangGraphRuntimeException {
  constructor(message = 'Actor is not authorized for the requested graph operation.') {
    super(message, 'FORBIDDEN_GRAPH_ACCESS');
  }
}
