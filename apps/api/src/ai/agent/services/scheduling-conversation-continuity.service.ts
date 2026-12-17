import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import {
  GraphThreadBusyException,
  InvalidGraphLifecycleTransitionException,
  LangGraphRuntimeException,
} from '../errors/langgraph-runtime.exceptions';
import {
  GraphExecutionResult,
  ILangGraphExecutionPort,
  LANGGRAPH_EXECUTION_PORT,
} from '../ports/langgraph-execution.port';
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

  public async continueOrStartWorkflow<TOutput = SchedulingAgentState>(
    request: SchedulingContinuityRequest,
  ): Promise<SchedulingContinuityResult<TOutput>> {
    const trustedContext = this.trustedContextService.buildTrustedContext({
      trustedAuth: request.trustedAuth,
      conversationId: request.conversationId,
      executionId: request.executionId,
      correlationId: request.correlationId,
      requestId: request.requestId,
    });

    this.trustedContextService.assertFacilityAuthorized(
      request.requestedFacilityId,
      request.authorizedFacilityIds,
    );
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

    try {
      return await this.runWithTracing(
        trustedContext.conversationId,
        threadId,
        trustedContext.executionId,
        async () => {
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
            const initialState = this.buildFreshState(request, trustedContext.conversationId);
            executionResult = await this.trustedContextService.executeAuthorized<
              SchedulingAgentState,
              TOutput
            >({
              ...request,
              input: initialState,
            });
          } else if (assessment.action === 'RESUME_INTERRUPT') {
            disposition = 'RESUMED_INTERRUPTED_WORKFLOW';
            executionResult = await this.trustedContextService.executeAuthorized<
              SchedulingAgentState,
              TOutput
            >({
              ...request,
              resumePayload: request.resumePayload,
            });
          } else if (assessment.action === 'RESET_TERMINAL') {
            disposition = 'RESET_FROM_TERMINAL_WORKFLOW';
            const freshState = this.buildFreshState(request, trustedContext.conversationId);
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
            const continuationUpdate: Partial<SchedulingAgentState> = {
              conversationRef: {
                conversationId: trustedContext.conversationId,
                lastTurnId: request.turnId,
                lastUserMessageId: request.userMessageId,
              },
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
    } catch (error: unknown) {
      const errorCode =
        error instanceof LangGraphRuntimeException ? error.code : 'CONTINUITY_ERROR';
      this.logger.warn(
        `Continuity failed (${errorCode}): conversation=${trustedContext.conversationId} thread=${threadId} execution=${trustedContext.executionId} correlationId=${trustedContext.correlationId ?? 'none'}`,
      );
      throw error;
    } finally {
      this.inFlightThreads.delete(threadKey);
    }
  }

  private async runWithTracing<T>(
    conversationId: string,
    threadId: string,
    executionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!this.tracingService) {
      return fn();
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.continuity',
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': 'scheduling.continuity',
          'ai.conversation_id': conversationId,
          'ai.thread_id': threadId,
          'ai.execution_id': executionId,
        },
      },
      async (span) => {
        try {
          const result = await fn();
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
  ): SchedulingAgentState {
    const base = createInitialSchedulingAgentState({
      conversationId,
      lastTurnId: request.turnId,
      lastUserMessageId: request.userMessageId,
      correlationId: request.correlationId ?? null,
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
}
