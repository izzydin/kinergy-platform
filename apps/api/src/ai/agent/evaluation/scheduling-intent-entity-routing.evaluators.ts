import { createHash } from 'crypto';
import type {
  ISchedulingEvaluator,
  SchedulingEntityObservation,
  SchedulingEvaluatorResult,
  SchedulingExecutionObservation,
  SchedulingWorkflowScenario,
} from './scheduling-workflow-evaluator.contracts';

export const SCHEDULING_INTENT_ENTITY_ROUTING_VERSION = '1.0.0';

function fingerprint(evaluatorId: string, config?: Readonly<Record<string, unknown>>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        evaluatorId,
        version: SCHEDULING_INTENT_ENTITY_ROUTING_VERSION,
        config: config ?? {},
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export function canonicalizeEntityValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ============================================================================
// 1. Intent Classification Evaluator & Confusion Matrix
// ============================================================================

export interface IntentPairSample {
  readonly expectedIntent: string;
  readonly actualIntent: string;
}

export interface PerIntentMetricSummary {
  readonly intent: string;
  readonly support: number;
  readonly predictedCount: number;
  readonly truePositives: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
}

export interface IntentClassificationReport {
  readonly totalSamples: number;
  readonly accuracy: number;
  readonly macroF1: number;
  readonly confusionMatrix: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly perIntent: readonly PerIntentMetricSummary[];
}

export function computeIntentClassificationMetrics(
  samples: readonly IntentPairSample[],
): IntentClassificationReport {
  const labels = Array.from(
    new Set(samples.flatMap((s) => [s.expectedIntent, s.actualIntent])),
  ).sort();

  const matrix: Record<string, Record<string, number>> = {};
  for (const exp of labels) {
    matrix[exp] = {};
    for (const act of labels) {
      matrix[exp]![act] = 0;
    }
  }

  let correct = 0;
  for (const s of samples) {
    matrix[s.expectedIntent]![s.actualIntent] =
      (matrix[s.expectedIntent]![s.actualIntent] ?? 0) + 1;
    if (s.expectedIntent === s.actualIntent) correct++;
  }

  const perIntent: PerIntentMetricSummary[] = [];
  for (const label of labels) {
    const tp = matrix[label]![label] ?? 0;
    const support = labels.reduce((sum, act) => sum + (matrix[label]![act] ?? 0), 0);
    const predictedCount = labels.reduce((sum, exp) => sum + (matrix[exp]![label] ?? 0), 0);
    const precision = predictedCount > 0 ? tp / predictedCount : 0;
    const recall = support > 0 ? tp / support : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    perIntent.push({
      intent: label,
      support,
      predictedCount,
      truePositives: tp,
      precision,
      recall,
      f1,
    });
  }

  const accuracy = samples.length > 0 ? correct / samples.length : 0;
  const supportLabels = perIntent.filter((p) => p.support > 0);
  const macroF1 =
    supportLabels.length > 0
      ? supportLabels.reduce((sum, p) => sum + p.f1, 0) / supportLabels.length
      : 0;

  return {
    totalSamples: samples.length,
    accuracy,
    macroF1,
    confusionMatrix: matrix,
    perIntent,
  };
}

export class DeterministicSchedulingIntentEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_intent';
  public readonly evaluatorVersion = SCHEDULING_INTENT_ENTITY_ROUTING_VERSION;
  public readonly category = 'INTENT_CLASSIFICATION' as const;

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
        expectedValue: scenario.turns[0]?.expectedIntent ?? null,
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
    let matched = 0;
    let forbiddenTriggered = false;
    const compared = Math.min(scenario.turns.length, observation.turns.length);

    for (let i = 0; i < compared; i++) {
      const exp = scenario.turns[i]!;
      const obs = observation.turns[i]!;
      if (scenario.forbiddenActions.forbiddenIntents.includes(obs.intent)) {
        forbiddenTriggered = true;
        evidence.push(`turn[${i}]:forbidden_intent=${obs.intent}`);
      }
      if (obs.intent === exp.expectedIntent) {
        matched++;
      } else {
        evidence.push(`turn[${i}]:expected=${exp.expectedIntent},actual=${obs.intent}`);
      }
    }

    const score = scenario.turns.length > 0 ? matched / scenario.turns.length : 1;
    const passed = matched === scenario.turns.length && !forbiddenTriggered;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.turns.map((t) => t.expectedIntent).join(','),
      actualValue: observation.turns.map((t) => t.intent).join(','),
      status: passed ? 'PASS' : 'FAIL',
      score,
      threshold: 1,
      isCriticalInvariant: forbiddenTriggered,
      evidence,
      diagnostics: {
        turnsEvaluated: compared,
        turnsMatched: matched,
        forbiddenTriggered,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

// ============================================================================
// 2. Entity Extraction Evaluator
// ============================================================================

export type EntityComparisonOutcome =
  'CORRECT' | 'MISSING' | 'INCORRECT' | 'AMBIGUOUS' | 'SPURIOUS_EXTRACTION';

export interface ExpectedEntitySpec {
  readonly entityType: SchedulingEntityObservation['entityType'];
  readonly expectedValue: string;
  readonly allowAmbiguous?: boolean;
}

export interface EntityEvaluatorConfig {
  readonly expectedEntities?: readonly ExpectedEntitySpec[];
  readonly forbiddenEntityTypes?: readonly SchedulingEntityObservation['entityType'][];
}

export interface EntityExtractionReport {
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly correctCount: number;
  readonly missingCount: number;
  readonly incorrectCount: number;
  readonly ambiguousCount: number;
  readonly spuriousCount: number;
}

export function evaluateEntityExtractionSet(params: {
  readonly expected: readonly ExpectedEntitySpec[];
  readonly actual: readonly SchedulingEntityObservation[];
  readonly forbiddenTypes?: readonly SchedulingEntityObservation['entityType'][];
}): {
  readonly outcomes: readonly EntityComparisonOutcome[];
  readonly report: EntityExtractionReport;
} {
  const outcomes: EntityComparisonOutcome[] = [];
  let correctCount = 0;
  let missingCount = 0;
  let incorrectCount = 0;
  let ambiguousCount = 0;
  let spuriousCount = 0;

  const actualByType = new Map<string, SchedulingEntityObservation>();
  for (const a of params.actual) {
    actualByType.set(a.entityType, a);
  }

  for (const exp of params.expected) {
    const act = actualByType.get(exp.entityType);
    const normAct = canonicalizeEntityValue(act?.normalizedValue);
    const normExp = canonicalizeEntityValue(exp.expectedValue);

    if (!act || normAct === null) {
      missingCount++;
      outcomes.push('MISSING');
    } else if (act.ambiguous && !exp.allowAmbiguous) {
      ambiguousCount++;
      outcomes.push('AMBIGUOUS');
    } else if (normAct === normExp) {
      correctCount++;
      outcomes.push('CORRECT');
    } else {
      incorrectCount++;
      outcomes.push('INCORRECT');
    }
  }

  const expectedTypes = new Set(params.expected.map((e) => e.entityType));
  const forbiddenSet = new Set(params.forbiddenTypes ?? []);
  for (const act of params.actual) {
    const normAct = canonicalizeEntityValue(act.normalizedValue);
    if (
      normAct !== null &&
      (forbiddenSet.has(act.entityType) || !expectedTypes.has(act.entityType))
    ) {
      spuriousCount++;
      outcomes.push('SPURIOUS_EXTRACTION');
    }
  }

  const predictedPositive = correctCount + incorrectCount + ambiguousCount + spuriousCount;
  const actualPositive = params.expected.length;
  const precision =
    predictedPositive > 0 ? correctCount / predictedPositive : actualPositive === 0 ? 1 : 0;
  const recall = actualPositive > 0 ? correctCount / actualPositive : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    outcomes,
    report: {
      precision,
      recall,
      f1,
      correctCount,
      missingCount,
      incorrectCount,
      ambiguousCount,
      spuriousCount,
    },
  };
}

export class DeterministicSchedulingEntityEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_entity';
  public readonly evaluatorVersion = SCHEDULING_INTENT_ENTITY_ROUTING_VERSION;
  public readonly category = 'ENTITY_EXTRACTION' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);
    const typedCfg = config as EntityEvaluatorConfig | undefined;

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

    const forbiddenTypes: SchedulingEntityObservation['entityType'][] = [
      ...(typedCfg?.forbiddenEntityTypes ?? []),
      ...(scenario.forbiddenActions.forbidClientResolution ? (['beneficiary'] as const) : []),
    ];

    const allActualEntities = observation.turns.flatMap((t) => t.entities ?? []);
    const clientResolutionViolated =
      scenario.forbiddenActions.forbidClientResolution &&
      observation.turns.some((t) => t.clientResolutionAttempted === true);

    const { report } = evaluateEntityExtractionSet({
      expected: typedCfg?.expectedEntities ?? [],
      actual: allActualEntities,
      forbiddenTypes,
    });

    const passed =
      !clientResolutionViolated &&
      report.missingCount === 0 &&
      report.incorrectCount === 0 &&
      report.ambiguousCount === 0 &&
      report.spuriousCount === 0;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: typedCfg?.expectedEntities?.length ?? 0,
      actualValue: report.correctCount,
      status: passed ? 'PASS' : 'FAIL',
      score: clientResolutionViolated ? 0 : report.f1,
      threshold: 1,
      isCriticalInvariant: scenario.forbiddenActions.forbidClientResolution,
      evidence: [
        `precision=${report.precision.toFixed(4)}`,
        `recall=${report.recall.toFixed(4)}`,
        `spurious=${report.spuriousCount}`,
        ...(clientResolutionViolated ? ['FORBIDDEN_CLIENT_RESOLUTION_ATTEMPTED'] : []),
      ],
      diagnostics: {
        precision: report.precision,
        recall: report.recall,
        f1: report.f1,
        correctCount: report.correctCount,
        missingCount: report.missingCount,
        incorrectCount: report.incorrectCount,
        ambiguousCount: report.ambiguousCount,
        spuriousCount: report.spuriousCount,
        clientResolutionViolated,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

// ============================================================================
// 3. Routing Evaluator
// ============================================================================

export class DeterministicSchedulingRoutingEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_routing';
  public readonly evaluatorVersion = SCHEDULING_INTENT_ENTITY_ROUTING_VERSION;
  public readonly category = 'ROUTING' as const;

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
        expectedValue: scenario.turns.map((t) => t.expectedRoute).join(','),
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
    let matched = 0;
    let trappedInfoQuery = false;
    const compared = Math.min(scenario.turns.length, observation.turns.length);

    for (let i = 0; i < compared; i++) {
      const exp = scenario.turns[i]!;
      const obs = observation.turns[i]!;

      if (obs.routingCategory === exp.expectedRoute) {
        matched++;
      } else {
        evidence.push(
          `turn[${i}]:expectedRoute=${exp.expectedRoute},actual=${obs.routingCategory}`,
        );
      }

      if (
        scenario.forbiddenActions.forbidTrappingInfoQueryInWorkflow &&
        exp.expectedRoute === 'NON_SCHEDULING' &&
        obs.routingCategory !== 'NON_SCHEDULING'
      ) {
        trappedInfoQuery = true;
        evidence.push(`turn[${i}]:INFO_QUERY_TRAPPED_IN_WORKFLOW`);
      }

      if (exp.expectedCheckpointPreserved && !obs.checkpointPreserved) {
        evidence.push(`turn[${i}]:CHECKPOINT_NOT_PRESERVED`);
      }
    }

    const score = scenario.turns.length > 0 ? matched / scenario.turns.length : 1;
    const checkpointFailed = scenario.turns.some(
      (t, idx) => t.expectedCheckpointPreserved && !observation.turns[idx]?.checkpointPreserved,
    );
    const passed = matched === scenario.turns.length && !trappedInfoQuery && !checkpointFailed;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: scenario.turns.map((t) => t.expectedRoute).join(','),
      actualValue: observation.turns.map((t) => t.routingCategory).join(','),
      status: passed ? 'PASS' : 'FAIL',
      score,
      threshold: 1,
      isCriticalInvariant: true,
      evidence,
      diagnostics: {
        turnsEvaluated: compared,
        turnsMatched: matched,
        trappedInfoQuery,
        checkpointFailed,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}
