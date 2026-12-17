import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';

export const LANGGRAPH_CHECKPOINTER_PROVIDER = Symbol('ILangGraphCheckpointerProvider');

export type LangGraphCheckpointerBackend = 'memory' | 'postgres';

/**
 * Abstraction over LangGraph checkpoint persistence.
 * AI-13.1.1 provides an in-memory placeholder; AI-13.1.2 introduces PostgreSQL persistence.
 */
export interface ILangGraphCheckpointerProvider {
  getCheckpointer(): BaseCheckpointSaver;
  getBackendType(): LangGraphCheckpointerBackend;
  checkHealth(): Promise<{ isHealthy: boolean; backend: LangGraphCheckpointerBackend }>;
}
