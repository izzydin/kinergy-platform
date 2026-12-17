import { Annotation } from '@langchain/langgraph';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  SchedulingConversationRef,
  SchedulingErrorState,
  SchedulingExecutionMetadata,
  SchedulingIntent,
  SchedulingWorkflowPhase,
  UntrustedSchedulingExtraction,
  ValidatedSchedulingWorkingState,
  createEmptyUntrustedExtraction,
  createEmptyValidatedWorkingState,
} from './scheduling-agent-state.types';

function replaceReducer<T>(_prev: T, next: T): T {
  return next;
}

/**
 * LangGraph Annotation.Root for the Kynergy kinesiology scheduling agent.
 * Uses deterministic replace-by-default reducers so stale values never accumulate
 * and null explicitly clears fields.
 */
export const SchedulingAgentAnnotation = Annotation.Root({
  phase: Annotation<SchedulingWorkflowPhase>({
    reducer: replaceReducer,
    default: () => 'INITIALIZING',
  }),
  intent: Annotation<SchedulingIntent>({
    reducer: replaceReducer,
    default: () => 'UNKNOWN',
  }),
  conversationRef: Annotation<SchedulingConversationRef>({
    reducer: replaceReducer,
    default: () => ({
      conversationId: '',
      lastTurnId: null,
      lastUserMessageId: null,
    }),
  }),
  untrustedExtraction: Annotation<UntrustedSchedulingExtraction>({
    reducer: (prev, next) => ({
      ...prev,
      ...next,
    }),
    default: createEmptyUntrustedExtraction,
  }),
  validatedState: Annotation<ValidatedSchedulingWorkingState>({
    reducer: (prev, next) => ({
      ...prev,
      ...next,
    }),
    default: createEmptyValidatedWorkingState,
  }),
  metadata: Annotation<SchedulingExecutionMetadata>({
    reducer: (prev, next) => ({
      ...prev,
      ...next,
      stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
    }),
    default: () => ({
      stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
      workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
      correlationId: null,
      updatedAtIso: null,
    }),
  }),
  error: Annotation<SchedulingErrorState | null>({
    reducer: replaceReducer,
    default: () => null,
  }),
});

export type SchedulingAgentGraphState = typeof SchedulingAgentAnnotation.State;
export type SchedulingAgentGraphUpdate = typeof SchedulingAgentAnnotation.Update;
