import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Command } from '@langchain/langgraph';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import type { AiConfiguration } from '../../config/ai.config';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import {
  GraphCancelledException,
  GraphCheckpointException,
  GraphExecutionException,
  GraphThreadBusyException,
  GraphTimeoutException,
  InvalidGraphExecutionConfigException,
  InvalidGraphLifecycleTransitionException,
  LangGraphRuntimeException,
} from '../errors/langgraph-runtime.exceptions';
import {
  GraphExecutionRequest,
  GraphExecutionResult,
  GraphStateSnapshot,
  ILangGraphExecutionPort,
  TrustedGraphExecutionContext,
} from '../ports/langgraph-execution.port';
import { ILangGraphRuntimePort, LANGGRAPH_RUNTIME_PORT } from '../ports/langgraph-runtime.port';
import { LangGraphRegistryService } from './langgraph-registry.service';

const MAX_EXECUTION_CACHE_ENTRIES = 500;

/**
 * Application-facing LangGraph execution lifecycle service.
 *
 * Guarantees:
 * - Explicit execution lifecycle transitions (CREATED -> RUNNING -> INTERRUPTED | COMPLETED | FAILED | CANCELLED).
 * - Process-level single-flight concurrency lock per (tenantId, threadId).
 * - Execution-level deduplication by (tenantId, threadId, executionId).
 * - Strict interrupt/resume transition validation against persisted checkpoint state.
 * - Graceful cancellation on NestJS module shutdown (OnModuleDestroy).
 * - AI-11 tracing and metrics instrumentation without logging sensitive payloads.
 */
@Injectable()
export class LangGraphExecutionService implements ILangGraphExecutionPort, OnModuleDestroy {
  private readonly logger = new Logger(LangGraphExecutionService.name);
  private readonly activeThreads = new Map<string, AbortController>();
  private readonly executionCache = new Map<string, GraphExecutionResult<unknown>>();

  constructor(
    @Inject(AI_CONFIG_TOKEN)
    private readonly config: AiConfiguration,
    @Inject(LANGGRAPH_RUNTIME_PORT)
    private readonly runtime: ILangGraphRuntimePort,
    private readonly registry: LangGraphRegistryService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public onModuleDestroy(): void {
    for (const [threadKey, controller] of this.activeThreads.entries()) {
      this.logger.warn(`Aborting active LangGraph execution on shutdown: ${threadKey}`);
      controller.abort(new Error('Application shutdown in progress.'));
    }
    this.activeThreads.clear();
  }

  public isEnabled(): boolean {
    return this.runtime.isEnabled();
  }

  public isEnabledForContext(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean {
    if (typeof this.runtime.isEnabledForContext === 'function') {
      return this.runtime.isEnabledForContext(context);
    }
    return this.isEnabled();
  }

  public listRegisteredGraphIds(): readonly string[] {
    return this.registry.listGraphIds();
  }

  public async execute<TInput = Record<string, unknown>, TOutput = Record<string, unknown>>(
    request: GraphExecutionRequest<TInput>,
  ): Promise<GraphExecutionResult<TOutput>> {
    this.validateRequest(request);

    if (
      !this.isEnabledForContext({
        tenantId: request.trustedContext.tenantId,
        actorId: request.trustedContext.actorId,
      })
    ) {
      throw new InvalidGraphExecutionConfigException(
        'LangGraph execution is disabled for this tenant/actor context.',
      );
    }

    const threadId = request.threadId.trim();
    const frozenContext = Object.freeze({ ...request.trustedContext });
    const executionKey = this.buildExecutionKey(
      frozenContext.tenantId,
      threadId,
      frozenContext.executionId,
    );

    const cached = this.executionCache.get(executionKey);
    if (cached) {
      return {
        ...(cached as GraphExecutionResult<TOutput>),
        deduplicated: true,
      };
    }

    const threadKey = this.buildThreadKey(frozenContext.tenantId, threadId);
    if (this.activeThreads.has(threadKey)) {
      throw new GraphThreadBusyException(threadId);
    }

    const compiled = this.registry.getCompiled<TInput, TOutput>(request.graphId);
    const executionController = new AbortController();
    const onExternalAbort = () => executionController.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) {
        throw new GraphCancelledException(request.graphId);
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    this.activeThreads.set(threadKey, executionController);
    const startedAt = Date.now();
    const operation =
      request.resumePayload !== undefined ? 'langgraph.resume' : 'langgraph.execute';
    this.metricsService?.recordRequestStarted({ operation, provider: 'langgraph' });

    try {
      return await this.runWithTracing(operation, request.graphId, frozenContext, async () => {
        // Validate lifecycle transition against persisted state before invoking graph
        if (typeof compiled.getState === 'function') {
          const snapshot = await this.getState<TOutput>({
            graphId: request.graphId,
            threadId,
            trustedContext: frozenContext,
          });

          if (request.resumePayload !== undefined) {
            if (!snapshot || !snapshot.isInterrupted) {
              throw new InvalidGraphLifecycleTransitionException(
                `Cannot resume thread '${threadId}': no interrupted checkpoint exists.`,
              );
            }
          } else if (snapshot?.isInterrupted) {
            throw new InvalidGraphLifecycleTransitionException(
              `Thread '${threadId}' is currently INTERRUPTED and requires resumePayload instead of new input.`,
            );
          }
        }

        const timeoutMs =
          request.timeoutMs !== undefined
            ? Math.min(this.config.langgraphExecutionTimeoutMs, Math.max(1, request.timeoutMs))
            : this.config.langgraphExecutionTimeoutMs;
        const inputOrCommand =
          request.resumePayload !== undefined
            ? new Command({ resume: request.resumePayload })
            : (request.input ?? ({} as TInput));

        const rawOutput = await this.runtime.invoke(compiled, inputOrCommand as TInput, {
          threadId,
          tenantId: frozenContext.tenantId,
          recursionLimit: request.recursionLimit,
          timeoutMs,
          signal: executionController.signal,
          configurable: {
            ...(request.turnInput ? { turnInput: request.turnInput } : {}),
            trustedContext: frozenContext,
          },
        });

        const durationMs = Date.now() - startedAt;
        const interruptItems = this.extractInterrupts(rawOutput);
        const result: GraphExecutionResult<TOutput> =
          interruptItems && interruptItems.length > 0
            ? {
                graphId: request.graphId,
                threadId,
                executionId: frozenContext.executionId,
                status: 'INTERRUPTED',
                lifecycleStatus: 'INTERRUPTED',
                interrupts: interruptItems,
              }
            : {
                graphId: request.graphId,
                threadId,
                executionId: frozenContext.executionId,
                status: 'COMPLETED',
                lifecycleStatus: 'COMPLETED',
                output: rawOutput,
              };

        this.cacheExecutionResult(executionKey, result);
        this.metricsService?.recordRequestCompleted({
          operation,
          provider: 'langgraph',
          status: result.status,
          durationMs,
        });

        return result;
      });
    } catch (error: unknown) {
      const timeoutMs = request.timeoutMs ?? this.config.langgraphExecutionTimeoutMs;
      const classified = this.classifyExecutionError(
        error,
        request.graphId,
        timeoutMs,
        executionController.signal,
        request.signal,
      );

      if (classified instanceof GraphTimeoutException) {
        this.metricsService?.recordProviderTimeout({
          provider: 'langgraph',
          role: 'chat',
          operation,
        });
      }
      this.metricsService?.recordRequestFailed({
        operation,
        provider: 'langgraph',
        errorCategory: classified.code,
        durationMs: Date.now() - startedAt,
      });

      throw classified;
    } finally {
      this.activeThreads.delete(threadKey);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public async getState<TState = Record<string, unknown>>(params: {
    graphId: string;
    threadId: string;
    trustedContext: TrustedGraphExecutionContext;
  }): Promise<GraphStateSnapshot<TState> | null> {
    this.validateTrustedContext(params.trustedContext);
    const threadId = params.threadId.trim();
    if (!threadId) {
      throw new InvalidGraphExecutionConfigException('getState requires a non-empty threadId.');
    }

    const compiled = this.registry.getCompiled<unknown, TState>(params.graphId);
    if (typeof compiled.getState !== 'function') {
      return null;
    }

    try {
      const snapshot = await compiled.getState({
        configurable: {
          tenantId: params.trustedContext.tenantId,
          thread_id: threadId,
          trustedContext: Object.freeze({ ...params.trustedContext }),
        },
      });

      const checkpointId =
        typeof snapshot?.config?.configurable?.['checkpoint_id'] === 'string'
          ? snapshot.config.configurable['checkpoint_id']
          : undefined;

      if (!snapshot || !snapshot.values || !checkpointId) {
        return null;
      }

      const interrupts = snapshot.tasks?.flatMap((t) => t.interrupts ?? []) ?? [];

      return {
        graphId: params.graphId,
        threadId,
        checkpointId,
        values: snapshot.values,
        next: snapshot.next ?? [],
        isInterrupted: interrupts.length > 0,
      };
    } catch (error: unknown) {
      throw this.classifyExecutionError(
        error,
        params.graphId,
        this.config.langgraphExecutionTimeoutMs,
      );
    }
  }

  private async runWithTracing<T extends { status?: string }>(
    operation: string,
    graphId: string,
    ctx: TrustedGraphExecutionContext,
    fn: (span: { setAttribute: (k: string, v: string) => void }) => Promise<T>,
  ): Promise<T> {
    if (!this.tracingService) {
      return fn({ setAttribute: () => undefined });
    }
    return this.tracingService.startSpan(
      {
        name: operation,
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': operation,
          'ai.provider': 'langgraph',
          'ai.graph_id': graphId,
          'ai.execution_id': ctx.executionId,
          ...(ctx.correlationId ? { 'ai.correlation_id': ctx.correlationId } : {}),
          ...(ctx.requestId ? { 'ai.request_id': ctx.requestId } : {}),
        },
      },
      async (span) => {
        try {
          const res = await fn(span);
          if (res && typeof res.status === 'string') {
            span.setAttribute('ai.graph_status', res.status);
          }
          span.setOutcome('SUCCESS');
          return res;
        } catch (err) {
          span.recordSafeException(err);
          throw err;
        }
      },
    );
  }

  private cacheExecutionResult(key: string, result: GraphExecutionResult<unknown>): void {
    if (this.executionCache.size >= MAX_EXECUTION_CACHE_ENTRIES) {
      const oldestKey = this.executionCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.executionCache.delete(oldestKey);
      }
    }
    this.executionCache.set(key, result);
  }

  private buildThreadKey(tenantId: string, threadId: string): string {
    return `${tenantId}::${threadId}`;
  }

  private buildExecutionKey(tenantId: string, threadId: string, executionId: string): string {
    return `${tenantId}::${threadId}::${executionId}`;
  }

  private validateRequest<TInput>(request: GraphExecutionRequest<TInput>): void {
    if (!request.graphId || request.graphId.trim().length === 0) {
      throw new InvalidGraphExecutionConfigException(
        'Graph execution requires a non-empty graphId.',
      );
    }
    if (!request.threadId || request.threadId.trim().length === 0) {
      throw new InvalidGraphExecutionConfigException(
        'Graph execution requires a non-empty threadId.',
      );
    }
    if (request.input === undefined && request.resumePayload === undefined) {
      throw new InvalidGraphExecutionConfigException(
        'Graph execution requires either input or resumePayload.',
      );
    }
    this.validateTrustedContext(request.trustedContext);
  }

  private validateTrustedContext(ctx: TrustedGraphExecutionContext): void {
    if (!ctx || typeof ctx !== 'object') {
      throw new InvalidGraphExecutionConfigException('trustedContext is required.');
    }
    if (!ctx.actorId?.trim()) {
      throw new InvalidGraphExecutionConfigException('trustedContext.actorId is required.');
    }
    if (!ctx.tenantId?.trim()) {
      throw new InvalidGraphExecutionConfigException('trustedContext.tenantId is required.');
    }
    if (!ctx.conversationId?.trim()) {
      throw new InvalidGraphExecutionConfigException('trustedContext.conversationId is required.');
    }
    if (!ctx.executionId?.trim()) {
      throw new InvalidGraphExecutionConfigException('trustedContext.executionId is required.');
    }
  }

  private extractInterrupts(output: unknown): readonly unknown[] | null {
    if (!output || typeof output !== 'object') {
      return null;
    }
    const record = output as Record<string, unknown>;
    const raw = record['__interrupt__'];
    if (!Array.isArray(raw) || raw.length === 0) {
      return null;
    }
    return raw.map((item) =>
      item && typeof item === 'object' && 'value' in item
        ? (item as { value: unknown }).value
        : item,
    );
  }

  private classifyExecutionError(
    error: unknown,
    graphId: string,
    timeoutMs: number,
    executionSignal?: AbortSignal,
    callerSignal?: AbortSignal,
  ): LangGraphRuntimeException {
    if (error instanceof LangGraphRuntimeException) {
      return error;
    }

    if (callerSignal?.aborted || executionSignal?.aborted) {
      const reason = executionSignal?.reason;
      if (reason instanceof Error && /exceeded timeout|deadline/i.test(reason.message)) {
        return new GraphTimeoutException(graphId, timeoutMs);
      }
      return new GraphCancelledException(graphId);
    }

    const message = error instanceof Error ? error.message : String(error);
    if (
      (error instanceof Error && error.name === 'AbortError') ||
      /exceeded timeout/i.test(message)
    ) {
      return new GraphTimeoutException(graphId, timeoutMs);
    }

    if (/checkpoint|ECONNREFUSED|PrismaClient/i.test(message)) {
      return new GraphCheckpointException(`Checkpoint operation failed: ${message}`);
    }

    this.logger.warn(`Graph '${graphId}' execution error: ${message}`);
    return new GraphExecutionException(graphId, message);
  }
}
