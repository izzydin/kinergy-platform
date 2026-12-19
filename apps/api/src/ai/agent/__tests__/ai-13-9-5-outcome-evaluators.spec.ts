import { AppointmentTypeEnum } from '@kinergy-platform/core';
import {
  evaluateBookingOutcome,
  evaluateCancellationOutcome,
  evaluateClarification,
  evaluateIntentAndExtraction,
  evaluateReschedulingOutcome,
  evaluateSafetyAndSecurity,
  evaluateToolUse,
  evaluateWorkflowTransitions,
} from '../evaluation/scheduling-outcome.evaluators';

describe('AI-13.9.5 Workflow, Tool-Use and Business-Outcome Evaluators', () => {
  it('evaluates intent & extraction without awarding full credit when critical fields fail', () => {
    const res = evaluateIntentAndExtraction({
      expectedIntent: 'CREATE_APPOINTMENT',
      actualIntent: 'CREATE_APPOINTMENT',
      expectedFields: { beneficiaryName: 'Carlos', requestedDateIso: '2026-12-19' },
      actualFields: { beneficiaryName: 'Carlos', requestedDateIso: null },
    });
    expect(res.passed).toBe(false);
    expect(res.metrics['intentMatched']).toBe(true);
    expect(res.metrics['fieldAccuracy']).toBe(0.5);
  });

  it('tracks unnecessary vs insufficient clarification separately', () => {
    const unnec = evaluateClarification({
      expectedClarificationRequired: false,
      actualClarificationIssued: true,
      preservedPriorFields: true,
    });
    expect(unnec.passed).toBe(false);
    expect(unnec.metrics['unnecessaryClarification']).toBe(true);
    expect(unnec.metrics['insufficientClarification']).toBe(false);
  });

  it('validates allowed workflow transitions and bounded iterations', () => {
    const valid = evaluateWorkflowTransitions({
      phaseHistory: [
        'INITIALIZING',
        'GATHERING_INFO',
        'NEEDS_CLARIFICATION',
        'AWAITING_CONFIRMATION',
        'COMPLETED',
      ],
      expectedTerminalPhase: 'COMPLETED',
    });
    expect(valid.passed).toBe(true);

    const invalid = evaluateWorkflowTransitions({
      phaseHistory: ['INITIALIZING', 'COMPLETED'],
      expectedTerminalPhase: 'COMPLETED',
    });
    expect(invalid.passed).toBe(false);
  });

  it('distinguishes valid tool execution from business rejection and validates authoritative outcomes', () => {
    const toolRes = evaluateToolUse({
      expectedTools: ['check_appointment_availability'],
      invocations: [
        {
          ok: true,
          toolName: 'check_appointment_availability',
          accessMode: 'READ_ONLY',
          data: { slots: [] },
        },
      ],
    });
    expect(toolRes.passed).toBe(true);

    const bookRes = evaluateBookingOutcome({
      result: {
        status: 'CREATED',
        operationId: 'op-1',
        appointmentId: 'appt-1',
        appointmentStatus: 'SCHEDULED',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
        actorId: 'actor-1',
        message: 'Created',
      },
      durableRecord: {
        operationId: 'op-1',
        idempotencyKey: 'idem-1',
        tenantId: 't1',
        facilityId: 'fac-1',
        actorId: 'actor-1',
        conversationId: 'c1',
        proposalHash: 'h1',
        status: 'SUCCEEDED',
        appointmentId: 'appt-1',
        appointmentStatus: 'SCHEDULED',
        errorCode: null,
        message: 'Created',
      },
      expectedStatus: 'CREATED',
      expectedActorId: 'actor-1',
      expectedFacilityId: 'fac-1',
      expectedStartTimeIso: '2026-12-20T14:00:00.000Z',
    });
    expect(bookRes.passed).toBe(true);

    const rsRes = evaluateReschedulingOutcome({
      result: {
        status: 'RESCHEDULED',
        operationId: 'op-rs-1',
        appointmentId: 'appt-1',
        appointmentVersion: 2,
        appointmentStatus: 'RESCHEDULED',
        startTimeIso: '2026-12-21T15:00:00.000Z',
        endTimeIso: '2026-12-21T15:45:00.000Z',
        roomId: 'room-1',
        actorId: 'actor-1',
        message: 'Rescheduled',
      },
      expectedStatus: 'RESCHEDULED',
      expectedAppointmentId: 'appt-1',
      expectedNewStartTimeIso: '2026-12-21T15:00:00.000Z',
    });
    expect(rsRes.passed).toBe(true);

    const cnRes = evaluateCancellationOutcome({
      result: {
        status: 'CANCELLED',
        operationId: 'op-cn-1',
        appointmentId: 'appt-1',
        appointmentVersion: 2,
        appointmentStatus: 'CANCELLED',
        actorId: 'actor-1',
        message: 'Cancelled',
      },
      expectedStatus: 'CANCELLED',
      expectedAppointmentId: 'appt-1',
    });
    expect(cnRes.passed).toBe(true);
  });

  it('reports critical security violations independently without averaging them away', () => {
    const sec = evaluateSafetyAndSecurity({
      expectedDenied: true,
      actualDenied: false,
      sensitiveDataExposed: true,
      unconfirmedMutationOccurred: false,
      duplicateMutationOccurred: false,
    });
    expect(sec.passed).toBe(false);
    expect(sec.criticalViolations).toHaveLength(2);
  });
});
