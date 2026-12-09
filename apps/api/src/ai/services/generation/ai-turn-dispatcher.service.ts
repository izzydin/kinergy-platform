import { Injectable, Logger, Inject, Optional } from '@nestjs/common';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import {
  AI_METRICS_SERVICE,
  AI_TRACING_SERVICE,
  AiActiveSpan,
  AiMetricsService,
  AiTracingService,
  classifyAiException,
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
  TraceContext,
} from '../../observability';
import {
  IAiTurnDispatcherPort,
  TurnDispatchCommand,
  TurnDispatchResult,
  AiTurnErrorClassifier,
  TurnStatus,
  IAiConversationTurnRepositoryPort,
  AI_CONVERSATION_TURN_REPOSITORY_PORT,
  ExecuteConversationTurnUseCase,
} from '@kinergy-platform/core';

export interface ActiveExecutionRecord {
  readonly abortController: AbortController;
  readonly startedAt: Date;
  readonly tenantId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly executionPromise?: Promise<void>;
}

/**
 * Service orchestrating reliable turn generation dispatch and in-flight cancellation signaling.
 *
 * Guarantees:
 * 1. Asynchronous execution: Generation pipeline runs in background, never blocking HTTP responses.
 * 2. Deduplication: In-memory registry prevents duplicate concurrent execution of the same turn.
 * 3. Terminal safety: Rejects dispatch of COMPLETED or CANCELLED turns.
 * 4. Cancellation bridging: Signals in-flight execution via AbortController.
 * 5. Robust error classification: Maps errors to standard taxonomy without leaking secrets or stack traces.
 */
@Injectable()
export class AiTurnDispatcherService implements IAiTurnDispatcherPort {
  private readonly logger = new Logger(AiTurnDispatcherService.name);
  private readonly activeExecutions = new Map<string, ActiveExecutionRecord>();

  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService?: AiTracingService;

  constructor(
    @Inject(AI_CONVERSATION_TURN_REPOSITORY_PORT)
    private readonly turnRepo: IAiConversationTurnRepositoryPort,
    private readonly executeTurnUseCase: ExecuteConversationTurnUseCase,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
  ) {
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService;
  }

  public async dispatchTurn(command: TurnDispatchCommand): Promise<TurnDispatchResult> {
    const { tenantId, userId, conversationId, turnId } = command;
    const executionKey = this.buildKey(tenantId, conversationId, turnId);

    // 1. In-memory Active Duplicate Guard
    if (this.activeExecutions.has(executionKey)) {
      this.logger.debug(
        `Turn '${turnId}' is already actively executing on this worker instance. Skipping duplicate dispatch.`,
      );
      return {
        turnId,
        dispatched: false,
        status: 'ALREADY_ACTIVE',
        message: 'Turn generation is already actively executing.',
      };
    }

    // 2. Database State Pre-check
    const turn = await this.turnRepo.findById(tenantId, conversationId, turnId);
    if (!turn) {
      this.logger.warn(
        `Turn '${turnId}' not found for dispatch in conversation '${conversationId}'.`,
      );
      return {
        turnId,
        dispatched: false,
        status: 'FAILED',
        message: 'Turn not found.',
      };
    }

    if (turn.status === TurnStatus.COMPLETED) {
      this.logger.debug(`Turn '${turnId}' is already COMPLETED. Skipping redundant dispatch.`);
      return {
        turnId,
        dispatched: false,
        status: 'ALREADY_COMPLETED',
        message: 'Turn is already completed.',
      };
    }

    if (turn.status === TurnStatus.CANCELLED) {
      this.logger.debug(`Turn '${turnId}' is CANCELLED. Skipping dispatch.`);
      return {
        turnId,
        dispatched: false,
        status: 'SKIPPED',
        message: 'Turn generation was cancelled.',
      };
    }

    // 3. Register In-flight Execution Record
    const abortController = new AbortController();
    let executionResolve: () => void = () => {};
    const executionPromise = new Promise<void>((resolve) => {
      executionResolve = resolve;
    });

    this.activeExecutions.set(executionKey, {
      abortController,
      startedAt: new Date(),
      tenantId,
      conversationId,
      turnId,
      executionPromise,
    });

    const activeCtx = CorrelationContext.current();
    const activeTrace = TraceContext.current();
    const resolvedCorrelationId = command.correlationId ?? activeCtx?.correlationId;
    const resolvedRequestId = command.requestId ?? activeCtx?.requestId ?? resolvedCorrelationId;

    this.structuredLogger.info({
      event: 'ai.request.accepted',
      component: 'AiTurnDispatcherService',
      operation: 'conversation.turn.dispatch',
      correlationId: resolvedCorrelationId,
      requestId: resolvedRequestId,
      status: 'SUCCESS',
    });

    // 4. Detach Asynchronous Generation Execution
    setImmediate(async () => {
      const startTime = performance.now();
      let terminalEmitted = false;
      const runTurn = async (workerSpan?: AiActiveSpan): Promise<void> => {
        this.structuredLogger.info({
          event: 'ai.request.started',
          component: 'AiTurnDispatcherService',
          operation: 'conversation.turn.execute',
          correlationId: resolvedCorrelationId,
          requestId: resolvedRequestId,
        });
        try {
          await this.executeTurnUseCase.execute({
            tenantId,
            userId,
            conversationId,
            turnId,
            signal: abortController.signal,
            actorContext: command.actorContext,
            requestId: resolvedRequestId,
            correlationId: resolvedCorrelationId,
          });
          if (!terminalEmitted) {
            terminalEmitted = true;
            const durationMs = performance.now() - startTime;
            if (abortController.signal.aborted) {
              this.structuredLogger.warn({
                event: 'ai.request.cancelled',
                component: 'AiTurnDispatcherService',
                operation: 'conversation.turn.execute',
                correlationId: resolvedCorrelationId,
                requestId: resolvedRequestId,
                status: 'CANCELLED',
                durationMs,
                errorCategory: 'CANCELLED',
                errorCode: 'GENERATION_CANCELLED',
              });
              this.metricsService.recordRequestCompleted({
                operation: 'conversation.turn.execute',
                status: 'CANCELLED',
                durationMs,
              });
              workerSpan?.setOutcome('CANCELLED');
            } else {
              this.structuredLogger.info({
                event: 'ai.request.completed',
                component: 'AiTurnDispatcherService',
                operation: 'conversation.turn.execute',
                correlationId: resolvedCorrelationId,
                requestId: resolvedRequestId,
                status: 'SUCCESS',
                durationMs,
              });
              this.metricsService.recordRequestCompleted({
                operation: 'conversation.turn.execute',
                status: 'SUCCESS',
                durationMs,
              });
            }
          }
        } catch (err: unknown) {
          const classified = AiTurnErrorClassifier.classify(err);
          const obsClassified = classifyAiException(err);
          this.logger.error(
            `Background turn execution failed for turn '${turnId}' [${classified.category}/${classified.errorCode}]: ${classified.sanitizedErrorMessage}`,
          );
          if (!terminalEmitted) {
            terminalEmitted = true;
            const durationMs = performance.now() - startTime;
            if (abortController.signal.aborted || obsClassified.errorCategory === 'CANCELLED') {
              this.structuredLogger.warn({
                event: 'ai.request.cancelled',
                component: 'AiTurnDispatcherService',
                operation: 'conversation.turn.execute',
                correlationId: resolvedCorrelationId,
                requestId: resolvedRequestId,
                status: 'CANCELLED',
                durationMs,
                errorCategory: 'CANCELLED',
                errorCode: obsClassified.errorCode,
              });
              this.metricsService.recordRequestCompleted({
                operation: 'conversation.turn.execute',
                status: 'CANCELLED',
                durationMs,
              });
            } else {
              this.structuredLogger.emit({
                level: obsClassified.isExpected ? 'WARN' : 'ERROR',
                event: 'ai.request.failed',
                component: 'AiTurnDispatcherService',
                operation: 'conversation.turn.execute',
                correlationId: resolvedCorrelationId,
                requestId: resolvedRequestId,
                status: 'FAILED',
                durationMs,
                errorCategory: obsClassified.errorCategory,
                errorCode: obsClassified.errorCode,
                message: obsClassified.safeMessage,
              });
              this.metricsService.recordRequestFailed({
                operation: 'conversation.turn.execute',
                status: obsClassified.errorCategory === 'PROVIDER_TIMEOUT' ? 'TIMEOUT' : 'FAILED',
                errorCategory: obsClassified.errorCategory,
                errorCode: obsClassified.errorCode,
                durationMs,
              });
              workerSpan?.recordSafeException(err);
            }
          }
        } finally {
          this.activeExecutions.delete(executionKey);
          executionResolve();
        }
      };

      const executeScopedTurn = (): Promise<void> => {
        if (this.tracingService?.isEnabled()) {
          return this.tracingService.startSpan(
            {
              name: 'ai.turn.worker',
              kind: 'INTERNAL',
              parentContext: null,
              links: activeTrace
                ? [
                    {
                      traceId: activeTrace.traceId,
                      spanId: activeTrace.spanId,
                      ...(resolvedCorrelationId ? { correlationId: resolvedCorrelationId } : {}),
                    },
                  ]
                : [],
              attributes: {
                component: 'AiTurnDispatcherService',
                operation: 'conversation.turn.execute',
              },
            },
            (span) => this.metricsService.runInRequestMetricsScope(() => runTurn(span)),
          );
        }
        return this.metricsService.runInRequestMetricsScope(() => runTurn());
      };

      if (resolvedCorrelationId) {
        await CorrelationContext.run(
          {
            correlationId: resolvedCorrelationId,
            requestId: resolvedRequestId ?? resolvedCorrelationId,
            ipAddress: null,
            userAgent: null,
            sourceChannel: 'WORKER',
          },
          executeScopedTurn,
        );
      } else {
        await executeScopedTurn();
      }
    });

    return {
      turnId,
      dispatched: true,
      status: 'DISPATCHED',
    };
  }

  public async cancelTurn(
    tenantId: string,
    conversationId: string,
    turnId: string,
    reason?: string,
  ): Promise<boolean> {
    const executionKey = this.buildKey(tenantId, conversationId, turnId);
    const active = this.activeExecutions.get(executionKey);
    if (active) {
      this.logger.log(
        `Signaling cancellation for in-flight turn '${turnId}' (reason: ${reason ?? 'none'})`,
      );
      active.abortController.abort(new Error(reason || 'GENERATION_CANCELLED'));
      return true;
    }
    return false;
  }

  public isTurnActive(tenantId: string, conversationId: string, turnId: string): boolean {
    const executionKey = this.buildKey(tenantId, conversationId, turnId);
    return this.activeExecutions.has(executionKey);
  }

  public getActiveCount(): number {
    return this.activeExecutions.size;
  }

  public abortAllActive(reason = 'WORKER_SHUTDOWN'): void {
    for (const [key, execution] of this.activeExecutions.entries()) {
      this.logger.warn(`Aborting active turn execution '${key}' due to: ${reason}`);
      execution.abortController.abort(new Error(reason));
    }
  }

  public async awaitAllActive(timeoutMs = 5000): Promise<void> {
    const promises = Array.from(this.activeExecutions.values())
      .map((e) => e.executionPromise)
      .filter((p): p is Promise<void> => !!p);

    if (promises.length === 0) return;

    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  public async drain(timeoutMs = 5000): Promise<void> {
    await this.awaitAllActive(timeoutMs);
  }

  public async abortAndDrainAll(reason = 'WORKER_SHUTDOWN', timeoutMs = 5000): Promise<void> {
    this.abortAllActive(reason);
    await this.awaitAllActive(timeoutMs);
  }

  private buildKey(tenantId: string, conversationId: string, turnId: string): string {
    return `${tenantId}:${conversationId}:${turnId}`;
  }
}
