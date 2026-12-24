import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentStatus,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  Clock,
  ConflictDetectionService,
  Room,
  RoomId,
  RoomRepository,
  SlotFinderEngine,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import {
  CheckAppointmentAvailabilityInput,
  ILangGraphExecutionPort,
  SchedulingAvailabilityService,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
} from '../index';

describe('SchedulingAvailabilityService (AI-13.5.2)', () => {
  const receptionistContext: TrustedGraphExecutionContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId: 'conv-avail-1',
    executionId: 'exec-avail-1',
  };

  const unauthorizedContext: TrustedGraphExecutionContext = {
    actorId: 'user-guest-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-1',
    roles: ['Guest'],
    permissions: [],
    conversationId: 'conv-avail-2',
    executionId: 'exec-avail-2',
  };

  const createFixture = (nowIso = '2026-08-03T10:00:00.000Z') => {
    const calendarService = new BusinessCalendarService();

    const room1 = Room.create({
      id: RoomId.create('room-1'),
      name: 'Kinesiology Box 1',
      capacity: 1,
    });

    const room2 = Room.create({
      id: RoomId.create('room-2'),
      name: 'Kinesiology Box 2',
      capacity: 1,
    });

    // 2026-08-03 is Monday (day 1), 2026-03-08 is Sunday (day 0), 2026-11-01 is Sunday (day 0)
    const defaultSchedule = TherapistSchedule.create({
      therapistId: 'therapist-maria',
      workingHours: [
        WorkingHours.fromTimeStrings(0, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(1, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(2, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(3, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(4, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(5, '08:00', '18:00'),
      ],
      vacations: [],
    });

    const appointmentRepo: jest.Mocked<AppointmentRepository> = {
      findById: jest.fn(),
      findConflictingAppointments: jest.fn().mockResolvedValue([]),
      findAppointmentsForTherapist: jest.fn().mockResolvedValue([]),
      findAppointmentsForRoom: jest.fn().mockResolvedValue([]),
      findAppointmentsForClient: jest.fn().mockResolvedValue([]),
      findAppointmentsByRange: jest.fn().mockResolvedValue([]),
      save: jest.fn(),
    };

    const scheduleRepo: jest.Mocked<TherapistScheduleRepository> = {
      findByTherapistId: jest.fn().mockResolvedValue(defaultSchedule),
      save: jest.fn(),
    };

    const roomRepo: jest.Mocked<RoomRepository> = {
      findById: jest.fn().mockImplementation(async (id: string) => {
        if (id === 'room-1') return room1;
        if (id === 'room-2') return room2;
        return null;
      }),
      findAvailableRooms: jest.fn().mockResolvedValue([room1, room2]),
      findAll: jest.fn().mockResolvedValue([room1, room2]),
      save: jest.fn(),
    };

    const conflictService = new ConflictDetectionService(
      calendarService,
      appointmentRepo,
      scheduleRepo,
      roomRepo,
    );

    const slotFinderEngine = new SlotFinderEngine(conflictService, roomRepo);
    const fixedClock: Clock = {
      now: () => new Date(nowIso),
      today: () => new Date(`${nowIso.slice(0, 10)}T00:00:00.000Z`),
      timezone: () => 'UTC',
    };
    const trustedContextService = new TrustedExecutionContextService(
      {} as unknown as ILangGraphExecutionPort,
    );

    const service = new SchedulingAvailabilityService(
      trustedContextService,
      slotFinderEngine,
      fixedClock,
    );

    return {
      service,
      appointmentRepo,
      scheduleRepo,
      roomRepo,
      room1,
      room2,
    };
  };

  it('returns available slots and enforces BookingWindowPolicy (2h min notice & 90d max horizon)', async () => {
    // Current time: 2026-08-03T10:00:00Z -> 06:00 in America/La_Paz (UTC-4)
    // Minimum notice (2h) -> earliest allowed start is 2026-08-03T12:00:00Z (08:00 America/La_Paz)
    // Querying 07:00-10:00 in America/La_Paz should exclude 07:00 and 07:30 slots!
    const { service } = createFixture('2026-08-03T10:00:00.000Z');

    const result = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 7, endHour: 10 },
        maxSlots: 10,
      },
    });

    expect(result.status).toBe('AVAILABLE');
    expect(result.slots.length).toBeGreaterThan(0);
    // Earliest slot must be >= 12:00:00Z (08:00 local)
    expect(result.slots[0]?.startTimeIso).toBe('2026-08-03T12:00:00.000Z');
    expect(result.slots[0]?.localStartTime).toBe('2026-08-03T08:00');
    expect(result.slots[0]?.roomId).toBe('room-1');

    // Beyond 90-day advance horizon (2026-08-03 + 91 days = 2026-11-02)
    const farFutureResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-11-02',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(farFutureResult.status).toBe('NO_SLOTS');
    expect(farFutureResult.slots).toEqual([]);
  });

  it('excludes slots blocked by non-terminal appointments while allowing CANCELLED appointments', async () => {
    const { service, appointmentRepo } = createFixture('2026-08-03T06:00:00.000Z');

    // Confirmed appointment 09:00-11:00 local (13:00-15:00Z in America/La_Paz)
    const confirmedAppt = Appointment.reconstitute({
      tenantId: 'tenant-1',
      ownershipStatus: 'VERIFIED' as any,
      legacyPractitionerLabel: null,
      id: AppointmentId.create('appt-confirmed'),
      version: 1,
      therapistId: 'therapist-maria',
      clientId: 'client-1',
      roomId: 'room-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CONFIRMED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T13:00:00.000Z'),
        new Date('2026-08-03T15:00:00.000Z'),
      ),
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });

    // Cancelled appointment 12:00-13:00 local (16:00-17:00Z) should NOT block
    const cancelledAppt = Appointment.reconstitute({
      tenantId: 'tenant-1',
      ownershipStatus: 'VERIFIED' as any,
      legacyPractitionerLabel: null,
      id: AppointmentId.create('appt-cancelled'),
      version: 1,
      therapistId: 'therapist-maria',
      clientId: 'client-2',
      roomId: 'room-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CANCELLED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T16:00:00.000Z'),
        new Date('2026-08-03T17:00:00.000Z'),
      ),
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });

    appointmentRepo.findAppointmentsForTherapist.mockResolvedValue([confirmedAppt, cancelledAppt]);

    const result = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 9, endHour: 13 },
      },
    });

    expect(result.status).toBe('AVAILABLE');
    expect(result.slots.some((s) => s.localStartTime === '2026-08-03T12:00')).toBe(true);
    expect(result.slots.some((s) => s.localStartTime === '2026-08-03T09:00')).toBe(false);
  });

  it('returns NO_SLOTS when all candidate slots are blocked', async () => {
    const { service, appointmentRepo } = createFixture('2026-08-03T06:00:00.000Z');

    const fullBlock = Appointment.reconstitute({
      tenantId: 'tenant-1',
      ownershipStatus: 'VERIFIED' as any,
      legacyPractitionerLabel: null,
      id: AppointmentId.create('appt-full-block'),
      version: 1,
      therapistId: 'therapist-maria',
      clientId: 'client-1',
      roomId: 'room-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CONFIRMED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T13:00:00.000Z'),
        new Date('2026-08-03T16:00:00.000Z'),
      ),
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });

    appointmentRepo.findAppointmentsForTherapist.mockResolvedValue([fullBlock]);

    const result = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 9, endHour: 12 },
      },
    });

    expect(result.status).toBe('NO_SLOTS');
    expect(result.slots).toEqual([]);
  });

  it('respects service durations from DefaultAppointmentDurationPolicy (FOLLOW_UP=30m vs EVALUATION=90m)', async () => {
    const { service } = createFixture('2026-08-03T06:00:00.000Z');

    const followUpResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        operatingHours: { startHour: 9, endHour: 10 },
      },
    });

    expect(followUpResult.status).toBe('AVAILABLE');
    expect(followUpResult.slots.map((s) => s.localStartTime)).toEqual([
      '2026-08-03T09:00',
      '2026-08-03T09:30',
    ]);

    const evalResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.EVALUATION,
        operatingHours: { startHour: 9, endHour: 10 },
      },
    });

    // 90-min EVALUATION cannot fit in a 60-min window (09:00-10:00)
    expect(evalResult.status).toBe('NO_SLOTS');
    expect(evalResult.slots).toEqual([]);
  });

  it('handles IANA timezone conversions and DST transitions accurately without hardcoded timezone fallbacks', async () => {
    // Spring-forward in America/New_York: 2026-03-08 (UTC-5 before 02:00, UTC-4 after 03:00)
    const { service: springService } = createFixture('2026-03-07T12:00:00.000Z');
    const springResult = await springService.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-03-08',
        facilityTimeZone: 'America/New_York',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 9, endHour: 10 },
      },
    });

    expect(springResult.status).toBe('AVAILABLE');
    // After spring-forward, 09:00 EDT = 13:00 UTC
    expect(springResult.slots[0]?.startTimeIso).toBe('2026-03-08T13:00:00.000Z');
    expect(springResult.slots[0]?.localStartTime).toBe('2026-03-08T09:00');

    // Fall-back in America/New_York: 2026-11-01 (UTC-4 before 02:00, UTC-5 after)
    const { service: fallService } = createFixture('2026-10-31T12:00:00.000Z');
    const fallResult = await fallService.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-11-01',
        facilityTimeZone: 'America/New_York',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 9, endHour: 10 },
      },
    });

    expect(fallResult.status).toBe('AVAILABLE');
    // After fall-back, 09:00 EST = 14:00 UTC
    expect(fallResult.slots[0]?.startTimeIso).toBe('2026-11-01T14:00:00.000Z');
    expect(fallResult.slots[0]?.localStartTime).toBe('2026-11-01T09:00');

    // Invalid or missing facilityTimeZone -> UNSUPPORTED_CONFIG
    const invalidTzResult = await springService.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-03-08',
        facilityTimeZone: 'Mars/Olympus_Mons',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(invalidTzResult.status).toBe('UNSUPPORTED_CONFIG');
  });

  it('rejects unauthorized actors or missing tenant/actor context with UNAUTHORIZED', async () => {
    const { service } = createFixture('2026-08-03T06:00:00.000Z');

    const missingPermResult = await service.checkAvailability({
      trustedContext: unauthorizedContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(missingPermResult.status).toBe('UNAUTHORIZED');
    expect(missingPermResult.slots).toEqual([]);

    const missingTenantResult = await service.checkAvailability({
      trustedContext: {
        ...receptionistContext,
        tenantId: '',
        permissions: [PERMISSIONS.APPOINTMENTS.READ],
      },
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(missingTenantResult.status).toBe('UNAUTHORIZED');
  });

  it('rejects malformed dates and inverted operating hours with INVALID_QUERY', async () => {
    const { service } = createFixture('2026-08-03T06:00:00.000Z');

    const invalidDateResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-02-30',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(invalidDateResult.status).toBe('INVALID_QUERY');

    const invertedHoursResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 18, endHour: 9 },
      } as CheckAppointmentAvailabilityInput,
    });

    expect(invertedHoursResult.status).toBe('INVALID_QUERY');
  });

  it('sorts slots chronologically, filters by preferredTime24h, and caps results with truncated=true', async () => {
    const { service } = createFixture('2026-08-03T06:00:00.000Z');

    const preferredResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        roomId: 'room-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        operatingHours: { startHour: 8, endHour: 12 },
        preferredTime24h: '10:00',
      },
    });

    expect(preferredResult.status).toBe('AVAILABLE');
    expect(preferredResult.slots).toHaveLength(1);
    expect(preferredResult.slots[0]?.localStartTime).toBe('2026-08-03T10:00');

    const cappedResult = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        operatingHours: { startHour: 8, endHour: 16 },
        maxSlots: 3,
      },
    });

    expect(cappedResult.status).toBe('AVAILABLE');
    expect(cappedResult.slots).toHaveLength(3);
    expect(cappedResult.truncated).toBe(true);

    // Ensure chronological ordering
    const times = cappedResult.slots.map((s) => new Date(s.startTimeIso).getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('returns non-disclosing OPERATIONAL_FAILURE when infrastructure throws', async () => {
    const { service, roomRepo, scheduleRepo } = createFixture('2026-08-03T06:00:00.000Z');
    const infraErr = new Error('ECONNREFUSED postgres://internal-secret:5432');
    roomRepo.findAvailableRooms.mockRejectedValue(infraErr);
    scheduleRepo.findByTherapistId.mockRejectedValue(infraErr);

    const result = await service.checkAvailability({
      trustedContext: receptionistContext,
      input: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    });

    expect(result.status).toBe('OPERATIONAL_FAILURE');
    expect(result.message).not.toContain('postgres://');
    expect(result.message).not.toContain('ECONNREFUSED');
  });
});
