import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import {
  BOOKING_OPERATION_SCHEMA_VERSION,
  BookingMaterialSnapshot,
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  SchedulingAgentState,
  SchedulingBookingOperationLifecycle,
  TrustedGraphExecutionContext,
  createEmptyUntrustedExtraction,
  createEmptyValidatedWorkingState,
  pendingBookingOperationSchema,
  validateSchedulingAgentState,
} from '../index';

describe('SchedulingBookingOperationLifecycle & State Contract (AI-13.6.2)', () => {
  const lifecycle = new SchedulingBookingOperationLifecycle();
  const baseNow = new Date('2026-08-02T12:00:00.000Z');

  const trustedContext: TrustedGraphExecutionContext = {
    actorId: 'staff-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId: 'conv-book-1',
    executionId: 'exec-book-1',
  };

  const baseSnapshot: BookingMaterialSnapshot = {
    clientId: 'client-carlos-1',
    clientDisplayLabel: 'Carlos Mendoza',
    therapistId: 'prof-maria-1',
    therapistDisplayLabel: 'María López',
    roomId: 'room-kine-1',
    serviceType: AppointmentTypeEnum.TREATMENT,
    facilityId: 'facility-1',
    facilityTimeZone: 'America/La_Paz',
    startTimeIso: '2026-08-03T14:00:00.000Z',
    endTimeIso: '2026-08-03T15:00:00.000Z',
    actorId: 'staff-receptionist-1',
    tenantId: 'tenant-clinic-a',
  };

  it('1. Draft creation produces a versioned DRAFT operation that cannot execute', () => {
    const draft = lifecycle.createProposal({
      snapshot: baseSnapshot,
      now: baseNow,
      initialStatus: 'DRAFT',
    });

    expect(draft.schemaVersion).toBe(BOOKING_OPERATION_SCHEMA_VERSION);
    expect(draft.status).toBe('DRAFT');
    expect(draft.operationId).toMatch(/^bkop_/);
    expect(draft.proposalHash).toHaveLength(64);
    expect(draft.fieldProvenance.clientId).toBe('BACKEND_RESOLVED');
    expect(draft.fieldProvenance.actorId).toBe('TRUSTED_CONTEXT');

    const execCheck = lifecycle.canExecuteOperation({
      operation: draft,
      trustedContext,
      now: baseNow,
    });
    expect(execCheck.ok).toBe(false);
    if (!execCheck.ok) {
      expect(execCheck.reasonCode).toBe('INVALID_LIFECYCLE_STATE');
    }
  });

  it('2. Incomplete draft with missing required fields is rejected', () => {
    expect(() =>
      lifecycle.createProposal({
        snapshot: { ...baseSnapshot, roomId: '' },
        now: baseNow,
        initialStatus: 'DRAFT',
      }),
    ).toThrow();
  });

  it('3. Validated proposal (READY_FOR_CONFIRMATION) cannot execute without explicit confirmation', () => {
    const proposal = lifecycle.createProposal({
      snapshot: baseSnapshot,
      now: baseNow,
    });

    expect(proposal.status).toBe('READY_FOR_CONFIRMATION');
    const execCheck = lifecycle.canExecuteOperation({
      operation: proposal,
      trustedContext,
      now: baseNow,
    });
    expect(execCheck.ok).toBe(false);
    if (!execCheck.ok) {
      expect(execCheck.reasonCode).toBe('INVALID_LIFECYCLE_STATE');
    }
  });

  it('4. Explicit confirmation binds to operationId, proposalHash, and actorId and allows execution', () => {
    const proposal = lifecycle.createProposal({
      snapshot: baseSnapshot,
      now: baseNow,
    });

    expect(lifecycle.isAffirmativeConfirmationUtterance('Sí, confirmo')).toBe(true);
    expect(lifecycle.isAffirmativeConfirmationUtterance('Confirmo')).toBe(true);
    expect(lifecycle.isAffirmativeConfirmationUtterance('Creería que sí')).toBe(false);

    const confirmRes = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: '2026-08-02T12:01:00.000Z',
        utterance: 'Confirmo',
      },
      trustedContext,
      now: new Date('2026-08-02T12:01:00.000Z'),
    });

    expect(confirmRes.ok).toBe(true);
    if (confirmRes.ok) {
      expect(confirmRes.operation.status).toBe('CONFIRMED');
      expect(confirmRes.operation.confirmedByActorId).toBe(trustedContext.actorId);
      const execCheck = lifecycle.canExecuteOperation({
        operation: confirmRes.operation,
        trustedContext,
        now: new Date('2026-08-02T12:01:05.000Z'),
      });
      expect(execCheck.ok).toBe(true);
    }
  });

  it('5. Changed proposal invalidates prior confirmation when any material field changes', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const confirmed = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: '2026-08-02T12:01:00.000Z',
        utterance: 'Sí',
      },
      trustedContext,
      now: new Date('2026-08-02T12:01:00.000Z'),
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const inv = lifecycle.invalidateIfChanged({
      operation: confirmed.operation,
      nextSnapshot: { startTimeIso: '2026-08-03T15:00:00.000Z' },
      trustedContext,
      now: new Date('2026-08-02T12:02:00.000Z'),
    });
    expect(inv.invalidated).toBe(true);
    expect(inv.operation).toBeNull();
  });

  it('6. Expired proposal cannot be confirmed or executed', () => {
    const proposal = lifecycle.createProposal({
      snapshot: baseSnapshot,
      now: baseNow,
      ttlMs: 60_000,
    });
    const afterExpiry = new Date(baseNow.getTime() + 61_000);

    const confirmRes = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: afterExpiry.toISOString(),
        utterance: 'Sí',
      },
      trustedContext,
      now: afterExpiry,
    });
    expect(confirmRes.ok).toBe(false);
    if (!confirmRes.ok) {
      expect(confirmRes.reasonCode).toBe('PROPOSAL_EXPIRED');
      expect(confirmRes.operation.status).toBe('EXPIRED');
    }
  });

  it('7. Duplicate confirmation is rejected', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const first = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: baseNow.toISOString(),
        utterance: 'Sí',
      },
      trustedContext,
      now: baseNow,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = lifecycle.confirmOperation({
      operation: first.operation,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: baseNow.toISOString(),
        utterance: 'Sí',
      },
      trustedContext,
      now: baseNow,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reasonCode).toBe('DUPLICATE_CONFIRMATION');
    }
  });

  it('8. Confirmation for a different operationId or proposalHash is rejected', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });

    const mismatch = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: 'bkop_other',
        proposalHash: proposal.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: baseNow.toISOString(),
        utterance: 'Confirm',
      },
      trustedContext,
      now: baseNow,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.reasonCode).toBe('OPERATION_MISMATCH');
    }
  });

  it('9. Actor change invalidates pending operation and blocks execution', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const otherActorContext: TrustedGraphExecutionContext = {
      ...trustedContext,
      actorId: 'staff-other-2',
    };

    const inv = lifecycle.invalidateIfChanged({
      operation: proposal,
      trustedContext: otherActorContext,
      now: baseNow,
    });
    expect(inv.invalidated).toBe(true);
    expect(inv.operation).toBeNull();
  });

  it('10. Authorization change (revoked appointments.create) blocks confirmation and execution', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const revokedContext: TrustedGraphExecutionContext = {
      ...trustedContext,
      permissions: ['appointments.read'],
    };

    const confirmRes = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: revokedContext.actorId,
        tenantId: revokedContext.tenantId,
        facilityId: revokedContext.facilityId ?? null,
        confirmedAtIso: baseNow.toISOString(),
        utterance: 'Confirm',
      },
      trustedContext: revokedContext,
      now: baseNow,
    });
    expect(confirmRes.ok).toBe(false);
    if (!confirmRes.ok) {
      expect(confirmRes.reasonCode).toBe('UNAUTHORIZED');
    }
  });

  it('11. Successful execution state transitions CONFIRMED -> EXECUTING -> SUCCEEDED and cannot re-execute', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const confirmed = lifecycle.transitionStatus(proposal, 'CONFIRMED');
    const executing = lifecycle.transitionStatus(confirmed, 'EXECUTING');
    const succeeded = lifecycle.recordExecutionOutcome(executing, {
      status: 'SUCCEEDED',
      appointmentId: 'appt-123',
      appointmentStatus: 'SCHEDULED',
      errorCode: null,
      message: 'Appointment scheduled.',
      recordedAtIso: baseNow.toISOString(),
    });

    expect(succeeded.status).toBe('SUCCEEDED');
    expect(succeeded.executionResult?.appointmentId).toBe('appt-123');
    expect(
      lifecycle.canExecuteOperation({ operation: succeeded, trustedContext, now: baseNow }).ok,
    ).toBe(false);
    expect(() => lifecycle.transitionStatus(succeeded, 'EXECUTING')).toThrow();
  });

  it('12. Failed execution state transitions EXECUTING -> FAILED and blocks re-execution', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const confirmed = lifecycle.transitionStatus(proposal, 'CONFIRMED');
    const executing = lifecycle.transitionStatus(confirmed, 'EXECUTING');
    const failed = lifecycle.recordExecutionOutcome(executing, {
      status: 'FAILED',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'SLOT_CONFLICT',
      message: 'Slot is no longer available.',
      recordedAtIso: baseNow.toISOString(),
    });

    expect(failed.status).toBe('FAILED');
    expect(() => lifecycle.transitionStatus(failed, 'CONFIRMED')).toThrow();
  });

  it('13. Unknown execution outcome requires reconciliation before retry', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const confirmed = lifecycle.transitionStatus(proposal, 'CONFIRMED');
    const executing = lifecycle.transitionStatus(confirmed, 'EXECUTING');
    const unknown = lifecycle.recordExecutionOutcome(executing, {
      status: 'OUTCOME_UNKNOWN',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'EXECUTION_TIMEOUT',
      message: 'Timed out waiting for persistence.',
      recordedAtIso: baseNow.toISOString(),
    });

    const check = lifecycle.canExecuteOperation({
      operation: unknown,
      trustedContext,
      now: baseNow,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reasonCode).toBe('RECONCILIATION_REQUIRED');
    }

    // Can reconcile OUTCOME_UNKNOWN -> SUCCEEDED or FAILED
    const reconciled = lifecycle.transitionStatus(unknown, 'SUCCEEDED');
    expect(reconciled.status).toBe('SUCCEEDED');
  });

  it('14. Checkpoint serialization and resume validates full SchedulingAgentState cleanly', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const state: SchedulingAgentState = {
      phase: 'AWAITING_CONFIRMATION',
      intent: 'CREATE_APPOINTMENT',
      conversationRef: {
        conversationId: 'conv-book-1',
        lastTurnId: 'turn-1',
        lastUserMessageId: 'msg-1',
      },
      untrustedExtraction: createEmptyUntrustedExtraction(),
      validatedState: {
        ...createEmptyValidatedWorkingState(),
        bookingOperation: proposal,
      },
      metadata: {
        stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
        workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
        correlationId: 'corr-1',
        updatedAtIso: baseNow.toISOString(),
      },
      error: null,
    };

    const roundTripped = JSON.parse(JSON.stringify(state)) as unknown;
    const validated = validateSchedulingAgentState(roundTripped);
    expect(validated.validatedState.bookingOperation?.operationId).toBe(proposal.operationId);
    expect(validated.validatedState.bookingOperation?.proposalHash).toBe(proposal.proposalHash);
  });

  it('15. Incompatible booking operation schema version is rejected', () => {
    const proposal = lifecycle.createProposal({ snapshot: baseSnapshot, now: baseNow });
    const badVersion = {
      ...proposal,
      schemaVersion: 99,
    };

    expect(pendingBookingOperationSchema.safeParse(badVersion).success).toBe(false);
    const check = lifecycle.canExecuteOperation({
      operation: badVersion as unknown as typeof proposal,
      trustedContext,
      now: baseNow,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reasonCode).toBe('SCHEMA_INCOMPATIBLE');
    }
  });
});
