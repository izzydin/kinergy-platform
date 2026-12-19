import {
  AppointmentConflictException,
  AppointmentTypeEnum,
  CancelAppointmentHandler,
  CreateAppointmentHandler,
  FindAppointmentsByRangeHandler,
  GetAppointmentByIdHandler,
  RescheduleAppointmentHandler,
  SystemClock,
} from '@kinergy-platform/core';
import { z } from 'zod';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';

describe('AI-13.8.4 Idempotency and Concurrency Hardening', () => {
  const bookingLifecycle = new SchedulingBookingOperationLifecycle();
  const modLifecycle = new SchedulingModificationOperationLifecycle();

  const ownerCtx: TrustedGraphExecutionContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main-1',
    roles: ['RECEPTIONIST'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.APPOINTMENTS.UPDATE,
      PERMISSIONS.APPOINTMENTS.DELETE,
    ],
    conversationId: 'conv-idem-1',
    executionId: 'exec-idem-1',
  };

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

  function makeConfirmedBooking(operationId: string, startIso = '2026-12-20T14:00:00.000Z') {
    const endIso = new Date(new Date(startIso).getTime() + 45 * 60_000).toISOString();
    const proposal = bookingLifecycle.createProposal({
      operationId,
      snapshot: {
        actorId: ownerCtx.actorId,
        tenantId: ownerCtx.tenantId,
        facilityId: ownerCtx.facilityId ?? null,
        clientId: 'client-1',
        clientDisplayLabel: 'Carlos Perez',
        therapistId: 'therapist-1',
        therapistDisplayLabel: 'Maria Gomez',
        serviceType: AppointmentTypeEnum.TREATMENT,
        startTimeIso: startIso,
        endTimeIso: endIso,
        roomId: 'room-1',
        facilityTimeZone: 'America/La_Paz',
      },
      now: new Date('2026-12-18T10:00:00.000Z'),
    });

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
    if (!confirmed.ok) {
      throw new Error(`Expected confirmation ok, got ${confirmed.reasonCode}`);
    }
    return confirmed.operation;
  }

  describe('1. Zero transient retries for MUTATING tools at SchedulingToolBoundaryService', () => {
    it('never retries MUTATING tools on transient errors while still retrying READ_ONLY tools', async () => {
      const trustedService = new TrustedExecutionContextService({} as never);
      const boundary = new SchedulingToolBoundaryService(trustedService);

      const mutatingExec = jest.fn(async () => {
        throw new Error('ECONNRESET while writing');
      });
      const readOnlyExec = jest
        .fn()
        .mockRejectedValueOnce(new Error('ECONNRESET temporary'))
        .mockResolvedValueOnce({ ok: true });

      boundary.registerTool({
        definition: {
          name: 'create_appointment',
          description: 'Mutating test tool',
          accessMode: 'MUTATING',
          requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
          requiresConfirmation: true,
          inputSchema: z.object({ id: z.string() }),
          outputSchema: z.object({ ok: z.boolean() }),
        },
        execute: mutatingExec,
      });

      boundary.registerTool({
        definition: {
          name: 'search_clients',
          description: 'Read-only test tool',
          accessMode: 'READ_ONLY',
          requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
          requiresConfirmation: false,
          inputSchema: z.object({ q: z.string() }),
          outputSchema: z.object({ ok: z.boolean() }),
        },
        execute: readOnlyExec,
      });

      const mutRes = await boundary.invoke({
        toolName: 'create_appointment',
        rawArguments: { id: 'op-1' },
        trustedContext: ownerCtx,
        governance: { readOnlyOnly: false },
      });
      expect(mutRes.ok).toBe(false);
      expect(mutatingExec).toHaveBeenCalledTimes(1);

      const readRes = await boundary.invoke({
        toolName: 'search_clients',
        rawArguments: { q: 'carlos' },
        trustedContext: ownerCtx,
        governance: { readOnlyOnly: true },
      });
      expect(readRes.ok).toBe(true);
      expect(readOnlyExec).toHaveBeenCalledTimes(2);
    });
  });

  describe('2. Immutable SUCCEEDED outcome & concurrent booking protection', () => {
    it('does not overwrite a SUCCEEDED operation record with FAILED or OUTCOME_UNKNOWN', async () => {
      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const op = makeConfirmedBooking('op-immut-1');

      const acq = await store.acquireForExecution({ operation: op, trustedContext: ownerCtx });
      expect(acq.outcome).toBe('ACQUIRED');

      await store.recordOutcome({
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        status: 'SUCCEEDED',
        appointmentId: 'appt-100',
        appointmentStatus: 'SCHEDULED',
        errorCode: null,
        message: 'Created',
      });

      await store.recordOutcome({
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        status: 'FAILED',
        appointmentId: null,
        appointmentStatus: null,
        errorCode: 'ERR',
        message: 'Should be ignored',
      });

      const rec = await store.getOperationRecord({
        operationId: op.operationId,
        tenantId: ownerCtx.tenantId,
      });
      expect(rec?.status).toBe('SUCCEEDED');
      expect(rec?.appointmentId).toBe('appt-100');
    });

    it('serializes conflicting booking operations via withSlotLock and rejects slot conflict', async () => {
      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const clock = new SystemClock();
      jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

      let createdCount = 0;
      const createHandlerMock = {
        execute: jest.fn(async () => {
          if (createdCount > 0) {
            throw new AppointmentConflictException([]);
          }
          createdCount += 1;
          return {
            isFailure: () => false,
            isSuccess: () => true,
            getValue: () => ({ id: 'appt-first-1', status: 'SCHEDULED', version: 1 }),
            getError: () => undefined,
          };
        }),
      } as unknown as CreateAppointmentHandler;

      const service = new SchedulingBookingService(
        createHandlerMock,
        clientLookupMock,
        profLookupMock,
        clock,
        store,
      );

      const opA = makeConfirmedBooking('op-slot-a');
      const opB = makeConfirmedBooking('op-slot-b');

      const [resA, resB] = await Promise.all([
        service.executeConfirmedBooking({ operation: opA, trustedContext: ownerCtx }),
        service.executeConfirmedBooking({ operation: opB, trustedContext: ownerCtx }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual(['CREATED', 'SLOT_CONFLICT']);
      expect(createdCount).toBe(1);
    });
  });

  describe('3. Reschedule & cancellation concurrency and stale-version protection', () => {
    it('rejects stale reschedule when appointment version or status changed concurrently', async () => {
      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const clock = new SystemClock();
      jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

      const getByIdMock = {
        execute: jest.fn(async () => ({
          isFailure: () => false,
          isSuccess: () => true,
          getValue: () => ({
            id: 'appt-race-1',
            version: 2, // mutated concurrently after proposal expectedVersion: 1
            status: 'CANCELLED',
            clientId: 'client-1',
            therapistId: 'therapist-1',
            roomId: 'room-1',
            type: AppointmentTypeEnum.TREATMENT,
            startTime: new Date('2026-12-20T14:00:00.000Z'),
            endTime: new Date('2026-12-20T14:45:00.000Z'),
          }),
          getError: () => undefined,
        })),
      } as unknown as GetAppointmentByIdHandler;

      const rescheduleMock = { execute: jest.fn() } as unknown as RescheduleAppointmentHandler;
      const cancelMock = { execute: jest.fn() } as unknown as CancelAppointmentHandler;

      const modService = new SchedulingModificationExecutionService(
        rescheduleMock,
        cancelMock,
        getByIdMock,
        clientLookupMock,
        clock,
        store,
      );

      const proposal = modLifecycle.createRescheduleProposal({
        operationId: 'op-rs-race-1',
        trustedContext: ownerCtx,
        originalAppointment: {
          appointmentId: 'appt-race-1',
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
        now: new Date('2026-12-18T10:00:00.000Z'),
      });

      const confirmed = modLifecycle.confirmRescheduleOperation({
        operation: proposal,
        confirmation: {
          operationId: proposal.operationId,
          proposalHash: proposal.proposalHash,
          expectedVersion: 1,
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

      const res = await modService.executeConfirmedReschedule({
        operation: confirmed.operation,
        trustedContext: ownerCtx,
      });
      expect(['APPOINTMENT_NOT_ELIGIBLE', 'STALE_APPOINTMENT_STATE']).toContain(res.status);
      expect(rescheduleMock.execute).not.toHaveBeenCalled();
    });
  });

  describe('4. Unknown outcome reconciliation', () => {
    it('reconciles OUTCOME_UNKNOWN against FindAppointmentsByRangeHandler without duplicate creation', async () => {
      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const clock = new SystemClock();
      jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

      const createHandlerMock = { execute: jest.fn() } as unknown as CreateAppointmentHandler;
      const findRangeMock = {
        execute: jest.fn(async () => ({
          isFailure: () => false,
          isSuccess: () => true,
          getValue: () => [
            {
              id: 'appt-reconciled-77',
              clientId: 'client-1',
              therapistId: 'therapist-1',
              roomId: 'room-1',
              status: 'SCHEDULED',
              startTime: '2026-12-20T14:00:00.000Z',
              endTime: '2026-12-20T14:45:00.000Z',
            },
          ],
          getError: () => undefined,
        })),
      } as unknown as FindAppointmentsByRangeHandler;

      const service = new SchedulingBookingService(
        createHandlerMock,
        clientLookupMock,
        profLookupMock,
        clock,
        store,
        findRangeMock,
      );

      const op = {
        ...makeConfirmedBooking('op-recon-1'),
        status: 'OUTCOME_UNKNOWN' as const,
      };

      const res = await service.executeConfirmedBooking({
        operation: op,
        trustedContext: ownerCtx,
      });

      expect(res.status).toBe('ALREADY_COMPLETED');
      expect(res.appointmentId).toBe('appt-reconciled-77');
      expect(createHandlerMock.execute).not.toHaveBeenCalled();
    });
  });
});
