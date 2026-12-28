import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import {
  ForbiddenGraphAccessException,
  GraphThreadBusyException,
  InvalidGraphLifecycleTransitionException,
  LangGraphRuntimeException,
} from '../errors/langgraph-runtime.exceptions';
import {
  GraphExecutionResult,
  ILangGraphExecutionPort,
  LANGGRAPH_EXECUTION_PORT,
  type TrustedGraphExecutionContext,
} from '../ports/langgraph-execution.port';
import {
  type ISchedulingBookingOperationStorePort,
  SCHEDULING_BOOKING_OPERATION_STORE_PORT,
} from '../ports/scheduling-booking-operation-store.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import {
  SchedulingAgentState,
  createInitialSchedulingAgentState,
} from '../state/scheduling-agent-state.types';
import {
  SchedulingWorkflowRecoveryPolicy,
  WorkflowRecoveryStatus,
} from './scheduling-workflow-recovery.policy';

export type ContinuityDisposition =
  | 'STARTED_NEW_WORKFLOW'
  | 'CONTINUED_ACTIVE_WORKFLOW'
  | 'RESUMED_INTERRUPTED_WORKFLOW'
  | 'RESET_FROM_TERMINAL_WORKFLOW';

export interface SchedulingContinuityRequest {
  readonly trustedAuth: TrustedAiContext;
  readonly graphId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly executionId: string;
  readonly requiredPermissions: readonly string[];
  readonly requestedFacilityId?: string | null;
  readonly authorizedFacilityIds?: readonly string[];
  readonly correlationId?: string;
  readonly requestId?: string;
  readonly resumePayload?: unknown;
  readonly expectExistingCheckpoint?: boolean;
  readonly turnInput?: Readonly<Record<string, unknown>>;
  readonly untrustedExtractionUpdate?: Partial<SchedulingAgentState['untrustedExtraction']>;
  readonly recursionLimit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SchedulingContinuityResult<TOutput = SchedulingAgentState> {
  readonly disposition: ContinuityDisposition;
  readonly recoveryStatus: WorkflowRecoveryStatus;
  readonly conversationId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly executionResult: GraphExecutionResult<TOutput>;
}

/**
 * Connects Kynergy's canonical conversation lifecycle (conversationId, turnId, messageId)
 * to LangGraph workflow continuity (threadId, executionId) without duplicating message history.
 *
 * Enforces:
 * - Server-side authorization and conversation ownership before every start/continue/resume.
 * - State schema compatibility and recovery classification via SchedulingWorkflowRecoveryPolicy.
 * - Process-level single-flight mutual exclusion across (getState + execute) per (tenantId, threadId).
 * - AI-11 tracing and structured PII-free logging.
 */
@Injectable()
export class SchedulingConversationContinuityService {
  private readonly logger = new Logger(SchedulingConversationContinuityService.name);
  private readonly recoveryPolicy = new SchedulingWorkflowRecoveryPolicy();
  private readonly inFlightThreads = new Set<string>();

  constructor(
    @Inject(LANGGRAPH_EXECUTION_PORT)
    private readonly executionPort: ILangGraphExecutionPort,
    private readonly trustedContextService: TrustedExecutionContextService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(SCHEDULING_BOOKING_OPERATION_STORE_PORT)
    private readonly operationStore?: ISchedulingBookingOperationStorePort,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  /**
   * Deterministic 1:1 conversation-to-thread mapping (ADR-13.6).
   * Thread ID is never a security credential; ownership is enforced separately.
   */
  public resolveThreadId(conversationId: string): string {
    const normalized = conversationId.trim();
    if (!normalized) {
      throw new InvalidGraphLifecycleTransitionException(
        'Cannot resolve LangGraph threadId from an empty conversationId.',
      );
    }
    return normalized;
  }

  public isWorkflowEnabled(): boolean {
    return this.executionPort.isEnabled();
  }

  public isWorkflowEnabledForContext(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean {
    if (typeof this.executionPort.isEnabledForContext === 'function') {
      return this.executionPort.isEnabledForContext(context);
    }
    return this.executionPort.isEnabled();
  }

  /**
   * Read-only inspection of whether an active, continuable scheduling workflow
   * exists for the authorized conversation (R2.3).
   */
  public async inspectActiveWorkflow(params: {
    readonly trustedAuth: TrustedAiContext;
    readonly graphId: string;
    readonly conversationId: string;
    readonly requiredPermissions: readonly string[];
    readonly correlationId?: string;
    readonly requestId?: string;
  }): Promise<{ readonly hasActiveWorkflow: boolean; readonly activePhase: string | null }> {
    const trustedContext = this.trustedContextService.buildTrustedContext({
      trustedAuth: params.trustedAuth,
      conversationId: params.conversationId,
      executionId: `inspect_${Date.now()}`,
      correlationId: params.correlationId,
      requestId: params.requestId,
    });

    await this.trustedContextService.assertConversationOwnership(
      trustedContext,
      trustedContext.conversationId,
    );

    try {
      this.trustedContextService.assertPermissionsAuthorized(
        trustedContext,
        params.requiredPermissions,
      );
    } catch (authError: unknown) {
      if (authError instanceof ForbiddenGraphAccessException) {
        return { hasActiveWorkflow: false, activePhase: null };
      }
      throw authError;
    }

    const threadId = this.resolveThreadId(trustedContext.conversationId);
    const snapshot = await this.executionPort.getState<SchedulingAgentState>({
      graphId: params.graphId,
      threadId,
      trustedContext,
    });

    let classification;
    try {
      classification = this.recoveryPolicy.assess({
        conversationId: trustedContext.conversationId,
        snapshot,
        allowInterruptedWithoutResume: true,
      });
    } catch (checkpointError: unknown) {
      const msg = checkpointError instanceof Error ? checkpointError.message : 'Invalid checkpoint';
      this.logger.warn(
        `Ignoring non-resumable checkpoint during routing inspection for conversation=${trustedContext.conversationId}: ${msg}`,
      );
      return { hasActiveWorkflow: false, activePhase: null };
    }

    const ownerActorId = classification.validatedState?.metadata.lastActorId;
    if (ownerActorId && ownerActorId !== trustedContext.actorId) {
      this.logger.warn(
        `Ignoring foreign actor checkpoint during routing inspection for conversation=${trustedContext.conversationId}`,
      );
      return { hasActiveWorkflow: false, activePhase: null };
    }

    const isActive =
      classification.status === 'ACTIVE_CONTINUABLE' ||
      classification.status === 'INTERRUPTED_RESUMABLE';

    return {
      hasActiveWorkflow: isActive,
      activePhase: isActive ? (classification.validatedState?.phase ?? null) : null,
    };
  }

  public async continueOrStartWorkflow<TOutput = SchedulingAgentState>(
    request: SchedulingContinuityRequest,
  ): Promise<SchedulingContinuityResult<TOutput>> {
    const trustedContext = this.trustedContextService.buildTrustedContext({
      trustedAuth: request.trustedAuth,
      conversationId: request.conversationId,
      executionId: request.executionId,
      requestedFacilityId: request.requestedFacilityId,
      authorizedFacilityIds: request.authorizedFacilityIds,
      correlationId: request.correlationId,
      requestId: request.requestId,
    });

    this.trustedContextService.assertPermissionsAuthorized(
      trustedContext,
      request.requiredPermissions,
    );
    await this.trustedContextService.assertConversationOwnership(
      trustedContext,
      trustedContext.conversationId,
    );

    const threadId = this.resolveThreadId(trustedContext.conversationId);
    const threadKey = `${trustedContext.tenantId}::${threadId}`;

    if (this.inFlightThreads.has(threadKey)) {
      this.logger.warn(
        `Concurrent continuity request rejected: thread=${threadId} executionId=${trustedContext.executionId} correlationId=${trustedContext.correlationId ?? 'none'}`,
      );
      throw new GraphThreadBusyException(threadId);
    }

    this.inFlightThreads.add(threadKey);
    const continuityStartedAt = Date.now();

    try {
      const executeContinuity = () =>
        this.runWithTracing(
          request.graphId,
          trustedContext.executionId,
          trustedContext.correlationId,
          trustedContext.requestId,
          async (span) => {
            const snapshot = await this.executionPort.getState<SchedulingAgentState>({
              graphId: request.graphId,
              threadId,
              trustedContext,
            });

            const assessment = this.recoveryPolicy.assess({
              snapshot,
              conversationId: trustedContext.conversationId,
              resumePayload: request.resumePayload,
              expectExistingCheckpoint: request.expectExistingCheckpoint,
            });

            let disposition: ContinuityDisposition;
            let executionResult: GraphExecutionResult<TOutput>;

            if (assessment.action === 'START_FRESH') {
              disposition = 'STARTED_NEW_WORKFLOW';
              const initialState = this.buildFreshState(
                request,
                trustedContext.conversationId,
                trustedContext.actorId,
              );
              executionResult = await this.trustedContextService.executeAuthorized<
                SchedulingAgentState,
                TOutput
              >({
                ...request,
                input: initialState,
              });
            } else if (assessment.action === 'RESUME_INTERRUPT') {
              const ownerActorId = assessment.validatedState?.metadata.lastActorId;
              if (ownerActorId && ownerActorId !== trustedContext.actorId) {
                this.logger.warn(
                  `Checkpoint rejected (ACTOR_MISMATCH): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId}`,
                );
                throw new ForbiddenGraphAccessException(
                  'Cannot resume an interrupted scheduling workflow initiated by another actor.',
                );
              }
              await this.reconcilePendingOperationOnResume({
                state: assessment.validatedState,
                trustedContext,
                isInterruptResume: true,
              });
              disposition = 'RESUMED_INTERRUPTED_WORKFLOW';
              this.logger.log(
                `Workflow resumed (authorization_revalidated=true): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId}`,
              );
              executionResult = await this.trustedContextService.executeAuthorized<
                SchedulingAgentState,
                TOutput
              >({
                ...request,
                resumePayload: request.resumePayload,
              });
            } else if (assessment.action === 'RESET_TERMINAL') {
              disposition = 'RESET_FROM_TERMINAL_WORKFLOW';
              const freshState = this.buildFreshState(
                request,
                trustedContext.conversationId,
                trustedContext.actorId,
              );
              executionResult = await this.trustedContextService.executeAuthorized<
                SchedulingAgentState,
                TOutput
              >({
                ...request,
                input: freshState,
              });
            } else {
              disposition = 'CONTINUED_ACTIVE_WORKFLOW';
              const existingState = assessment.validatedState!;
              const ownerActorId = existingState.metadata.lastActorId;
              if (ownerActorId && ownerActorId !== trustedContext.actorId) {
                this.logger.warn(
                  `Checkpoint rejected (ACTOR_MISMATCH): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId}`,
                );
                throw new ForbiddenGraphAccessException(
                  'Cannot continue an active scheduling workflow initiated by another actor.',
                );
              }
              const reconciledValidatedState = await this.reconcilePendingOperationOnResume({
                state: existingState,
                trustedContext,
                isInterruptResume: false,
              });
              const continuationUpdate: Partial<SchedulingAgentState> = {
                conversationRef: {
                  conversationId: trustedContext.conversationId,
                  lastTurnId: request.turnId,
                  lastUserMessageId: request.userMessageId,
                },
                ...(reconciledValidatedState ? { validatedState: reconciledValidatedState } : {}),
                ...(request.untrustedExtractionUpdate
                  ? {
                      untrustedExtraction: {
                        ...existingState.untrustedExtraction,
                        ...request.untrustedExtractionUpdate,
                      },
                    }
                  : {}),
                metadata: {
                  ...existingState.metadata,
                  lastActorId: trustedContext.actorId,
                  correlationId: request.correlationId ?? existingState.metadata.correlationId,
                },
              };

              executionResult = await this.trustedContextService.executeAuthorized<
                Partial<SchedulingAgentState>,
                TOutput
              >({
                ...request,
                input: continuationUpdate,
              });
            }

            span.setAttributes({
              'ai.recovery.status': assessment.status,
              'ai.recovery.disposition': disposition,
              'ai.auth.revalidated': true,
              'ai.graph_status': executionResult.status,
            });
            this.metricsService?.recordSchedulingGraphExecution({
              graphId: request.graphId,
              disposition,
              status: executionResult.status,
              durationMs: Date.now() - continuityStartedAt,
            });

            this.logger.log(
              `Continuity ${disposition} (${assessment.status}): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId} status=${executionResult.status}`,
            );

            return {
              disposition,
              recoveryStatus: assessment.status,
              conversationId: trustedContext.conversationId,
              threadId,
              turnId: request.turnId,
              userMessageId: request.userMessageId,
              executionResult,
            };
          },
        );

      if (!this.runTracer || !this.runTracer.isEnabled()) {
        return await executeContinuity();
      }

      return await this.runTracer.runInSpan(
        {
          name: SCHEDULING_TRACE_OPERATIONS.CONTINUITY,
          runType: 'chain',
          metadata: {
            service: 'kinergy-api',
            environment: process.env.NODE_ENV ?? 'development',
            subsystem: 'scheduling',
            operation: SCHEDULING_TRACE_OPERATIONS.CONTINUITY,
            graph_id: request.graphId,
            execution_id: trustedContext.executionId,
            ...(trustedContext.correlationId
              ? { correlation_id: trustedContext.correlationId }
              : {}),
            ...(trustedContext.requestId ? { request_id: trustedContext.requestId } : {}),
          },
          tags: ['subsystem:scheduling', `op:${SCHEDULING_TRACE_OPERATIONS.CONTINUITY}`],
        },
        async (run) => {
          const spanStart = performance.now();
          try {
            const res = await executeContinuity();
            const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
            const outState = res.executionResult.output as
              Partial<SchedulingAgentState> | undefined;
            const awaitingAction =
              res.executionResult.status === 'INTERRUPTED'
                ? 'HUMAN_INPUT'
                : outState?.phase === 'NEEDS_CLARIFICATION' ||
                    outState?.phase === 'AWAITING_CONFIRMATION' ||
                    outState?.phase === 'INTERRUPTED'
                  ? outState.phase
                  : undefined;
            const checkpointOutcome =
              res.recoveryStatus === 'NO_CHECKPOINT' ? 'NOT_FOUND' : 'RESTORED';
            run.setOutputs({
              operation: SCHEDULING_TRACE_OPERATIONS.CONTINUITY,
              status: res.executionResult.status,
              outcome: res.executionResult.status,
              graph_id: request.graphId,
              continuity_disposition: res.disposition,
              recovery_status: res.recoveryStatus,
              checkpoint_outcome: checkpointOutcome,
              ...(outState?.phase ? { phase: outState.phase } : {}),
              ...(awaitingAction ? { awaiting_action: awaitingAction } : {}),
              duration_ms: durationMs,
            });
            run.setOutcome('SUCCESS');
            return res;
          } catch (err: unknown) {
            const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
            const classified = classifyAiException(err);
            run.setOutputs({
              operation: SCHEDULING_TRACE_OPERATIONS.CONTINUITY,
              status: 'FAILED',
              outcome: 'FAILED',
              graph_id: request.graphId,
              error_category: classified.errorCategory,
              error_code: classified.errorCode,
              duration_ms: durationMs,
            });
            throw err;
          }
        },
      );
    } catch (error: unknown) {
      const errorCode =
        error instanceof LangGraphRuntimeException ? error.code : 'CONTINUITY_ERROR';
      this.metricsService?.recordSchedulingGraphExecution({
        graphId: request.graphId,
        disposition: 'FAILED',
        status: 'FAILED',
        durationMs: Date.now() - continuityStartedAt,
      });
      this.logger.warn(
        `Continuity failed (${errorCode}): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId} correlationId=${trustedContext.correlationId ?? 'none'}`,
      );
      throw error;
    } finally {
      this.inFlightThreads.delete(threadKey);
    }
  }

  private async runWithTracing<T>(
    graphId: string,
    executionId: string,
    correlationId: string | undefined,
    requestId: string | undefined,
    fn: (span: { setAttributes: (attrs: Record<string, string | boolean>) => void }) => Promise<T>,
  ): Promise<T> {
    if (!this.tracingService) {
      return fn({ setAttributes: () => undefined });
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.continuity',
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': 'scheduling.continuity',
          'ai.graph_id': graphId,
          'ai.execution_id': executionId,
          ...(correlationId ? { 'ai.correlation_id': correlationId } : {}),
          ...(requestId ? { 'ai.request_id': requestId } : {}),
        },
      },
      async (span) => {
        try {
          const result = await fn(span);
          span.setOutcome('SUCCESS');
          return result;
        } catch (error) {
          span.recordSafeException(error);
          throw error;
        }
      },
    );
  }

  private buildFreshState(
    request: SchedulingContinuityRequest,
    conversationId: string,
    actorId: string,
  ): SchedulingAgentState {
    const base = createInitialSchedulingAgentState({
      conversationId,
      lastTurnId: request.turnId,
      lastUserMessageId: request.userMessageId,
      correlationId: request.correlationId ?? null,
      lastActorId: actorId,
    });

    if (!request.untrustedExtractionUpdate) {
      return base;
    }

    return {
      ...base,
      untrustedExtraction: {
        ...base.untrustedExtraction,
        ...request.untrustedExtractionUpdate,
      },
    };
  }

  private async reconcilePendingOperationOnResume(params: {
    readonly state: SchedulingAgentState | null;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly isInterruptResume: boolean;
  }): Promise<SchedulingAgentState['validatedState'] | null> {
    const { state, trustedContext, isInterruptResume } = params;
    if (!state) {
      return null;
    }

    const vs = state.validatedState;
    const bookingOp = vs.bookingOperation ?? null;
    const rescheduleOp = vs.rescheduleOperation ?? null;
    const cancelOp = vs.cancelOperation ?? null;

    if (!bookingOp && !rescheduleOp && !cancelOp) {
      return null;
    }

    const opId = bookingOp?.operationId ?? rescheduleOp?.operationId ?? cancelOp!.operationId;
    const opTenantId = bookingOp?.snapshot.tenantId ?? rescheduleOp?.tenantId ?? cancelOp!.tenantId;
    const opFacilityId = bookingOp
      ? bookingOp.snapshot.facilityId
      : rescheduleOp
        ? rescheduleOp.facilityId
        : (cancelOp?.facilityId ?? null);

    if (
      opTenantId !== trustedContext.tenantId ||
      (opFacilityId ?? null) !== (trustedContext.facilityId ?? null)
    ) {
      this.logger.warn(
        `Checkpoint rejected (SCOPE_MISMATCH): operationId=${opId} conversation=${trustedContext.conversationId} execution=${trustedContext.executionId}`,
      );
      if (isInterruptResume) {
        throw new ForbiddenGraphAccessException(
          'Execution tenant or facility scope changed; cannot resume stale pending operation.',
        );
      }
      return {
        ...vs,
        bookingOperation: null,
        rescheduleOperation: null,
        cancelOperation: null,
        pendingOperation: null,
      };
    }

    if (!this.operationStore) {
      return null;
    }

    this.logger.log(
      `Operation reconciliation started: operationId=${opId} conversation=${trustedContext.conversationId} execution=${trustedContext.executionId}`,
    );

    const durable = await this.operationStore.getOperationRecord({
      operationId: opId,
      tenantId: trustedContext.tenantId,
    });

    if (!durable) {
      return null;
    }

    if (durable.status === 'SUCCEEDED') {
      this.logger.log(
        `Operation already completed: operationId=${opId} conversation=${trustedContext.conversationId} execution=${trustedContext.executionId}`,
      );
      if (isInterruptResume) {
        throw new InvalidGraphLifecycleTransitionException(
          'Pending scheduling operation has already succeeded; cannot resume stale interrupt.',
        );
      }
      return {
        ...vs,
        bookingOperation: null,
        rescheduleOperation: null,
        cancelOperation: null,
        pendingOperation: null,
      };
    }

    if (durable.status === 'OUTCOME_UNKNOWN' || durable.status === 'EXECUTING') {
      this.logger.warn(
        `Operation outcome unknown: operationId=${opId} status=${durable.status} conversation=${trustedContext.conversationId} execution=${trustedContext.executionId}`,
      );
      return {
        ...vs,
        ...(bookingOp ? { bookingOperation: { ...bookingOp, status: 'OUTCOME_UNKNOWN' } } : {}),
        ...(rescheduleOp
          ? { rescheduleOperation: { ...rescheduleOp, status: 'OUTCOME_UNKNOWN' } }
          : {}),
        ...(cancelOp ? { cancelOperation: { ...cancelOp, status: 'OUTCOME_UNKNOWN' } } : {}),
      };
    }

    if (
      durable.status === 'REJECTED' ||
      durable.status === 'EXPIRED' ||
      durable.status === 'FAILED'
    ) {
      const terminalStatus = durable.status;
      return {
        ...vs,
        ...(bookingOp ? { bookingOperation: { ...bookingOp, status: terminalStatus } } : {}),
        ...(rescheduleOp
          ? { rescheduleOperation: { ...rescheduleOp, status: terminalStatus } }
          : {}),
        ...(cancelOp ? { cancelOperation: { ...cancelOp, status: terminalStatus } } : {}),
      };
    }

    return null;
  }
}
