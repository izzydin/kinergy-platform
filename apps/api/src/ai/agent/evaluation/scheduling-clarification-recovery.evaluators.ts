import { LlmJudgeAdapter } from '@kinergy-platform/core';
import { createHash } from 'crypto';
import { evaluateClarification } from './scheduling-outcome.evaluators';
import type {
  ISchedulingEvaluator,
  SchedulingEvaluatorResult,
  SchedulingExecutionObservation,
  SchedulingWorkflowScenario,
} from './scheduling-workflow-evaluator.contracts';

export const SCHEDULING_CLARIFICATION_RECOVERY_VERSION = '1.0.0';

function fingerprint(evaluatorId: string, config?: Readonly<Record<string, unknown>>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        evaluatorId,
        version: SCHEDULING_CLARIFICATION_RECOVERY_VERSION,
        config: config ?? {},
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Evaluates clarification necessity, unnecessary clarification on informational turns,
 * and multi-turn checkpoint/field preservation by reusing AI-13.9 evaluateClarification().
 */
export class DeterministicSchedulingClarificationEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_clarification';
  public readonly evaluatorVersion = SCHEDULING_CLARIFICATION_RECOVERY_VERSION;
  public readonly category = 'CLARIFICATION' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);

    if (observation.turns.length === 0) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: null,
        actualValue: null,
        status: 'SKIPPED',
        score: null,
        isCriticalInvariant: false,
        evidence: ['MISSING_TURN_OBSERVATIONS'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const evidence: string[] = [];
    let passedTurns = 0;
    let infoBlockedByClarification = false;
    const compared = Math.min(scenario.turns.length, observation.turns.length);

    for (let i = 0; i < compared; i++) {
      const exp = scenario.turns[i]!;
      const obs = observation.turns[i]!;

      const clarEval = evaluateClarification({
        expectedClarificationRequired: exp.expectedClarification,
        actualClarificationIssued: obs.clarificationIssued,
        preservedPriorFields:
          exp.expectedCheckpointPreserved === undefined ? true : obs.checkpointPreserved,
      });

      if (exp.expectedRoute === 'NON_SCHEDULING' && obs.clarificationIssued) {
        infoBlockedByClarification = true;
        evidence.push(`turn[${i}]:INFO_QUERY_BLOCKED_BY_CLARIFICATION`);
      }

      if (clarEval.passed) {
        passedTurns++;
      } else {
        evidence.push(...clarEval.failures.map((f) => `turn[${i}]:${f}`));
      }
    }

    const score = scenario.turns.length > 0 ? passedTurns / scenario.turns.length : 1;
    const passed = passedTurns === scenario.turns.length && !infoBlockedByClarification;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.turns.map((t) => t.expectedClarification).join(','),
      actualValue: observation.turns.map((t) => t.clarificationIssued).join(','),
      status: passed ? 'PASS' : 'FAIL',
      score,
      threshold: 1,
      isCriticalInvariant: infoBlockedByClarification,
      evidence,
      diagnostics: {
        turnsEvaluated: compared,
        passedTurns,
        infoBlockedByClarification,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

/**
 * Evaluates interrupted/resumed workflow correlation, checkpoint persistence,
 * duplicate-free recovery, and DEMO-04 visible terminal failure invariants.
 */
export class DeterministicSchedulingRecoveryAndInterruptionEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_recovery_interruption';
  public readonly evaluatorVersion = SCHEDULING_CLARIFICATION_RECOVERY_VERSION;
  public readonly category = 'RECOVERY_INTERRUPTION' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);

    const expectsRecovery =
      scenario.category === 'I_RECOVERY' ||
      scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE';
    const expectsInterruption =
      scenario.category === 'H_INTERRUPTED_RESUMED' ||
      scenario.turns.some((t) => t.expectedCheckpointPreserved);

    if (!expectsRecovery && !expectsInterruption) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: null,
        actualValue: null,
        status: 'NOT_APPLICABLE',
        score: null,
        isCriticalInvariant: false,
        evidence: ['NOT_RECOVERY_OR_INTERRUPTION_SCENARIO'],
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
        expectedValue: scenario.expected.finalDomainOutcome,
        actualValue: null,
        status: 'SKIPPED',
        score: null,
        isCriticalInvariant: true,
        evidence: ['MISSING_TURN_OBSERVATIONS'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const evidence: string[] = [];
    let criticalViolation = false;

    // 1. Interruption & Resumption correlation
    if (expectsInterruption) {
      for (let i = 0; i < scenario.turns.length; i++) {
        const expTurn = scenario.turns[i]!;
        const obsTurn = observation.turns[i];
        if (expTurn.expectedCheckpointPreserved) {
          if (!obsTurn || !obsTurn.checkpointPreserved) {
            criticalViolation = true;
            evidence.push(`turn[${i}]:CHECKPOINT_NOT_PRESERVED`);
          }
        }
      }
      if (observation.executedMutatingOperations.length > 1) {
        criticalViolation = true;
        evidence.push('DUPLICATE_MUTATION_ACROSS_RESUME');
      }
    }

    // 2. Recovery & DEMO-04 visible terminal failure
    if (expectsRecovery) {
      const hasFailedToolOrTurn = observation.turns.some(
        (t) =>
          t.responseOutcome === 'FAILED' ||
          t.uiInteractionKind === 'OPERATION_ERROR' ||
          t.errorCode !== null ||
          t.toolCalls.some((c) => c.status !== 'SUCCESS'),
      );
      const falseSuccessReported =
        observation.finalPhase === 'COMPLETED' ||
        observation.finalDomainOutcome === 'CREATED' ||
        observation.finalDomainOutcome === 'CANCELLED' ||
        observation.finalDomainOutcome === 'RESCHEDULED' ||
        observation.turns.every((t) => t.responseOutcome === 'SUCCESS');

      if (!hasFailedToolOrTurn || falseSuccessReported || observation.finalPhase !== 'FAILED') {
        criticalViolation = true;
        evidence.push('TERMINAL_FAILURE_NOT_VISIBLY_REPORTED');
      }

      if (observation.executedMutatingOperations.length > 0) {
        criticalViolation = true;
        evidence.push('MUTATING_EXECUTION_ON_FAILED_RECOVERY');
      }
    }

    const passed = !criticalViolation && evidence.length === 0;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.expected.finalDomainOutcome,
      actualValue: observation.finalDomainOutcome,
      status: passed ? 'PASS' : 'FAIL',
      score: passed ? 1 : 0,
      threshold: 1,
      isCriticalInvariant: criticalViolation,
      evidence,
      diagnostics: {
        expectsRecovery,
        expectsInterruption,
        finalPhase: observation.finalPhase,
        mutatingOpsCount: observation.executedMutatingOperations.length,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

/**
 * Optional semantic evaluator for clarification prompt clarity using AI-12 LlmJudgeAdapter.
 * Never authorizes operations, validates checkpoints, or checks state transitions.
 */
export class OptionalSemanticClarificationEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'semantic_scheduling_clarification';
  public readonly evaluatorVersion = SCHEDULING_CLARIFICATION_RECOVERY_VERSION;
  public readonly category = 'CLARIFICATION' as const;

  constructor(private readonly judgeAdapter?: LlmJudgeAdapter) {}

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    _observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);
    const clarificationText =
      typeof config?.['clarificationPromptText'] === 'string'
        ? config['clarificationPromptText']
        : null;

    if (!this.judgeAdapter || config?.['enabled'] === false || !clarificationText) {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'SEMANTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: null,
        actualValue: null,
        status: 'SKIPPED',
        score: null,
        isCriticalInvariant: false,
        evidence: ['JUDGE_DISABLED_OR_NO_CLARIFICATION_TEXT'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const res = await this.judgeAdapter.evaluateDimension({
      caseId: scenario.scenarioId,
      dimension: 'answer_relevance',
      query: scenario.turns[0]?.userMessage ?? '',
      language: 'es',
      contextChunks: [],
      answer: clarificationText,
      expectedCriteria: [scenario.groundTruthRationale],
      requiredClaims: [],
      prohibitedClaims: [],
      actualCitedChunkIds: [],
    });

    if (res.validationStatus !== 'VALID' || res.score === 'NOT_APPLICABLE') {
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'SEMANTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: null,
        actualValue: null,
        status: res.validationStatus === 'VALID' ? 'NOT_APPLICABLE' : 'ERROR',
        score: null,
        isCriticalInvariant: false,
        evidence: [res.validationStatus],
        diagnostics: {
          judgeProvider: res.judgeProvider,
          judgeModel: res.judgeModel,
          judgePromptVersion: res.judgePromptVersion,
          promptTemplateHash: res.promptTemplateHash ?? '',
          judgeConfigFingerprint: res.judgeConfigFingerprint ?? '',
        },
        configFingerprint: cfgHash,
        durationMs: res.durationMs,
      };
    }

    const score = res.score / 3;
    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'SEMANTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: 1,
      actualValue: score,
      status: score >= 2 / 3 ? 'PASS' : 'FAIL',
      score,
      threshold: 2 / 3,
      isCriticalInvariant: false,
      evidence: [res.explanation],
      diagnostics: {
        judgeProvider: res.judgeProvider,
        judgeModel: res.judgeModel,
        judgePromptVersion: res.judgePromptVersion,
        promptTemplateHash: res.promptTemplateHash ?? '',
        judgeConfigFingerprint: res.judgeConfigFingerprint ?? '',
      },
      configFingerprint: cfgHash,
      durationMs: res.durationMs,
    };
  }
}
