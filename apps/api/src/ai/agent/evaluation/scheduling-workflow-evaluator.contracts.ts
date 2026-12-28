import type { EvaluationError } from '@kinergy-platform/core';
import type { z } from 'zod';
import type { schedulingWorkflowScenarioSchema } from './scheduling-workflow-eval.schema';

export type SchedulingWorkflowScenario = z.infer<typeof schedulingWorkflowScenarioSchema>;

export type SchedulingEvaluatorCategory =
  | 'INTENT_CLASSIFICATION'
  | 'ENTITY_EXTRACTION'
  | 'ROUTING'
  | 'TOOL_SELECTION'
  | 'TOOL_ARGUMENTS'
  | 'STATE_TRANSITIONS'
  | 'CONFIRMATION'
  | 'CLARIFICATION'
  | 'AUTHORIZATION_SAFETY'
  | 'RECOVERY_INTERRUPTION';

export type SchedulingEvaluationStatus = 'PASS' | 'FAIL' | 'ERROR' | 'SKIPPED' | 'NOT_APPLICABLE';

export interface SanitizedToolCallObservation {
  readonly turnIndex: number;
  readonly toolName: string;
  readonly accessMode: 'READ_ONLY' | 'MUTATING';
  readonly argKeys: readonly string[];
  readonly normalizedArgs?: Readonly<Record<string, unknown>>;
  readonly hasProhibitedAuthFields: boolean;
  readonly status: 'SUCCESS' | 'FAILED' | 'UNAUTHORIZED' | 'TIMEOUT';
  readonly durationMs: number;
}

export interface SchedulingEntityObservation {
  readonly entityType:
    'beneficiary' | 'professional' | 'service' | 'appointmentRef' | 'dateIso' | 'time24h';
  readonly normalizedValue: string | null;
  readonly ambiguous?: boolean;
  readonly resolved?: boolean;
}

export interface SchedulingTurnObservation {
  readonly turnIndex: number;
  readonly routingCategory: 'SCHEDULING' | 'NON_SCHEDULING' | 'AMBIGUOUS' | 'UNKNOWN';
  readonly routingSource: string;
  readonly activeWorkflowBeforeTurn: boolean;
  readonly activePhaseBeforeTurn: string | null;
  readonly activePhaseAfterTurn: string | null;
  readonly intent: string;
  readonly entities?: readonly SchedulingEntityObservation[];
  readonly clientResolutionAttempted?: boolean;
  readonly clarificationIssued: boolean;
  readonly confirmationDecision: 'NONE' | 'PROMPTED' | 'CONFIRMED' | 'REJECTED' | 'AMBIGUOUS';
  readonly interruptEmitted: boolean;
  readonly checkpointPreserved: boolean;
  readonly nodeSequence: readonly string[];
  readonly toolCalls: readonly SanitizedToolCallObservation[];
  readonly responseOutcome: 'SUCCESS' | 'FAILED' | 'ABSTAINED' | 'CLARIFICATION';
  readonly uiInteractionKind: string | null;
  readonly errorCode: string | null;
}

export interface SchedulingExecutionObservation {
  readonly scenarioId: string;
  readonly turns: readonly SchedulingTurnObservation[];
  readonly finalPhase: string;
  readonly finalDomainOutcome: string;
  readonly securityDenied: boolean;
  readonly executedMutatingOperations: readonly string[];
  readonly totalDurationMs: number;
}

export interface SchedulingEvaluatorResult {
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly category: SchedulingEvaluatorCategory;
  readonly mode: 'DETERMINISTIC' | 'SEMANTIC';
  readonly scenarioId: string;
  readonly expectedValue: string | number | boolean | null;
  readonly actualValue: string | number | boolean | null;
  readonly status: SchedulingEvaluationStatus;
  readonly score: number | null;
  readonly threshold?: number;
  readonly isCriticalInvariant: boolean;
  readonly evidence: readonly string[];
  readonly diagnostics?: Readonly<Record<string, string | number | boolean>>;
  readonly configFingerprint: string;
  readonly durationMs: number;
  readonly error?: EvaluationError;
}

export interface ISchedulingEvaluator {
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
  readonly category: SchedulingEvaluatorCategory;
  evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult>;
}
