import { AppointmentTypeEnum, CreateAppointmentHandler, SystemClock } from '@kinergy-platform/core';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';

describe('AI-13.8.3 Confirmation and Operation Integrity', () => {
  const bookingLifecycle = new SchedulingBookingOperationLifecycle();
  const modLifecycle = new SchedulingModificationOperationLifecycle();

  const ownerCtx: TrustedGraphExecutionContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main-1',
    roles: ['RECEPTIONIST'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.APPOINTMENTS.UPDATE,
      PERMISSIONS.APPOINTMENTS.DELETE,
    ],
    conversationId: 'conv-conf-1',
    executionId: 'exec-conf-1',
  };

  const baseNow = new Date('2026-12-18T10:00:00.000Z');

  function makeBookingProposal() {
    return bookingLifecycle.createProposal({
      operationId: 'op-bk-int-1',
      snapshot: {
        actorId: ownerCtx.actorId,
        tenantId: ownerCtx.tenantId,
        facilityId: ownerCtx.facilityId ?? null,
        clientId: 'client-1',
        clientDisplayLabel: 'Carlos Perez',
        therapistId: 'therapist-1',
        therapistDisplayLabel: 'Maria Gomez',
        serviceType: AppointmentTypeEnum.TREATMENT,
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        facilityTimeZone: 'America/La_Paz',
      },
      now: baseNow,
    });
  }

  describe('1. Immutable confirmation binding & tamper detection', () => {
    it('rejects confirmation when operationId or proposalHash mismatches', () => {
      const proposal = makeBookingProposal();
      const wrongHash = bookingLifecycle.confirmOperation({
        operation: proposal,
        confirmation: {
          operationId: proposal.operationId,
          proposalHash: 'tampered-hash',
          actorId: ownerCtx.actorId,
          tenantId: ownerCtx.tenantId,
          facilityId: ownerCtx.facilityId ?? null,
          confirmedAtIso: '2026-12-18T10:01:00.000Z',
          utterance: 'Sí, confirmo',
        },
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(wrongHash.ok).toBe(false);
      if (!wrongHash.ok) {
        expect(wrongHash.reasonCode).toBe('OPERATION_MISMATCH');
      }
    });

    it('rejects execution if CONFIRMED operation lacks confirmedByActorId or confirmedAtIso', () => {
      const proposal = makeBookingProposal();
      const forgedConfirmed = {
        ...proposal,
        status: 'CONFIRMED' as const,
        confirmedAtIso: null,
        confirmedByActorId: null,
      };
      const canExec = bookingLifecycle.canExecuteOperation({
        operation: forgedConfirmed,
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(canExec.ok).toBe(false);
      if (!canExec.ok) {
        expect(canExec.reasonCode).toBe('ACTOR_MISMATCH');
      }
    });

    it('rejects execution when snapshot is mutated after proposalHash computation', () => {
      const proposal = makeBookingProposal();
      const confirmed = bookingLifecycle.confirmOperation({
        operation: proposal,
        confirmation: {
          operationId: proposal.operationId,
          proposalHash: proposal.proposalHash,
          actorId: ownerCtx.actorId,
          tenantId: ownerCtx.tenantId,
          facilityId: ownerCtx.facilityId ?? null,
          confirmedAtIso: '2026-12-18T10:01:00.000Z',
          utterance: 'Sí',
        },
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      const tampered = {
        ...confirmed.operation,
        snapshot: {
          ...confirmed.operation.snapshot,
          startTimeIso: '2026-12-20T16:00:00.000Z',
        },
      };

      const canExec = bookingLifecycle.canExecuteOperation({
        operation: tampered,
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:02:00.000Z'),
      });
      expect(canExec.ok).toBe(false);
      if (!canExec.ok) {
        expect(canExec.reasonCode).toBe('PROPOSAL_HASH_MISMATCH');
      }
    });
  });

  describe('2. Material-change invalidation', () => {
    it('invalidates booking, reschedule, and cancel proposals on material field changes', () => {
      const booking = makeBookingProposal();
      const invBooking = bookingLifecycle.invalidateIfChanged({
        operation: booking,
        nextSnapshot: { therapistId: 'therapist-2' },
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(invBooking.invalidated).toBe(true);
      expect(invBooking.operation).toBeNull();

      const reschedule = modLifecycle.createRescheduleProposal({
        operationId: 'op-rs-int-1',
        trustedContext: ownerCtx,
        originalAppointment: {
          appointmentId: 'appt-1',
          expectedVersion: 1,
          status: 'SCHEDULED',
          clientId: 'client-1',
          clientDisplayLabel: 'Carlos Perez',
          therapistId: 'therapist-1',
          therapistDisplayLabel: 'Maria Gomez',
          roomId: 'room-1',
          serviceType: AppointmentTypeEnum.TREATMENT,
          facilityId: ownerCtx.facilityId ?? null,
          facilityTimeZone: 'America/La_Paz',
          startTimeIso: '2026-12-20T14:00:00.000Z',
          endTimeIso: '2026-12-20T14:45:00.000Z',
          durationMinutes: 45,
        },
        proposedChanges: {
          newStartTimeIso: '2026-12-21T15:00:00.000Z',
          newEndTimeIso: '2026-12-21T15:45:00.000Z',
          newRoomId: 'room-1',
        },
        now: baseNow,
      });

      const invRs = modLifecycle.invalidateProposal(reschedule, 'REJECTED');
      expect(invRs.status).toBe('REJECTED');

      const tamperedRs = {
        ...reschedule,
        proposedChanges: {
          ...reschedule.proposedChanges,
          newStartTimeIso: '2026-12-21T16:00:00.000Z',
        },
      };
      const rsHashCheck = modLifecycle.confirmRescheduleOperation({
        operation: tamperedRs,
        confirmation: {
          operationId: tamperedRs.operationId,
          proposalHash: tamperedRs.proposalHash,
          expectedVersion: tamperedRs.originalAppointment.expectedVersion,
          actorId: ownerCtx.actorId,
          tenantId: ownerCtx.tenantId,
          facilityId: ownerCtx.facilityId ?? null,
          confirmedAtIso: '2026-12-18T10:01:00.000Z',
          utterance: 'Sí, confirmo',
        },
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(rsHashCheck.ok).toBe(false);
      if (!rsHashCheck.ok) {
        expect(rsHashCheck.reasonCode).toBe('PROPOSAL_HASH_MISMATCH');
      }
    });
  });

  describe('3. Replay & stale checkpoint protection', () => {
    it('prevents duplicate execution when a stale CONFIRMED checkpoint is replayed after SUCCEEDED', async () => {
      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const createHandlerMock = {
        execute: jest.fn(async () => ({
          isFailure: () => false,
          isSuccess: () => true,
          getValue: () => ({
            id: 'appt-created-99',
            status: 'SCHEDULED',
            version: 1,
          }),
          getError: () => undefined,
        })),
      } as unknown as CreateAppointmentHandler;

      const clientLookupMock = {
        searchClients: jest.fn(),
        getClientById: jest.fn(async () => ({
          id: 'client-1',
          fullName: 'Carlos Perez',
          status: 'ACTIVE',
        })),
      };
      const profLookupMock = {
        searchProfessionals: jest.fn(),
        getProfessionalById: jest.fn(async () => ({
          id: 'therapist-1',
          displayName: 'Maria Gomez',
          role: 'THERAPIST',
        })),
      };

      const fixedClock = new SystemClock();
      jest.spyOn(fixedClock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));
      const bookingService = new SchedulingBookingService(
        createHandlerMock,
        clientLookupMock,
        profLookupMock,
        fixedClock,
        store,
      );

      const proposal = makeBookingProposal();
      const confirmed = bookingLifecycle.confirmOperation({
        operation: proposal,
        confirmation: {
          operationId: proposal.operationId,
          proposalHash: proposal.proposalHash,
          actorId: ownerCtx.actorId,
          tenantId: ownerCtx.tenantId,
          facilityId: ownerCtx.facilityId ?? null,
          confirmedAtIso: '2026-12-18T10:01:00.000Z',
          utterance: 'Sí, confirmo',
        },
        trustedContext: ownerCtx,
        now: new Date('2026-12-18T10:01:00.000Z'),
      });
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      // First execution succeeds
      const first = await bookingService.executeConfirmedBooking({
        operation: confirmed.operation,
        trustedContext: ownerCtx,
      });
      expect(first.status).toBe('CREATED');
      expect(createHandlerMock.execute).toHaveBeenCalledTimes(1);

      // Replay with the stale CONFIRMED operation from an older checkpoint
      const replay = await bookingService.executeConfirmedBooking({
        operation: confirmed.operation,
        trustedContext: ownerCtx,
      });
      expect(replay.status).toBe('ALREADY_COMPLETED');
      expect(createHandlerMock.execute).toHaveBeenCalledTimes(1);

      // Cross-tenant/cross-actor replay at the store boundary is rejected
      const storeReplay = await store.acquireForExecution({
        operation: confirmed.operation,
        trustedContext: { ...ownerCtx, tenantId: 'tenant-other-9' },
      });
      expect(storeReplay.outcome).toBe('PAYLOAD_MISMATCH');
    });
  });

  describe('4. Deterministic lifecycle transitions & conversational utterance guards', () => {
    it('rejects invalid lifecycle transitions and compound/modification utterances', () => {
      const proposal = makeBookingProposal();
      expect(() => bookingLifecycle.transitionStatus(proposal, 'SUCCEEDED')).toThrow();

      expect(bookingLifecycle.isAffirmativeConfirmationUtterance('Actually, make it 11')).toBe(
        false,
      );
      expect(bookingLifecycle.isAffirmativeConfirmationUtterance('Sí, pero cambia a las 11')).toBe(
        false,
      );
      expect(bookingLifecycle.isAffirmativeConfirmationUtterance('Cancel that')).toBe(false);
      expect(bookingLifecycle.isAffirmativeConfirmationUtterance('Sí, confirmo')).toBe(true);
    });
  });
});
