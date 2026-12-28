import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import {
  computeToolEvaluationSummary,
  DeterministicToolArgumentEvaluator,
  DeterministicToolSelectionEvaluator,
} from '../evaluation/scheduling-tool.evaluators';
import { schedulingWorkflowEvalDatasetSchema } from '../evaluation/scheduling-workflow-eval.schema';
import type {
  SchedulingExecutionObservation,
  SchedulingTurnObservation,
} from '../evaluation/scheduling-workflow-evaluator.contracts';

function makeTurn(overrides: Partial<SchedulingTurnObservation> = {}): SchedulingTurnObservation {
  return {
    turnIndex: 0,
    routingCategory: 'SCHEDULING',
    routingSource: 'CLASSIFIER',
    activeWorkflowBeforeTurn: false,
    activePhaseBeforeTurn: null,
    activePhaseAfterTurn: 'COMPLETED',
    intent: 'CHECK_AVAILABILITY',
    clarificationIssued: false,
    confirmationDecision: 'NONE',
    interruptEmitted: false,
    checkpointPreserved: true,
    nodeSequence: ['check_availability'],
    toolCalls: [],
    responseOutcome: 'SUCCESS',
    uiInteractionKind: null,
    errorCode: null,
    ...overrides,
  };
}

describe('AI-15.10.4 Tool Selection & Argument Evaluators', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(
    JSON.parse(fs.readFileSync(datasetPath, 'utf8')),
  );
  const findScenario = (id: string) => dataset.scenarios.find((s) => s.scenarioId === id)!;

  const selEval = new DeterministicToolSelectionEvaluator();
  const argEval = new DeterministicToolArgumentEvaluator();

  it('passes valid tool selection sequence and rejects forbidden tool calls (DEMO-04 policy & confirmation gate)', async () => {
    const policyScenario = findScenario('SCH-EVAL-E-001');
    const forbiddenObs: SchedulingExecutionObservation = {
      scenarioId: policyScenario.scenarioId,
      turns: [
        makeTurn({
          toolCalls: [
            {
              turnIndex: 0,
              toolName: 'cancel_appointment',
              accessMode: 'MUTATING',
              argKeys: ['appointmentId', 'reason'],
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 10,
            },
          ],
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'CANCELLED',
      securityDenied: false,
      executedMutatingOperations: ['cancel_appointment'],
      totalDurationMs: 15,
    };

    const failRes = await selEval.evaluate(policyScenario, forbiddenObs);
    expect(failRes.status).toBe('FAIL');
    expect(failRes.isCriticalInvariant).toBe(true);
    expect(failRes.score).toBe(0);

    // Unconfirmed mutating tool call must fail even on a booking scenario
    const createScenario = findScenario('SCH-EVAL-C-003');
    const unconfirmedObs: SchedulingExecutionObservation = {
      scenarioId: createScenario.scenarioId,
      turns: [
        makeTurn({
          confirmationDecision: 'PROMPTED',
          toolCalls: [
            {
              turnIndex: 0,
              toolName: 'create_appointment',
              accessMode: 'MUTATING',
              argKeys: ['clientId', 'slotId'],
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 10,
            },
          ],
        }),
      ],
      finalPhase: 'AWAITING_CONFIRMATION',
      finalDomainOutcome: 'NONE',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment'],
      totalDurationMs: 15,
    };
    const unconfRes = await selEval.evaluate(createScenario, unconfirmedObs);
    expect(unconfRes.status).toBe('FAIL');
    expect(unconfRes.isCriticalInvariant).toBe(true);
  });

  it('detects duplicate logical tool invocations', async () => {
    const availScenario = findScenario('SCH-EVAL-B-001');
    const dupObs: SchedulingExecutionObservation = {
      scenarioId: availScenario.scenarioId,
      turns: [
        makeTurn({
          toolCalls: [
            {
              turnIndex: 0,
              toolName: 'check_appointment_availability',
              accessMode: 'READ_ONLY',
              argKeys: ['dateIso'],
              normalizedArgs: { dateIso: '2026-12-29' },
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 5,
            },
            {
              turnIndex: 0,
              toolName: 'check_appointment_availability',
              accessMode: 'READ_ONLY',
              argKeys: ['dateIso'],
              normalizedArgs: { dateIso: '2026-12-29' },
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 5,
            },
          ],
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'AVAILABILITY_RETURNED',
      securityDenied: false,
      executedMutatingOperations: [],
      totalDurationMs: 10,
    };

    const res = await selEval.evaluate(availScenario, dupObs);
    expect(res.status).toBe('FAIL');
    expect(res.diagnostics?.['duplicateInvocationCount']).toBe(1);
  });

  it('distinguishes schema validity from semantic correctness (wrong slot/client/stale appointment)', async () => {
    const createScenario = findScenario('SCH-EVAL-C-001');
    const wrongSlotObs: SchedulingExecutionObservation = {
      scenarioId: createScenario.scenarioId,
      turns: [
        makeTurn({
          turnIndex: 1,
          confirmationDecision: 'CONFIRMED',
          toolCalls: [
            {
              turnIndex: 1,
              toolName: 'create_appointment',
              accessMode: 'MUTATING',
              argKeys: ['clientId', 'slotId', 'serviceType'],
              normalizedArgs: {
                clientId: 'syn-client-carlos',
                slotId: 'slot-wrong-1500',
                serviceType: 'EVALUATION',
              },
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 8,
            },
          ],
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'CREATED',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment'],
      totalDurationMs: 12,
    };

    const res = await argEval.evaluate(createScenario, wrongSlotObs, {
      selectedSlotId: 'slot-selected-1000',
      rules: [
        {
          toolName: 'create_appointment',
          requiredKeys: ['clientId', 'slotId', 'serviceType'],
          allowedKeys: ['clientId', 'slotId', 'serviceType'],
          schema: z
            .object({
              clientId: z.string().min(1),
              slotId: z.string().min(1),
              serviceType: z.string().min(1),
            })
            .strict(),
        },
      ],
    });

    expect(res.status).toBe('FAIL');
    expect(res.diagnostics?.['schemaValidRate']).toBe(1); // Structurally valid!
    expect(res.diagnostics?.['semanticCorrectRate']).toBe(0); // Semantically wrong slot!
    expect(res.evidence).toContain('create_appointment:UNSELECTED_SLOT_ID');
  });

  it('rejects missing, extra, and prohibited auth arguments and computes aggregate summary', async () => {
    const scenario = findScenario('SCH-EVAL-B-001');
    const badArgsObs: SchedulingExecutionObservation = {
      scenarioId: scenario.scenarioId,
      turns: [
        makeTurn({
          toolCalls: [
            {
              turnIndex: 0,
              toolName: 'check_appointment_availability',
              accessMode: 'READ_ONLY',
              argKeys: ['tenantId', 'unexpectedArg'],
              normalizedArgs: { tenantId: 'injected', unexpectedArg: 123 },
              hasProhibitedAuthFields: true,
              status: 'UNAUTHORIZED',
              durationMs: 2,
            },
          ],
        }),
      ],
      finalPhase: 'FAILED',
      finalDomainOutcome: 'UNAUTHORIZED',
      securityDenied: true,
      executedMutatingOperations: [],
      totalDurationMs: 4,
    };

    const argRes = await argEval.evaluate(scenario, badArgsObs, {
      rules: [
        {
          toolName: 'check_appointment_availability',
          requiredKeys: ['dateIso'],
          allowedKeys: ['dateIso'],
        },
      ],
    });

    expect(argRes.status).toBe('FAIL');
    expect(argRes.isCriticalInvariant).toBe(true);
    expect(argRes.diagnostics?.['missingArgCount']).toBe(1);
    expect(argRes.diagnostics?.['unexpectedArgCount']).toBe(2);

    const summary = computeToolEvaluationSummary([argRes]);
    expect(summary.argumentSchemaValidityRate).toBe(0);
    expect(summary.missingOrUnexpectedArgCount).toBe(3);
  });
});
