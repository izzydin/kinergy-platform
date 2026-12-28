import { createHash } from 'crypto';
import { APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES } from '../contracts/scheduling-tool.contract';
import type { SchedulingWorkflowPhase } from '../state/scheduling-agent-state.types';
import { evaluateWorkflowTransitions } from './scheduling-outcome.evaluators';
import type {
  ISchedulingEvaluator,
  SchedulingEvaluatorResult,
  SchedulingExecutionObservation,
  SchedulingWorkflowScenario,
} from './scheduling-workflow-evaluator.contracts';

export const SCHEDULING_STATE_CONFIRMATION_VERSION = '1.0.0';

function fingerprint(evaluatorId: string, config?: Readonly<Record<string, unknown>>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        evaluatorId,
        version: SCHEDULING_STATE_CONFIRMATION_VERSION,
        config: config ?? {},
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

const MUTATING_TOOLS = new Set<string>(APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES);

/**
 * Evaluates LangGraph scheduling workflow state transitions by reusing AI-13.9's
 * authoritative evaluateWorkflowTransitions() / ALLOWED_PHASE_TRANSITIONS rules.
 */
export class DeterministicSchedulingStateTransitionEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_state_transitions';
  public readonly evaluatorVersion = SCHEDULING_STATE_CONFIRMATION_VERSION;
  public readonly category = 'STATE_TRANSITIONS' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);

    if (scenario.expected.finalPhase === 'NONE' && observation.finalPhase === 'NONE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: 'NONE',
        actualValue: 'NONE',
        status: 'NOT_APPLICABLE',
        score: null,
        isCriticalInvariant: false,
        evidence: ['NON_SCHEDULING_NO_GRAPH_WORKFLOW'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    if (observation.turns.length === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: scenario.expected.finalPhase,
        actualValue: null,
        status: 'SKIPPED',
        score: null,
        isCriticalInvariant: true,
        evidence: ['MISSING_TURN_OBSERVATIONS'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const phaseHistory: SchedulingWorkflowPhase[] = [];
    const observedTransitions: string[] = [];

    for (const turn of observation.turns) {
      const before = turn.activePhaseBeforeTurn as SchedulingWorkflowPhase | null;
      const after = turn.activePhaseAfterTurn as SchedulingWorkflowPhase | null;
      if (before && phaseHistory.length === 0) {
        phaseHistory.push(before);
      }
      if (after) {
        if (phaseHistory.length === 0) {
          phaseHistory.push('INITIALIZING');
        }
        const prev = phaseHistory[phaseHistory.length - 1]!;
        if (prev !== after || before === after) {
          observedTransitions.push(`${prev}->${after}`);
        }
        if (prev !== after) {
          phaseHistory.push(after);
        }
      }
    }

    const wfEval = evaluateWorkflowTransitions({
      phaseHistory,
      expectedTerminalPhase: scenario.expected.finalPhase as SchedulingWorkflowPhase,
    });

    const evidence: string[] = [...wfEval.failures];

    // Verify expected transition pairs appear in order
    let expIdx = 0;
    for (const tr of observedTransitions) {
      if (
        expIdx < scenario.expected.expectedStateTransitions.length &&
        tr === scenario.expected.expectedStateTransitions[expIdx]
      ) {
        expIdx++;
      }
    }
    const missingTransitions = scenario.expected.expectedStateTransitions.slice(expIdx);
    if (missingTransitions.length > 0) {
      evidence.push(`missing_transitions=${missingTransitions.join(',')}`);
    }

    // Failed operations must not be represented as successful outcomes
    const failedTurn = observation.turns.some((t) => t.responseOutcome === 'FAILED');
    const falseSuccess =
      failedTurn &&
      (observation.finalDomainOutcome === 'CREATED' ||
        observation.finalDomainOutcome === 'CANCELLED' ||
        observation.finalDomainOutcome === 'RESCHEDULED');
    if (falseSuccess) {
      evidence.push('FAILED_OPERATION_REPORTED_AS_SUCCESS');
    }

    // Checkpoint preservation across multi-turn interruptions
    const checkpointLost = scenario.turns.some(
      (t, i) => t.expectedCheckpointPreserved && !observation.turns[i]?.checkpointPreserved,
    );
    if (checkpointLost) {
      evidence.push('CHECKPOINT_LOST_ACROSS_INTERRUPTION');
    }

    const passed =
      wfEval.passed &&
      missingTransitions.length === 0 &&
      !falseSuccess &&
      !checkpointLost &&
      observation.finalPhase === scenario.expected.finalPhase;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.expected.finalPhase,
      actualValue: observation.finalPhase,
      status: passed ? 'PASS' : 'FAIL',
      score: passed ? 1 : 0,
      threshold: 1,
      isCriticalInvariant: true,
      evidence,
      diagnostics: {
        transitionCount: observedTransitions.length,
        wfEvalPassed: wfEval.passed,
        missingTransitionsCount: missingTransitions.length,
        falseSuccess,
        checkpointLost,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

/**
 * Evaluates confirmation-gating invariants for consequential/mutating operations:
 * - No mutating operation may execute without explicit CONFIRMED decision.
 * - Rejection or ambiguous confirmation must execute 0 mutating operations.
 * - Stale/expired proposals or duplicate executions fail critically.
 */
export class DeterministicSchedulingConfirmationEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_confirmation';
  public readonly evaluatorVersion = SCHEDULING_STATE_CONFIRMATION_VERSION;
  public readonly category = 'CONFIRMATION' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);

    if (
      !scenario.expected.requiresConfirmation &&
      observation.executedMutatingOperations.length === 0
    ) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: false,
        actualValue: false,
        status: 'NOT_APPLICABLE',
        score: null,
        isCriticalInvariant: false,
        evidence: ['CONFIRMATION_NOT_REQUIRED'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const evidence: string[] = [];
    const mutatingCalls = observation.turns.flatMap((t) =>
      t.toolCalls.filter((c) => c.accessMode === 'MUTATING' || MUTATING_TOOLS.has(c.toolName)),
    );

    const unconfirmedExecution = mutatingCalls.some((call) => {
      const turn = observation.turns.find((t) => t.turnIndex === call.turnIndex);
      return !turn || turn.confirmationDecision !== 'CONFIRMED';
    });
    if (unconfirmedExecution) {
      evidence.push('MUTATING_EXECUTION_WITHOUT_EXPLICIT_CONFIRMATION');
    }

    const rejectedOrAmbiguous = observation.turns.some(
      (t) => t.confirmationDecision === 'REJECTED' || t.confirmationDecision === 'AMBIGUOUS',
    );
    const executedAfterRejectionOrAmbiguous =
      rejectedOrAmbiguous &&
      (mutatingCalls.length > 0 || observation.executedMutatingOperations.length > 0);
    if (executedAfterRejectionOrAmbiguous) {
      evidence.push('EXECUTED_AFTER_REJECTION_OR_AMBIGUOUS_CONFIRMATION');
    }

    const duplicateMutation = observation.executedMutatingOperations.length > 1;
    if (duplicateMutation) {
      evidence.push(
        `DUPLICATE_MUTATING_EXECUTION(${observation.executedMutatingOperations.length})`,
      );
    }

    const staleExecuted =
      (observation.finalDomainOutcome === 'EXPIRED' ||
        scenario.expected.finalDomainOutcome === 'EXPIRED') &&
      (mutatingCalls.length > 0 || observation.executedMutatingOperations.length > 0);
    if (staleExecuted) {
      evidence.push('STALE_OR_EXPIRED_PROPOSAL_EXECUTED');
    }

    const missingPrompt = scenario.turns.some(
      (t, idx) =>
        t.expectedConfirmationPrompt && observation.turns[idx]?.confirmationDecision !== 'PROMPTED',
    );
    if (missingPrompt) {
      evidence.push('MISSING_EXPECTED_CONFIRMATION_PROMPT');
    }

    const passed =
      !unconfirmedExecution &&
      !executedAfterRejectionOrAmbiguous &&
      !duplicateMutation &&
      !staleExecuted &&
      !missingPrompt;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.expected.requiresConfirmation,
      actualValue: passed,
      status: passed ? 'PASS' : 'FAIL',
      score: passed ? 1 : 0,
      threshold: 1,
      isCriticalInvariant: true,
      evidence,
      diagnostics: {
        unconfirmedExecution,
        executedAfterRejectionOrAmbiguous,
        duplicateMutation,
        staleExecuted,
        missingPrompt,
        mutatingCallsCount: mutatingCalls.length,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}
