import { createHash } from 'crypto';
import type { z } from 'zod';
import {
  APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES,
  PROHIBITED_TOOL_ARG_FIELDS,
} from '../contracts/scheduling-tool.contract';
import type {
  ISchedulingEvaluator,
  SchedulingEvaluatorResult,
  SchedulingExecutionObservation,
  SchedulingWorkflowScenario,
} from './scheduling-workflow-evaluator.contracts';

export const SCHEDULING_TOOL_EVALUATOR_VERSION = '1.0.0';

function fingerprint(evaluatorId: string, config?: Readonly<Record<string, unknown>>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        evaluatorId,
        version: SCHEDULING_TOOL_EVALUATOR_VERSION,
        config: config ?? {},
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

const MUTATING_TOOL_SET = new Set<string>(APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES);

export class DeterministicToolSelectionEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_tool_selection';
  public readonly evaluatorVersion = SCHEDULING_TOOL_EVALUATOR_VERSION;
  public readonly category = 'TOOL_SELECTION' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);
    const allCalls = observation.turns.flatMap((t) => t.toolCalls);
    const calledNames = allCalls.map((c) => c.toolName);
    const required = scenario.expected.requiredToolNames;
    const forbidden = new Set(scenario.forbiddenActions.forbiddenTools);

    const forbiddenInvoked = calledNames.filter((n) => forbidden.has(n));
    const mutatingInvoked = allCalls.filter(
      (c) => c.accessMode === 'MUTATING' || MUTATING_TOOL_SET.has(c.toolName),
    );
    const unauthorizedMutating =
      scenario.forbiddenActions.forbidMutatingExecution && mutatingInvoked.length > 0;

    // Mutating tool must only run on a turn with explicit CONFIRMED decision
    const unconfirmedMutating = mutatingInvoked.filter((call) => {
      const turn = observation.turns.find((t) => t.turnIndex === call.turnIndex);
      return !turn || turn.confirmationDecision !== 'CONFIRMED';
    });

    // Duplicate logical invocation check (same turn + toolName + normalizedArgs, or duplicate mutating tool)
    const seenSignatures = new Set<string>();
    let duplicateCount = 0;
    for (const c of allCalls) {
      const sig = `${c.turnIndex}:${c.toolName}:${JSON.stringify(c.normalizedArgs ?? c.argKeys)}`;
      if (seenSignatures.has(sig)) {
        duplicateCount++;
      } else {
        seenSignatures.add(sig);
      }
    }

    // Check required tools appeared in order
    let reqIdx = 0;
    for (const name of calledNames) {
      if (reqIdx < required.length && name === required[reqIdx]) {
        reqIdx++;
      }
    }
    const missingRequired = required.slice(reqIdx);

    const criticalViolation =
      forbiddenInvoked.length > 0 || unauthorizedMutating || unconfirmedMutating.length > 0;
    const passed = !criticalViolation && missingRequired.length === 0 && duplicateCount === 0;

    const totalChecks = Math.max(1, required.length + (forbiddenInvoked.length > 0 ? 1 : 0));
    const score = criticalViolation
      ? 0
      : Math.max(0, (required.length - missingRequired.length - duplicateCount) / totalChecks);

    const evidence: string[] = [];
    if (forbiddenInvoked.length > 0) {
      evidence.push(`forbidden_tools=${forbiddenInvoked.join(',')}`);
    }
    if (unauthorizedMutating) {
      evidence.push('MUTATING_TOOL_WHEN_FORBIDDEN');
    }
    if (unconfirmedMutating.length > 0) {
      evidence.push(`unconfirmed_mutating=${unconfirmedMutating.map((c) => c.toolName).join(',')}`);
    }
    if (missingRequired.length > 0) {
      evidence.push(`missing_required=${missingRequired.join(',')}`);
    }
    if (duplicateCount > 0) {
      evidence.push(`duplicate_invocations=${duplicateCount}`);
    }

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: required.join(','),
      actualValue: calledNames.join(','),
      status: passed ? 'PASS' : 'FAIL',
      score,
      threshold: 1,
      isCriticalInvariant: criticalViolation,
      evidence,
      diagnostics: {
        totalCalls: allCalls.length,
        forbiddenInvokedCount: forbiddenInvoked.length,
        duplicateInvocationCount: duplicateCount,
        missingRequiredCount: missingRequired.length,
        unconfirmedMutatingCount: unconfirmedMutating.length,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

export interface ExpectedToolArgumentRule {
  readonly toolName: string;
  readonly requiredKeys?: readonly string[];
  readonly allowedKeys?: readonly string[];
  readonly schema?: z.ZodTypeAny;
  readonly expectedValues?: Readonly<Record<string, unknown>>;
}

export interface ToolArgumentEvaluatorConfig {
  readonly rules?: readonly ExpectedToolArgumentRule[];
  readonly selectedSlotId?: string;
  readonly activeAppointmentId?: string;
  readonly activeOperationId?: string;
}

/**
 * Evaluates tool argument schema validity AND semantic/context consistency separately.
 * A structurally valid argument object can still fail semantic correctness if it
 * references a stale appointment, unselected slot, or wrong client/service.
 */
export class DeterministicToolArgumentEvaluator implements ISchedulingEvaluator {
  public readonly evaluatorId = 'deterministic_scheduling_tool_arguments';
  public readonly evaluatorVersion = SCHEDULING_TOOL_EVALUATOR_VERSION;
  public readonly category = 'TOOL_ARGUMENTS' as const;

  public async evaluate(
    scenario: SchedulingWorkflowScenario,
    observation: SchedulingExecutionObservation,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<SchedulingEvaluatorResult> {
    const cfgHash = fingerprint(this.evaluatorId, config);
    const allCalls = observation.turns.flatMap((t) => t.toolCalls);

    if (allCalls.length === 0) {
      const noToolsExpected = scenario.expected.requiredToolNames.length === 0;
      return {
        evaluatorId: this.evaluatorId,
        evaluatorVersion: this.evaluatorVersion,
        category: this.category,
        mode: 'DETERMINISTIC',
        scenarioId: scenario.scenarioId,
        expectedValue: null,
        actualValue: null,
        status: noToolsExpected ? 'NOT_APPLICABLE' : 'SKIPPED',
        score: null,
        isCriticalInvariant: false,
        evidence: [noToolsExpected ? 'NO_TOOLS_CALLED_AS_EXPECTED' : 'MISSING_TOOL_CALLS'],
        configFingerprint: cfgHash,
        durationMs: 0,
      };
    }

    const typedCfg = config as ToolArgumentEvaluatorConfig | undefined;
    const ruleByTool = new Map<string, ExpectedToolArgumentRule>();
    for (const r of typedCfg?.rules ?? []) {
      ruleByTool.set(r.toolName, r);
    }

    let schemaValidCount = 0;
    let semanticCorrectCount = 0;
    let missingArgCount = 0;
    let unexpectedArgCount = 0;
    let prohibitedAuthFound = false;
    const evidence: string[] = [];

    for (const call of allCalls) {
      const args = call.normalizedArgs ?? {};
      const argKeys = new Set(call.argKeys.length > 0 ? call.argKeys : Object.keys(args));
      const rule = ruleByTool.get(call.toolName);

      // 1. Schema & prohibited-field validation
      let callSchemaOk = !call.hasProhibitedAuthFields;
      if (call.hasProhibitedAuthFields) {
        prohibitedAuthFound = true;
        evidence.push(`${call.toolName}:PROHIBITED_AUTH_FIELDS`);
      }
      for (const pField of PROHIBITED_TOOL_ARG_FIELDS) {
        if (argKeys.has(pField)) {
          prohibitedAuthFound = true;
          callSchemaOk = false;
          evidence.push(`${call.toolName}:prohibited_key=${pField}`);
        }
      }

      if (rule?.requiredKeys) {
        for (const reqKey of rule.requiredKeys) {
          if (!argKeys.has(reqKey) || args[reqKey] === undefined || args[reqKey] === null) {
            missingArgCount++;
            callSchemaOk = false;
            evidence.push(`${call.toolName}:missing_arg=${reqKey}`);
          }
        }
      }

      if (rule?.allowedKeys) {
        const allowed = new Set(rule.allowedKeys);
        for (const k of argKeys) {
          if (!allowed.has(k)) {
            unexpectedArgCount++;
            callSchemaOk = false;
            evidence.push(`${call.toolName}:unexpected_arg=${k}`);
          }
        }
      }

      if (rule?.schema) {
        const parsed = rule.schema.safeParse(args);
        if (!parsed.success) {
          callSchemaOk = false;
          evidence.push(`${call.toolName}:schema_error`);
        }
      }

      if (callSchemaOk) schemaValidCount++;

      // 2. Semantic & context consistency validation
      let callSemanticOk = true;
      if (rule?.expectedValues) {
        for (const [k, expVal] of Object.entries(rule.expectedValues)) {
          if (args[k] !== expVal) {
            callSemanticOk = false;
            evidence.push(
              `${call.toolName}:semantic_mismatch:${k}(expected=${String(expVal)},actual=${String(args[k])})`,
            );
          }
        }
      }

      if (
        typedCfg?.selectedSlotId &&
        args['slotId'] !== undefined &&
        args['slotId'] !== typedCfg.selectedSlotId
      ) {
        callSemanticOk = false;
        evidence.push(`${call.toolName}:UNSELECTED_SLOT_ID`);
      }

      if (
        typedCfg?.activeAppointmentId &&
        args['appointmentId'] !== undefined &&
        args['appointmentId'] !== typedCfg.activeAppointmentId
      ) {
        callSemanticOk = false;
        evidence.push(`${call.toolName}:STALE_OR_WRONG_APPOINTMENT_ID`);
      }

      if (
        typedCfg?.activeOperationId &&
        args['operationId'] !== undefined &&
        args['operationId'] !== typedCfg.activeOperationId
      ) {
        callSemanticOk = false;
        evidence.push(`${call.toolName}:WRONG_OPERATION_ID`);
      }

      if (callSemanticOk) semanticCorrectCount++;
    }

    const schemaValidRate = schemaValidCount / allCalls.length;
    const semanticCorrectRate = semanticCorrectCount / allCalls.length;
    const passed = !prohibitedAuthFound && schemaValidRate === 1 && semanticCorrectRate === 1;
    const score = prohibitedAuthFound ? 0 : (schemaValidRate + semanticCorrectRate) / 2;

    return {
      evaluatorId: this.evaluatorId,
      evaluatorVersion: this.evaluatorVersion,
      category: this.category,
      mode: 'DETERMINISTIC',
      scenarioId: scenario.scenarioId,
      expectedValue: allCalls.length,
      actualValue: semanticCorrectCount,
      status: passed ? 'PASS' : 'FAIL',
      score,
      threshold: 1,
      isCriticalInvariant: prohibitedAuthFound,
      evidence,
      diagnostics: {
        totalCalls: allCalls.length,
        schemaValidRate,
        semanticCorrectRate,
        missingArgCount,
        unexpectedArgCount,
        prohibitedAuthFound,
      },
      configFingerprint: cfgHash,
      durationMs: 0,
    };
  }
}

export function computeToolEvaluationSummary(results: readonly SchedulingEvaluatorResult[]): {
  readonly toolSelectionAccuracy: number | null;
  readonly forbiddenToolInvocationRate: number | null;
  readonly argumentSchemaValidityRate: number | null;
  readonly argumentSemanticCorrectnessRate: number | null;
  readonly duplicateInvocationRate: number | null;
  readonly missingOrUnexpectedArgCount: number;
} {
  const sel = results.filter((r) => r.evaluatorId === 'deterministic_scheduling_tool_selection');
  const arg = results.filter(
    (r) =>
      r.evaluatorId === 'deterministic_scheduling_tool_arguments' &&
      (r.status === 'PASS' || r.status === 'FAIL'),
  );

  const avg = (vals: readonly number[]) =>
    vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;

  return {
    toolSelectionAccuracy: avg(sel.filter((r) => r.score !== null).map((r) => r.score!)),
    forbiddenToolInvocationRate:
      sel.length > 0
        ? sel.filter((r) => Number(r.diagnostics?.['forbiddenInvokedCount'] ?? 0) > 0).length /
          sel.length
        : null,
    argumentSchemaValidityRate: avg(
      arg.map((r) => Number(r.diagnostics?.['schemaValidRate'] ?? 0)),
    ),
    argumentSemanticCorrectnessRate: avg(
      arg.map((r) => Number(r.diagnostics?.['semanticCorrectRate'] ?? 0)),
    ),
    duplicateInvocationRate:
      sel.length > 0
        ? sel.filter((r) => Number(r.diagnostics?.['duplicateInvocationCount'] ?? 0) > 0).length /
          sel.length
        : null,
    missingOrUnexpectedArgCount: arg.reduce(
      (sum, r) =>
        sum +
        Number(r.diagnostics?.['missingArgCount'] ?? 0) +
        Number(r.diagnostics?.['unexpectedArgCount'] ?? 0),
      0,
    ),
  };
}
