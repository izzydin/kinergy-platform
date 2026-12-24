import { UnauthorizedException } from '@nestjs/common';
import {
  AppointmentConflictException,
  ConflictDetectionService,
  GetTreatmentSessionByIdHandler,
  ISchedulingAppointmentLookupPort,
  SaleSourceType,
  SchedulingConflict,
  SessionId,
  SessionStatus,
  TimeRange,
} from '@kinergy-platform/core';
import { AppointmentsController } from '../controllers/appointments.controller';
import { SchedulingExceptionFilter } from '../filters/scheduling-exception.filter';
import { PrismaTreatmentSessionRepository } from '../../kinesiology/infrastructure/prisma-treatment-session.repository';
import { KinesiologySourceValidatorAdapter } from '../../sales/infrastructure/adapters/kinesiology-source-validator.adapter';

describe('PRO-05B.3-R1 API Tenant Isolation & Opaque Conflict Regression Suite', () => {
  it('AppointmentsController.checkConflict requires trusted tenant context and strips conflictingEntityId', async () => {
    const conflict = SchedulingConflict.create({
      conflictType: 'ROOM',
      conflictingEntityId: 'appt_1794326167014_b54pvhh',
      requestedRange: TimeRange.create(
        new Date('2026-10-10T10:00:00.000Z'),
        new Date('2026-10-10T11:00:00.000Z'),
      ),
      reason: 'Room room_shared is occupied by appt_1794326167014_b54pvhh (Gio)',
    });

    const conflictService = {
      evaluateConflicts: jest.fn().mockResolvedValue({
        hasConflicts: true,
        conflicts: [conflict],
      }),
    } as unknown as ConflictDetectionService;

    const controller = new AppointmentsController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      conflictService,
      {} as never,
      {} as never,
    );

    await expect(
      controller.checkConflict({ user: {} } as never, {
        therapistId: 't1',
        roomId: 'room_shared',
        startTime: '2026-10-10T10:00:00.000Z',
        endTime: '2026-10-10T11:00:00.000Z',
      }),
    ).rejects.toThrow(UnauthorizedException);

    const res = await controller.checkConflict({ user: { tenantId: 'tenant-a' } } as never, {
      therapistId: 't1',
      roomId: 'room_shared',
      startTime: '2026-10-10T10:00:00.000Z',
      endTime: '2026-10-10T11:00:00.000Z',
    });

    expect(res.hasConflict).toBe(true);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]).toEqual({
      category: 'ROOM',
      conflictType: 'ROOM',
      reason: 'Requested room is unavailable for the selected time range.',
    });
    expect(JSON.stringify(res)).not.toContain('appt_1794326167014_b54pvhh');
    expect(JSON.stringify(res)).not.toContain('Gio');
  });

  it('SchedulingExceptionFilter sanitizes AppointmentConflictException into opaque conflicts', () => {
    const filter = new SchedulingExceptionFilter();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ url: '/api/v1/scheduling/appointments' }),
      }),
    } as never;

    const exception = new AppointmentConflictException([
      SchedulingConflict.create({
        conflictType: 'CLIENT',
        conflictingEntityId: 'client_secret_id',
        requestedRange: TimeRange.create(
          new Date('2026-10-10T10:00:00.000Z'),
          new Date('2026-10-10T11:00:00.000Z'),
        ),
        reason: 'Client already booked with therapist Gio',
      }),
    ]);

    filter.catch(exception, host);

    expect(status).toHaveBeenCalledWith(409);
    const payload = json.mock.calls[0]?.[0];
    expect(payload.conflicts[0].conflictingEntityId).toBeUndefined();
    expect(payload.conflicts[0].reason).toBe('Client is unavailable for the selected time range.');
  });

  it('PrismaTreatmentSessionRepository enforces parent Appointment tenant and excludes UNRESOLVED appointments', async () => {
    const rawSession = {
      id: 'sess_legacy_1',
      clientId: 'client_1',
      therapistId: 'Gio',
      appointmentId: 'appt_1794326167014_b54pvhh',
      status: 'COMPLETED',
      cancellationReason: null,
      notesSubjective: 'Legacy note',
      notesObjective: null,
      notesAssessment: null,
      notesPlan: null,
      notesRawText: null,
      version: 1,
      createdAt: new Date('2026-10-01T10:00:00.000Z'),
      updatedAt: new Date('2026-10-01T11:00:00.000Z'),
    };

    const mockClient = {
      treatmentSession: {
        findUnique: jest.fn().mockResolvedValue(rawSession),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      appointment: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const repo = new PrismaTreatmentSessionRepository({
      getClient: () => mockClient,
    } as never);

    expect(await repo.findByIdForTenant(SessionId.create('sess_legacy_1'), 'tenant-a')).toBeNull();
    expect(
      await repo.findByAppointmentIdForTenant('appt_1794326167014_b54pvhh', 'tenant-a'),
    ).toBeNull();

    const history = await repo.findHistoryByClientIdForTenant('client_1', 'tenant-a', {
      pagination: { page: 1, limit: 20 },
    });
    expect(history.items).toEqual([]);
    expect(history.total).toBe(0);
    expect(mockClient.appointment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant-a',
          ownershipStatus: { in: ['VERIFIED', 'RECONCILED'] },
        }),
      }),
    );
  });

  it('KinesiologySourceValidatorAdapter rejects missing tenantId and inaccessible parent appointments without $80 fallback', async () => {
    const getSessionHandler = {
      execute: jest.fn().mockResolvedValue({
        isFailure: false,
        getValue: () => ({
          id: 'sess_legacy_1',
          clientId: 'client_1',
          therapistId: 'Gio',
          appointmentId: 'appt_1794326167014_b54pvhh',
          status: SessionStatus.COMPLETED,
          version: 1,
        }),
      }),
    } as unknown as GetTreatmentSessionByIdHandler;

    const lookupPort: ISchedulingAppointmentLookupPort = {
      getAppointmentReference: jest.fn().mockResolvedValue(null),
    };

    const adapter = new KinesiologySourceValidatorAdapter(getSessionHandler, lookupPort);

    const missingTenantRes = await adapter.validate({
      sourceType: SaleSourceType.KINESIOLOGY_SESSION,
      sourceId: 'sess_legacy_1',
    });
    expect(missingTenantRes.isValid).toBe(false);

    const unresolvedRes = await adapter.validate({
      sourceType: SaleSourceType.KINESIOLOGY_SESSION,
      sourceId: 'sess_legacy_1',
      tenantId: 'tenant-a',
    });
    expect(unresolvedRes.isValid).toBe(false);
    expect(unresolvedRes.commercialDetails).toBeUndefined();
    expect(lookupPort.getAppointmentReference).toHaveBeenCalledWith(
      'appt_1794326167014_b54pvhh',
      'tenant-a',
    );
  });

  it('AppointmentsController.findAvailableSlots rejects missing tenant context and propagates trusted tenantId', async () => {
    const findAvailableSlots = jest.fn().mockResolvedValue([
      {
        timeRange: TimeRange.create(
          new Date('2026-10-10T09:00:00.000Z'),
          new Date('2026-10-10T10:00:00.000Z'),
        ),
        therapistId: 't1',
        roomId: 'r1',
      },
    ]);
    const findCompatibleCombinations = jest.fn().mockResolvedValue([]);

    const controller = new AppointmentsController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { findAvailableSlots, findCompatibleCombinations } as never,
      {} as never,
    );

    await expect(
      controller.findAvailableSlots({ user: {} } as never, '2026-10-10', 'TREATMENT', 't1', 'r1'),
    ).rejects.toThrow(UnauthorizedException);

    const slots = await controller.findAvailableSlots(
      { user: { tenantId: 'tenant-a' } } as never,
      '2026-10-10',
      'TREATMENT',
      't1',
      'r1',
    );

    expect(findAvailableSlots).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        therapistId: 't1',
        roomId: 'r1',
      }),
    );
    expect(slots).toEqual([
      {
        startTime: '2026-10-10T09:00:00.000Z',
        endTime: '2026-10-10T10:00:00.000Z',
        therapistId: 't1',
        roomId: 'r1',
        available: true,
      },
    ]);
  });
});
