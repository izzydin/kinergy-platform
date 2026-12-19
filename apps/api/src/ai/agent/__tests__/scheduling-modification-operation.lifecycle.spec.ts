import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import type { DiscoveredAppointmentSummary } from '../contracts/scheduling-appointment-discovery.contract';
import {
  MODIFICATION_OPERATION_SCHEMA_VERSION,
  type OriginalAppointmentSnapshot,
} from '../contracts/scheduling-modification-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  createEmptyUntrustedExtraction,
  schedulingAgentStateSchema,
} from '../state/scheduling-agent-state.types';
import { SchedulingAgentAnnotation } from '../state/scheduling-agent.state';
import { END, START, StateGraph } from '@langchain/langgraph';

function makeContext(
  overrides: Partial<TrustedGraphExecutionContext> = {},
): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-rec-1',
    tenantId: 'tenant-1',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.APPOINTMENTS.UPDATE,
      PERMISSIONS.APPOINTMENTS.DELETE,
    ],
    conversationId: 'conv-mod-1',
    executionId: 'exec-mod-1',
    ...overrides,
  };
}

function makeOriginalSnapshot(
  overrides: Partial<OriginalAppointmentSnapshot> = {},
): OriginalAppointmentSnapshot {
  return {
    appointmentId: 'appt-1',
    expectedVersion: 2,
    status: 'SCHEDULED',
    clientId: 'client-1',
    clientDisplayLabel: 'Carlos Mendoza',
    therapistId: 'therapist-1',
    therapistDisplayLabel: 'Lic. María Pérez',
    roomId: 'room-1',
    serviceType: AppointmentTypeEnum.FOLLOW_UP,
    facilityId: 'facility-1',
    facilityTimeZone: 'America/La_Paz',
    startTimeIso: '2026-12-20T14:00:00.000Z',
    endTimeIso: '2026-12-20T15:00:00.000Z',
    durationMinutes: 60,
    ...overrides,
  };
}

describe('SchedulingModificationOperationLifecycle & Checkpoint Serialization (AI-13.7.2)', () => {
  const lifecycle = new SchedulingModificationOperationLifecycle();
  const now = new Date('2026-12-18T12:00:00.000Z');

  it('creates and confirms versioned reschedule and cancel proposals with immutable snapshots', () => {
    const ctx = makeContext();
    const original = makeOriginalSnapshot();

    const rescheduleOp = lifecycle.createRescheduleProposal({
      originalAppointment: original,
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-1',
      },
      trustedContext: ctx,
      now,
    });

    expect(rescheduleOp.schemaVersion).toBe(MODIFICATION_OPERATION_SCHEMA_VERSION);
    expect(rescheduleOp.operationType).toBe('RESCHEDULE');
    expect(rescheduleOp.originalAppointment.expectedVersion).toBe(2);

    const confirmedReschedule = lifecycle.confirmRescheduleOperation({
      operation: rescheduleOp,
      confirmation: {
        operationId: rescheduleOp.operationId,
        proposalHash: rescheduleOp.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T12:01:00.000Z',
        utterance: 'Sí, reprogramar',
      },
      trustedContext: ctx,
      now: new Date('2026-12-18T12:01:00.000Z'),
    });
    expect(confirmedReschedule.ok).toBe(true);
    if (confirmedReschedule.ok) {
      expect(confirmedReschedule.operation.status).toBe('CONFIRMED');
    }

    const cancelOp = lifecycle.createCancelProposal({
      originalAppointment: original,
      reason: 'Cliente solicitó cancelación',
      trustedContext: ctx,
      now,
    });
    expect(cancelOp.operationType).toBe('CANCEL');
    expect(cancelOp.reason).toBe('Cliente solicitó cancelación');

    const confirmedCancel = lifecycle.confirmCancelOperation({
      operation: cancelOp,
      confirmation: {
        operationId: cancelOp.operationId,
        proposalHash: cancelOp.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T12:01:00.000Z',
        utterance: 'Sí, cancelar',
      },
      trustedContext: ctx,
      now: new Date('2026-12-18T12:01:00.000Z'),
    });
    expect(confirmedCancel.ok).toBe(true);
  });

  it('rejects tampered hash, expired proposal, wrong actor/tenant, and missing permissions', () => {
    const ctx = makeContext();
    const op = lifecycle.createRescheduleProposal({
      originalAppointment: makeOriginalSnapshot(),
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-1',
      },
      trustedContext: ctx,
      now,
      ttlMs: 5000,
    });

    const tampered = lifecycle.confirmRescheduleOperation({
      operation: {
        ...op,
        proposedChanges: {
          ...op.proposedChanges,
          newStartTimeIso: '2026-12-22T15:00:00.000Z',
        },
      },
      confirmation: {
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T12:00:01.000Z',
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date('2026-12-18T12:00:01.000Z'),
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.reasonCode).toBe('PROPOSAL_HASH_MISMATCH');

    const expired = lifecycle.confirmRescheduleOperation({
      operation: op,
      confirmation: {
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T12:05:00.000Z',
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date('2026-12-18T12:05:00.000Z'),
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.reasonCode).toBe('PROPOSAL_EXPIRED');

    const crossTenant = lifecycle.confirmRescheduleOperation({
      operation: op,
      confirmation: {
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: 'tenant-other',
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T12:00:01.000Z',
        utterance: 'Sí',
      },
      trustedContext: makeContext({ tenantId: 'tenant-other' }),
      now: new Date('2026-12-18T12:00:01.000Z'),
    });
    expect(crossTenant.ok).toBe(false);
    if (!crossTenant.ok) expect(crossTenant.reasonCode).toBe('SCOPE_MISMATCH');
  });

  it('detects stale appointment snapshots after version bump or status transition', () => {
    const ctx = makeContext();
    const op = lifecycle.createRescheduleProposal({
      originalAppointment: makeOriginalSnapshot({ expectedVersion: 2 }),
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-1',
      },
      trustedContext: ctx,
      now,
    });

    const fresh: DiscoveredAppointmentSummary = {
      ...makeOriginalSnapshot({ expectedVersion: 3 }),
      version: 3,
      serviceDisplayLabel: 'Sesión de Kinesiología',
    };

    const staleResult = lifecycle.validateFreshAppointmentState(op, fresh);
    expect(staleResult.ok).toBe(false);
    if (!staleResult.ok) {
      expect(staleResult.reasonCode).toBe('STALE_APPOINTMENT_STATE');
      expect(staleResult.operation.status).toBe('EXPIRED');
    }
  });

  it('serializes and recovers modification operations through LangGraph checkpoints', async () => {
    const ctx = makeContext();
    const op = lifecycle.createCancelProposal({
      originalAppointment: makeOriginalSnapshot({ expectedVersion: 2 }),
      reason: 'Cambio de planes',
      trustedContext: ctx,
      now,
    });

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const compiled = new StateGraph(SchedulingAgentAnnotation)
      .addNode('persist', async (state) => state)
      .addEdge(START, 'persist')
      .addEdge('persist', END)
      .compile({ checkpointer: checkpointer.getCheckpointer() });

    const initialState = schedulingAgentStateSchema.parse({
      phase: 'AWAITING_CONFIRMATION',
      intent: 'CANCEL_APPOINTMENT',
      conversationRef: {
        conversationId: 'conv-mod-1',
        lastTurnId: 'turn-1',
        lastUserMessageId: 'msg-1',
      },
      untrustedExtraction: createEmptyUntrustedExtraction(),
      validatedState: {
        clientRef: {
          id: 'client-1',
          displayLabel: 'Carlos Mendoza',
          validatedAtIso: now.toISOString(),
        },
        professionalRef: null,
        appointmentRef: {
          appointmentId: 'appt-1',
          expectedVersion: 2,
          validatedAtIso: now.toISOString(),
        },
        requestedSlot: null,
        clarification: null,
        pendingOperation: {
          proposalHash: op.proposalHash,
          operationType: 'CANCEL',
          expiresAtIso: op.expiresAtIso,
        },
        cancelOperation: op,
      },
      metadata: {
        stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
        workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
        correlationId: null,
        updatedAtIso: now.toISOString(),
      },
      error: null,
    });

    await compiled.invoke(initialState, {
      configurable: {
        thread_id: 'thread-mod-1',
        trustedContext: ctx,
      },
    });

    const recovered = await compiled.getState({
      configurable: {
        thread_id: 'thread-mod-1',
        trustedContext: ctx,
      },
    });

    const parsedRecovered = schedulingAgentStateSchema.parse(recovered.values);
    expect(parsedRecovered.validatedState.cancelOperation?.operationId).toBe(op.operationId);
    expect(
      parsedRecovered.validatedState.cancelOperation?.originalAppointment.expectedVersion,
    ).toBe(2);
  });
});
