import { Inject, Injectable, Logger } from '@nestjs/common';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import type { AiConfiguration } from '../../config/ai.config';
import {
  ILangGraphCheckpointerProvider,
  LANGGRAPH_CHECKPOINTER_PROVIDER,
} from '../ports/langgraph-checkpointer.port';
import {
  ILangGraphRuntimePort,
  InvocableLangGraph,
  LangGraphRuntimeHealth,
  LangGraphRuntimeInvocationOptions,
} from '../ports/langgraph-runtime.port';

/**
 * NestJS-managed LangGraph.js runtime adapter.
 * Centralizes graph compilation, checkpointer wiring, recursion limits, and execution timeouts.
 */
@Injectable()
export class LangGraphRuntimeAdapter implements ILangGraphRuntimePort {
  private readonly logger = new Logger(LangGraphRuntimeAdapter.name);

  constructor(
    @Inject(AI_CONFIG_TOKEN)
    private readonly config: AiConfiguration,
    @Inject(LANGGRAPH_CHECKPOINTER_PROVIDER)
    private readonly checkpointerProvider: ILangGraphCheckpointerProvider,
  ) {}

  public isEnabled(): boolean {
    return Boolean(this.config.enabled && this.config.langgraphEnabled);
  }

  public isEnabledForContext(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean {
    if (!this.isEnabled()) {
      return false;
    }

    const allowedTenants = this.config.langgraphCanaryTenantIds;
    if (allowedTenants && allowedTenants.length > 0) {
      const tenantId = typeof context.tenantId === 'string' ? context.tenantId.trim() : '';
      if (!tenantId || !allowedTenants.includes(tenantId)) {
        return false;
      }
    }

    const allowedUsers = this.config.langgraphCanaryUserIds;
    if (allowedUsers && allowedUsers.length > 0) {
      const actorId = typeof context.actorId === 'string' ? context.actorId.trim() : '';
      if (!actorId || !allowedUsers.includes(actorId)) {
        return false;
      }
    }

    return true;
  }

  public getCheckpointer(): BaseCheckpointSaver {
    return this.checkpointerProvider.getCheckpointer();
  }

  public compile<TCompiled>(factory: (checkpointer: BaseCheckpointSaver) => TCompiled): TCompiled {
    return factory(this.getCheckpointer());
  }

  public async invoke<TInput, TOutput>(
    compiledGraph: InvocableLangGraph<TInput, TOutput>,
    input: TInput,
    options: LangGraphRuntimeInvocationOptions,
  ): Promise<TOutput> {
    if (!this.isEnabled()) {
      throw new Error(
        'LangGraph runtime is disabled. Set AI_ENABLED=true and AI_LANGGRAPH_ENABLED=true to enable.',
      );
    }

    const threadId = options.threadId.trim();
    if (!threadId) {
      throw new Error('LangGraph invocation requires a non-empty threadId.');
    }

    const rawTenantId = options.tenantId ?? options.configurable?.['tenantId'];
    const tenantId = typeof rawTenantId === 'string' ? rawTenantId.trim() : '';
    if (this.checkpointerProvider.getBackendType() === 'postgres' && !tenantId) {
      throw new Error(
        'LangGraph invocation with PostgreSQL checkpointer requires a non-empty tenantId.',
      );
    }

    const recursionLimit = options.recursionLimit ?? this.config.langgraphRecursionLimit;
    const timeoutMs = options.timeoutMs ?? this.config.langgraphExecutionTimeoutMs;

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`LangGraph execution exceeded timeout of ${timeoutMs}ms.`));
    }, timeoutMs);

    try {
      const runtimeConfig: Record<string, unknown> = {
        recursionLimit,
        signal: controller.signal,
        // Explicitly suppress native @langchain/core LangChainTracer callbacks (SEC-01)
        callbacks: [],
        configurable: {
          ...(options.configurable ?? {}),
          ...(tenantId ? { tenantId } : {}),
          thread_id: threadId,
        },
      };

      return await compiledGraph.invoke(input, runtimeConfig);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown LangGraph runtime error';
      this.logger.warn(`LangGraph invocation failed for thread '${threadId}': ${message}`);
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public async checkHealth(): Promise<LangGraphRuntimeHealth> {
    const checkpointerHealth = await this.checkpointerProvider.checkHealth();
    const baseHealth: LangGraphRuntimeHealth = {
      isEnabled: this.isEnabled(),
      isHealthy: checkpointerHealth.isHealthy,
      checkpointerBackend: checkpointerHealth.backend,
      recursionLimit: this.config.langgraphRecursionLimit,
      executionTimeoutMs: this.config.langgraphExecutionTimeoutMs,
    };

    if (!checkpointerHealth.isHealthy) {
      return {
        ...baseHealth,
        isHealthy: false,
        errorMessage: 'LangGraph checkpointer reported unhealthy status.',
      };
    }

    try {
      // Verify core @langchain/langgraph StateGraph compilation works in current runtime
      const ProbeState = Annotation.Root({
        ping: Annotation<string>(),
      });
      const probeGraph = new StateGraph(ProbeState)
        .addNode('probe', (state) => ({ ping: state.ping }))
        .addEdge(START, 'probe')
        .addEdge('probe', END);
      probeGraph.compile({ checkpointer: this.getCheckpointer() });
      return baseHealth;
    } catch (error: unknown) {
      return {
        ...baseHealth,
        isHealthy: false,
        errorMessage:
          error instanceof Error ? error.message : 'LangGraph probe compilation failed.',
      };
    }
  }
}
