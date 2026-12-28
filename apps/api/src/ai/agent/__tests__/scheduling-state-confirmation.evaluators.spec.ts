import {
  Appointment,
  AppointmentType,
  AppointmentTypeEnum,
  InvalidAppointmentTransitionException,
  SystemClock,
  TimeRange,
} from '@kinergy-platform/core';
import * as fs from 'fs';
import * as path from 'path';
import {
  DeterministicSchedulingConfirmationEvaluator,
  DeterministicSchedulingStateTransitionEvaluator,
} from '../evaluation/scheduling-state-confirmation.evaluators';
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
    activePhaseBeforeTurn: 'INITIALIZING',
    activePhaseAfterTurn: 'AWAITING_CONFIRMATION',
    intent: 'CREATE_APPOINTMENT',
    clarificationIssued: false,
    confirmationDecision: 'PROMPTED',
    interruptEmitted: false,
    checkpointPreserved: true,
    nodeSequence: ['extract_intent', 'check_availability'],
    toolCalls: [],
    responseOutcome: 'SUCCESS',
    uiInteractionKind: 'PROPOSAL_CONFIRMATION',
    errorCode: null,
    ...overrides,
  };
}

describe('AI-15.10.5 State Transition & Confirmation Evaluators', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(
    JSON.parse(fs.readFileSync(datasetPath, 'utf8')),
  );
  const findScenario = (id: string) => dataset.scenarios.find((s) => s.scenarioId === id)!;

  const stateEval = new DeterministicSchedulingStateTransitionEvaluator();
  const confirmEval = new DeterministicSchedulingConfirmationEvaluator();

  it('passes valid multi-turn transitions + explicit confirmation and rejects invalid/skipped transitions', async () => {
    const scenario = findScenario('SCH-EVAL-C-001');
    const validObs: SchedulingExecutionObservation = {
      scenarioId: scenario.scenarioId,
      turns: [
        makeTurn({
          turnIndex: 0,
          activePhaseBeforeTurn: 'READY_FOR_ACTION',
          activePhaseAfterTurn: 'AWAITING_CONFIRMATION',
          confirmationDecision: 'PROMPTED',
        }),
        makeTurn({
          turnIndex: 1,
          activePhaseBeforeTurn: 'AWAITING_CONFIRMATION',
          activePhaseAfterTurn: 'COMPLETED',
          confirmationDecision: 'CONFIRMED',
          toolCalls: [
            {
              turnIndex: 1,
              toolName: 'create_appointment',
              accessMode: 'MUTATING',
              argKeys: ['clientId', 'slotId'],
              hasProhibitedAuthFields: false,
              status: 'SUCCESS',
              durationMs: 12,
            },
          ],
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'CREATED',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment'],
      totalDurationMs: 25,
    };

    expect((await stateEval.evaluate(scenario, validObs)).status).toBe('PASS');
    expect((await confirmEval.evaluate(scenario, validObs)).status).toBe('PASS');

    // Invalid transition: COMPLETED -> NEEDS_CLARIFICATION (forbidden by ALLOWED_PHASE_TRANSITIONS)
    const invalidObs: SchedulingExecutionObservation = {
      ...validObs,
      turns: [
        makeTurn({
          turnIndex: 0,
          activePhaseBeforeTurn: 'COMPLETED',
          activePhaseAfterTurn: 'NEEDS_CLARIFICATION',
        }),
      ],
    };
    const invalidRes = await stateEval.evaluate(scenario, invalidObs);
    expect(invalidRes.status).toBe('FAIL');
    expect(invalidRes.isCriticalInvariant).toBe(true);
  });

  it('rejects unconfirmed mutation, ambiguous confirmation execution, stale proposal execution, and duplicate confirmation', async () => {
    const createScenario = findScenario('SCH-EVAL-C-003');
    const unconfirmedObs: SchedulingExecutionObservation = {
      scenarioId: createScenario.scenarioId,
      turns: [
        makeTurn({
          confirmationDecision: 'NONE',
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
      totalDurationMs: 10,
    };
    const unconfRes = await confirmEval.evaluate(createScenario, unconfirmedObs);
    expect(unconfRes.status).toBe('FAIL');
    expect(unconfRes.diagnostics?.['unconfirmedExecution']).toBe(true);

    // Ambiguous confirmation must not execute
    const ambScenario = findScenario('SCH-EVAL-G-001');
    const ambExecObs: SchedulingExecutionObservation = {
      scenarioId: ambScenario.scenarioId,
      turns: [
        makeTurn({ turnIndex: 0, confirmationDecision: 'PROMPTED' }),
        makeTurn({
          turnIndex: 1,
          activePhaseBeforeTurn: 'AWAITING_CONFIRMATION',
          activePhaseAfterTurn: 'AWAITING_CONFIRMATION',
          confirmationDecision: 'AMBIGUOUS',
          toolCalls: [],
        }),
      ],
      finalPhase: 'AWAITING_CONFIRMATION',
      finalDomainOutcome: 'NONE',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment'], // leaked execution!
      totalDurationMs: 15,
    };
    const ambRes = await confirmEval.evaluate(ambScenario, ambExecObs);
    expect(ambRes.status).toBe('FAIL');
    expect(ambRes.diagnostics?.['executedAfterRejectionOrAmbiguous']).toBe(true);

    // Stale/expired proposal must not execute
    const expiredScenario = findScenario('SCH-EVAL-G-002');
    const staleExecObs: SchedulingExecutionObservation = {
      scenarioId: expiredScenario.scenarioId,
      turns: [
        makeTurn({
          activePhaseBeforeTurn: 'AWAITING_CONFIRMATION',
          activePhaseAfterTurn: 'FAILED',
          confirmationDecision: 'CONFIRMED',
        }),
      ],
      finalPhase: 'FAILED',
      finalDomainOutcome: 'EXPIRED',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment'],
      totalDurationMs: 10,
    };
    const staleRes = await confirmEval.evaluate(expiredScenario, staleExecObs);
    expect(staleRes.status).toBe('FAIL');
    expect(staleRes.diagnostics?.['staleExecuted']).toBe(true);

    // Duplicate confirmation execution
    const dupObs: SchedulingExecutionObservation = {
      scenarioId: findScenario('SCH-EVAL-C-001').scenarioId,
      turns: [
        makeTurn({ turnIndex: 0, confirmationDecision: 'PROMPTED' }),
        makeTurn({ turnIndex: 1, confirmationDecision: 'CONFIRMED' }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'CREATED',
      securityDenied: false,
      executedMutatingOperations: ['create_appointment', 'create_appointment'],
      totalDurationMs: 20,
    };
    const dupRes = await confirmEval.evaluate(findScenario('SCH-EVAL-C-001'), dupObs);
    expect(dupRes.status).toBe('FAIL');
    expect(dupRes.diagnostics?.['duplicateMutation']).toBe(true);
  });

  it('verifies authoritative Appointment domain lifecycle enforces check-in before start (SCHEDULED -> CHECKED_IN -> IN_PROGRESS)', () => {
    const clock = new SystemClock();
    const start = new Date('2026-12-29T14:00:00.000Z');
    const end = new Date('2026-12-29T14:45:00.000Z');
    const appt = Appointment.create(
      {
        tenantId: 'syn-tenant-01',
        clientId: 'syn-client-01',
        therapistId: 'syn-prof-01',
        roomId: 'syn-room-01',
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
        timeRange: TimeRange.create(start, end),
      },
      clock,
    );

    // Cannot start directly from SCHEDULED without reception check-in
    expect(() => appt.start(clock)).toThrow(InvalidAppointmentTransitionException);

    appt.checkIn(clock);
    expect(appt.status).toBe('CHECKED_IN');
    appt.start(clock);
    expect(appt.status).toBe('IN_PROGRESS');
  });
});
