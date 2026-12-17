import { Injectable } from '@nestjs/common';
import { BaseCheckpointSaver, MemorySaver } from '@langchain/langgraph-checkpoint';
import {
  ILangGraphCheckpointerProvider,
  LangGraphCheckpointerBackend,
} from '../ports/langgraph-checkpointer.port';

/**
 * In-memory LangGraph checkpointer adapter for AI-13.1.1 infrastructure verification.
 * To be replaced by a PostgreSQL-backed checkpointer in AI-13.1.2.
 */
@Injectable()
export class InMemoryLangGraphCheckpointerAdapter implements ILangGraphCheckpointerProvider {
  private readonly checkpointer = new MemorySaver();

  public getCheckpointer(): BaseCheckpointSaver {
    return this.checkpointer;
  }

  public getBackendType(): LangGraphCheckpointerBackend {
    return 'memory';
  }

  public async checkHealth(): Promise<{
    isHealthy: boolean;
    backend: LangGraphCheckpointerBackend;
  }> {
    return {
      isHealthy: Boolean(this.checkpointer),
      backend: 'memory',
    };
  }
}
