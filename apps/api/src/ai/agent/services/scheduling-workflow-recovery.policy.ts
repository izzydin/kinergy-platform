import {
  GraphCheckpointException,
  GraphCheckpointIncompatibleException,
  InvalidGraphLifecycleTransitionException,
} from '../errors/langgraph-runtime.exceptions';
import { GraphStateSnapshot } from '../ports/langgraph-execution.port';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SchedulingAgentState,
  validateSchedulingAgentState,
} from '../state/scheduling-agent-state.types';

export type WorkflowRecoveryStatus =
  | 'NO_CHECKPOINT'
  | 'INTERRUPTED_RESUMABLE'
  | 'TERMINAL_COMPLETED'
  | 'TERMINAL_FAILED'
  | 'INCOMPLETE_CRASHED'
  | 'ACTIVE_CONTINUABLE';

export type WorkflowRecoveryAction =
  'START_FRESH' | 'RESUME_INTERRUPT' | 'RESET_TERMINAL' | 'CONTINUE_ACTIVE';

export interface WorkflowRecoveryAssessment {
  readonly status: WorkflowRecoveryStatus;
  readonly action: WorkflowRecoveryAction;
  readonly validatedState: SchedulingAgentState | null;
}

/**
 * Pure policy for classifying persisted LangGraph checkpoints, enforcing state schema
 * compatibility, and rejecting invalid or unsafe recovery transitions.
 */
export class SchedulingWorkflowRecoveryPolicy {
  public assess(params: {
    readonly snapshot: GraphStateSnapshot<SchedulingAgentState> | null;
    readonly conversationId: string;
    readonly resumePayload?: unknown;
    readonly expectExistingCheckpoint?: boolean;
    readonly allowInterruptedWithoutResume?: boolean;
  }): WorkflowRecoveryAssessment {
    const {
      snapshot,
      conversationId,
      resumePayload,
      expectExistingCheckpoint,
      allowInterruptedWithoutResume,
    } = params;

    if (!snapshot) {
      if (resumePayload !== undefined || expectExistingCheckpoint) {
        throw new GraphCheckpointException(
          `Checkpoint unavailable for conversation '${conversationId}'. Cannot fabricate or resume missing workflow state.`,
        );
      }
      return {
        status: 'NO_CHECKPOINT',
        action: 'START_FRESH',
        validatedState: null,
      };
    }

    const validatedState = this.validateSnapshotState(snapshot.values, conversationId);

    // Interrupted checkpoint handling
    if (snapshot.isInterrupted) {
      if (validatedState.phase === 'COMPLETED' || validatedState.phase === 'FAILED') {
        throw new GraphCheckpointIncompatibleException(
          `Persisted checkpoint for conversation '${conversationId}' has an active interrupt in terminal phase '${validatedState.phase}'.`,
        );
      }
      if (resumePayload === undefined && !allowInterruptedWithoutResume) {
        throw new InvalidGraphLifecycleTransitionException(
          `Conversation '${conversationId}' has an interrupted workflow awaiting resumePayload.`,
        );
      }
      return {
        status: 'INTERRUPTED_RESUMABLE',
        action: 'RESUME_INTERRUPT',
        validatedState,
      };
    }

    // Phase claims INTERRUPTED without an actual LangGraph interrupt task
    if (validatedState.phase === 'INTERRUPTED') {
      throw new GraphCheckpointIncompatibleException(
        `Persisted checkpoint for conversation '${conversationId}' is in INTERRUPTED phase without a recoverable LangGraph interrupt.`,
      );
    }

    // Any non-interrupted state cannot be resumed
    if (resumePayload !== undefined) {
      throw new InvalidGraphLifecycleTransitionException(
        `Cannot resume non-interrupted workflow in phase '${validatedState.phase}'.`,
      );
    }

    if (
      validatedState.phase === 'COMPLETED' &&
      !(
        validatedState.intent === 'CHECK_AVAILABILITY' &&
        validatedState.validatedState.availabilityResult !== null
      )
    ) {
      return {
        status: 'TERMINAL_COMPLETED',
        action: 'RESET_TERMINAL',
        validatedState,
      };
    }

    if (validatedState.phase === 'FAILED') {
      return {
        status: 'TERMINAL_FAILED',
        action: 'RESET_TERMINAL',
        validatedState,
      };
    }

    // Graph crashed/stopped mid-execution with pending nodes and no interrupt
    if (snapshot.next.length > 0) {
      return {
        status: 'INCOMPLETE_CRASHED',
        action: 'RESET_TERMINAL',
        validatedState,
      };
    }

    return {
      status: 'ACTIVE_CONTINUABLE',
      action: 'CONTINUE_ACTIVE',
      validatedState,
    };
  }

  private validateSnapshotState(
    rawValues: unknown,
    expectedConversationId: string,
  ): SchedulingAgentState {
    if (!rawValues || typeof rawValues !== 'object') {
      throw new GraphCheckpointIncompatibleException(
        `Persisted checkpoint for conversation '${expectedConversationId}' is empty or malformed.`,
      );
    }

    const record = rawValues as Record<string, unknown>;
    const metadata = record['metadata'];
    const rawVersion =
      metadata && typeof metadata === 'object'
        ? (metadata as Record<string, unknown>)['stateSchemaVersion']
        : undefined;

    if (rawVersion !== SCHEDULING_AGENT_STATE_VERSION) {
      throw new GraphCheckpointIncompatibleException(
        `Unsupported scheduling state schema version '${String(rawVersion)}' (expected ${SCHEDULING_AGENT_STATE_VERSION}).`,
      );
    }

    let validated: SchedulingAgentState;
    try {
      validated = validateSchedulingAgentState(rawValues);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Schema validation failed.';
      throw new GraphCheckpointIncompatibleException(
        `Persisted scheduling checkpoint state failed validation: ${reason}`,
      );
    }

    if (validated.conversationRef.conversationId !== expectedConversationId) {
      throw new GraphCheckpointIncompatibleException(
        `Persisted checkpoint conversationRef does not match authorized conversation '${expectedConversationId}'.`,
      );
    }

    return validated;
  }
}
