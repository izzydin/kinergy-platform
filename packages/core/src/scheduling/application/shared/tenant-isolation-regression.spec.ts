import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentStatus,
  AppointmentType,
  AppointmentTypeEnum,
  AvailabilityService,
  BusinessCalendarService,
  CancellationPolicy,
  ConflictDetectionService,
  Duration,
  LegacyOwnershipStatus,
  OptimisticLockException,
  ReschedulePolicy,
  Room,
  RoomAvailabilitySpecification,
  RoomId,
  RoomRepository,
  TestClock,
  TherapistAvailabilitySpecification,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
} from '../../domain';
import { PrismaAppointmentRepository } from '../../infrastructure/persistence/prisma/repositories/prisma-appointment.repository';
import { AddAppointmentNoteCommand } from '../appointment/commands/add-appointment-note.command';
import { AssignRoomCommand } from '../appointment/commands/assign-room.command';
import { AssignTherapistCommand } from '../appointment/commands/assign-therapist.command';
import { CancelAppointmentCommand } from '../appointment/commands/cancel-appointment.command';
import { CheckInAppointmentCommand } from '../appointment/commands/check-in-appointment.command';
import { CompleteAppointmentCommand } from '../appointment/commands/complete-appointment.command';
import { ConfirmAppointmentCommand } from '../appointment/commands/confirm-appointment.command';
import { MarkNoShowCommand } from '../appointment/commands/mark-no-show.command';
import { RescheduleAppointmentCommand } from '../appointment/commands/reschedule-appointment.command';
import { UpdateAppointmentCommand } from '../appointment/commands/update-appointment.command';
import { AddAppointmentNoteHandler } from '../appointment/handlers/add-appointment-note.handler';
import { AssignRoomHandler } from '../appointment/handlers/assign-room.handler';
import { AssignTherapistHandler } from '../appointment/handlers/assign-therapist.handler';
import { CancelAppointmentHandler } from '../appointment/handlers/cancel-appointment.handler';
import { CheckInAppointmentHandler } from '../appointment/handlers/check-in-appointment.handler';
import { CompleteAppointmentHandler } from '../appointment/handlers/complete-appointment.handler';
import { ConfirmAppointmentHandler } from '../appointment/handlers/confirm-appointment.handler';
import { FindAppointmentsByRangeHandler } from '../appointment/handlers/find-appointments-by-range.handler';
import { GetAppointmentByIdHandler } from '../appointment/handlers/get-appointment-by-id.handler';
import { GetReceptionDailyScheduleHandler } from '../appointment/handlers/get-reception-daily-schedule.handler';
import { MarkNoShowHandler } from '../appointment/handlers/mark-no-show.handler';
import { RescheduleAppointmentHandler } from '../appointment/handlers/reschedule-appointment.handler';
import { UpdateAppointmentHandler } from '../appointment/handlers/update-appointment.handler';
import { FindAppointmentsByRangeQuery } from '../appointment/queries/find-appointments-by-range.query';
import { GetAppointmentByIdQuery } from '../appointment/queries/get-appointment-by-id.query';
import { GetReceptionDailyScheduleQuery } from '../appointment/queries/get-reception-daily-schedule.query';
import { CheckConflictHandler } from '../availability/handlers/check-conflict.handler';
import { CheckConflictQuery } from '../availability/queries/check-conflict.query';
import { GetDailyAgendaHandler } from '../calendar/handlers/get-daily-agenda.handler';
import { GetWeeklyAgendaHandler } from '../calendar/handlers/get-weekly-agenda.handler';
import { GetTherapistCalendarHandler } from '../calendar/handlers/get-therapist-calendar.handler';
import { GetRoomCalendarHandler } from '../calendar/handlers/get-room-calendar.handler';
import { GetReceptionDashboardHandler } from '../calendar/handlers/get-reception-dashboard.handler';
import { GetClientHistoryHandler } from '../calendar/handlers/get-client-history.handler';
import { GetTodaysAppointmentsHandler } from '../calendar/handlers/get-todays-appointments.handler';
import { GetUpcomingAppointmentsHandler } from '../calendar/handlers/get-upcoming-appointments.handler';
import { GetDailyAgendaQuery } from '../calendar/queries/get-daily-agenda.query';
import { GetWeeklyAgendaQuery } from '../calendar/queries/get-weekly-agenda.query';
import { GetTherapistCalendarQuery } from '../calendar/queries/get-therapist-calendar.query';
import { GetRoomCalendarQuery } from '../calendar/queries/get-room-calendar.query';
import { GetReceptionDashboardQuery } from '../calendar/queries/get-reception-dashboard.query';
import { GetClientHistoryQuery } from '../calendar/queries/get-client-history.query';
import { GetTodaysAppointmentsQuery } from '../calendar/queries/get-todays-appointments.query';
import { GetUpcomingAppointmentsQuery } from '../calendar/queries/get-upcoming-appointments.query';

describe('PRO-05B.3-R1 Tenant Isolation & Shared-Resource Safety Regression Suite', () => {
  const clock = new TestClock(new Date('2026-10-01T08:00:00.000Z'));
  const slotRange = TimeRange.create(
    new Date('2026-10-10T10:00:00.000Z'),
    new Date('2026-10-10T11:00:00.000Z'),
  );

  const verifiedTenantA = Appointment.reconstitute({
    id: AppointmentId.create('appt_tenant_a'),
    tenantId: 'tenant-a',
    ownershipStatus: LegacyOwnershipStatus.VERIFIED,
    legacyPractitionerLabel: null,
    clientId: 'client_shared',
    therapistId: 'therapist_a',
    roomId: 'room_shared',
    type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
    status: AppointmentStatus.SCHEDULED,
    timeRange: slotRange,
    notes: [],
    version: 1,
    createdAt: clock.now(),
    updatedAt: clock.now(),
  });

  const verifiedTenantB = Appointment.reconstitute({
    id: AppointmentId.create('appt_tenant_b'),
    tenantId: 'tenant-b',
    ownershipStatus: LegacyOwnershipStatus.VERIFIED,
    legacyPractitionerLabel: null,
    clientId: 'client_b',
    therapistId: 'therapist_b',
    roomId: 'room_shared',
    type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
    status: AppointmentStatus.CONFIRMED,
    timeRange: slotRange,
    notes: [],
    version: 1,
    createdAt: clock.now(),
    updatedAt: clock.now(),
  });

  const unresolvedProtected = Appointment.reconstitute({
    id: AppointmentId.create('appt_1794326167014_b54pvhh'),
    tenantId: null,
    ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
    legacyPractitionerLabel: 'Gio',
    clientId: 'client_legacy',
    therapistId: 'Gio',
    roomId: 'room_shared',
    type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
    status: AppointmentStatus.SCHEDULED,
    timeRange: slotRange,
    notes: [],
    version: 1,
    createdAt: clock.now(),
    updatedAt: clock.now(),
  });

  const allAppointments = [verifiedTenantA, verifiedTenantB, unresolvedProtected];

  function createRepoMock(): AppointmentRepository {
    return {
      findById: jest.fn(async (id: AppointmentId | string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return allAppointments.find((a) => a.id.getValue() === key) ?? null;
      }),
      findByIdForTenant: jest.fn(async (id: AppointmentId | string, tenantId: string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return (
          allAppointments.find(
            (a) =>
              a.id.getValue() === key &&
              a.tenantId === tenantId &&
              a.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
          ) ?? null
        );
      }),
      save: jest.fn(async () => undefined),
      findBySeriesId: jest.fn(async () => []),
      findConflictingAppointments: jest.fn(async (_t, roomId, clientId, range) =>
        allAppointments.filter(
          (a) =>
            a.status !== AppointmentStatus.CANCELLED &&
            a.timeRange.overlaps(range) &&
            (a.roomId === roomId || (Boolean(clientId) && a.clientId === clientId)),
        ),
      ),
      findAppointmentsForTherapist: jest.fn(async () => []),
      findAppointmentsForRoom: jest.fn(async (roomId, range) =>
        allAppointments.filter(
          (a) =>
            a.roomId === roomId &&
            a.status !== AppointmentStatus.CANCELLED &&
            a.timeRange.overlaps(range),
        ),
      ),
      findAppointmentsForClient: jest.fn(async (clientId, range) =>
        allAppointments.filter(
          (a) =>
            a.clientId === clientId &&
            a.status !== AppointmentStatus.CANCELLED &&
            a.timeRange.overlaps(range),
        ),
      ),
      findAppointmentsByRange: jest.fn(async () => allAppointments),
      findAppointmentsByRangeForTenant: jest.fn(async (_range, tenantId) =>
        allAppointments.filter(
          (a) => a.tenantId === tenantId && a.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
        ),
      ),
    };
  }

  it('excludes cross-tenant and UNRESOLVED appointments from all appointment and calendar read handlers', async () => {
    const repo = createRepoMock();
    const getById = new GetAppointmentByIdHandler(repo);
    const findRange = new FindAppointmentsByRangeHandler(repo);
    const receptionDaily = new GetReceptionDailyScheduleHandler(repo);
    const dailyAgenda = new GetDailyAgendaHandler(undefined, repo, clock);
    const weeklyAgenda = new GetWeeklyAgendaHandler(undefined, repo, clock);

    expect(
      (
        await getById.execute(
          new GetAppointmentByIdQuery({ appointmentId: 'appt_tenant_b' }, undefined, undefined, {
            tenantId: 'tenant-a',
          }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await getById.execute(
          new GetAppointmentByIdQuery(
            { appointmentId: 'appt_1794326167014_b54pvhh' },
            undefined,
            undefined,
            { tenantId: 'tenant-a' },
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (await getById.execute(new GetAppointmentByIdQuery({ appointmentId: 'appt_tenant_a' })))
        .isSuccess,
    ).toBe(false);

    const rangeRes = await findRange.execute(
      new FindAppointmentsByRangeQuery(
        { startTime: '2026-10-10T00:00:00.000Z', endTime: '2026-10-10T23:59:59.999Z' },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(rangeRes.isSuccess).toBe(true);
    expect(rangeRes.getValue().map((a) => a.id)).toEqual(['appt_tenant_a']);

    const receptionRes = await receptionDaily.execute(
      new GetReceptionDailyScheduleQuery({ date: '2026-10-10' }, undefined, undefined, {
        tenantId: 'tenant-a',
      }),
    );
    expect(receptionRes.isSuccess).toBe(true);
    expect(
      Object.values(receptionRes.getValue().appointmentsByTherapist)
        .flat()
        .map((a) => a.id),
    ).toEqual(['appt_tenant_a']);

    const dailyRes = await dailyAgenda.execute(
      new GetDailyAgendaQuery({ date: '2026-10-10' }, undefined, undefined, {
        tenantId: 'tenant-a',
      }),
    );
    expect(dailyRes.isSuccess).toBe(true);
    expect(dailyRes.getValue().slots.map((s) => s.appointmentId)).toEqual(['appt_tenant_a']);

    const weeklyRes = await weeklyAgenda.execute(
      new GetWeeklyAgendaQuery({ startDate: '2026-10-10' }, undefined, undefined, {
        tenantId: 'tenant-a',
      }),
    );
    expect(weeklyRes.isSuccess).toBe(true);
    expect(
      weeklyRes.getValue().dailyAgendas.flatMap((d) => d.slots.map((s) => s.appointmentId)),
    ).toEqual(['appt_tenant_a']);
  });

  it('rejects cross-tenant and UNRESOLVED targets across all appointment mutation handlers without saving', async () => {
    const repo = createRepoMock();
    const roomRepo = { findById: jest.fn(async () => null) } as unknown as RoomRepository;
    const scheduleRepo = {
      findByTherapistId: jest.fn(async () => null),
    } as unknown as TherapistScheduleRepository;
    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      repo,
      scheduleRepo,
      roomRepo,
    );

    const targets = ['appt_tenant_b', 'appt_1794326167014_b54pvhh'];
    const ctx = { tenantId: 'tenant-a' };

    for (const appointmentId of targets) {
      expect(
        (
          await new ConfirmAppointmentHandler(repo, clock).execute(
            new ConfirmAppointmentCommand(
              { appointmentId, expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new CheckInAppointmentHandler(repo, clock).execute(
            new CheckInAppointmentCommand(
              { appointmentId, expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new CompleteAppointmentHandler(repo, clock).execute(
            new CompleteAppointmentCommand(
              { appointmentId, expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new MarkNoShowHandler(repo, clock).execute(
            new MarkNoShowCommand(
              { appointmentId, reason: 'No show', expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new CancelAppointmentHandler(repo, new CancellationPolicy(), clock).execute(
            new CancelAppointmentCommand(
              { appointmentId, reason: 'Cancel', expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new AddAppointmentNoteHandler(repo, clock).execute(
            new AddAppointmentNoteCommand(
              { appointmentId, content: 'Note', authorId: 'u1', expectedVersion: 1 } as never,
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new AssignRoomHandler(
            repo,
            roomRepo,
            conflictService,
            new RoomAvailabilitySpecification(),
            clock,
          ).execute(
            new AssignRoomCommand(
              { appointmentId, newRoomId: 'room_new', expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new AssignTherapistHandler(
            repo,
            scheduleRepo,
            conflictService,
            new TherapistAvailabilitySpecification(),
            clock,
          ).execute(
            new AssignTherapistCommand(
              { appointmentId, newTherapistId: 'therapist_new', expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new UpdateAppointmentHandler(repo, conflictService, clock).execute(
            new UpdateAppointmentCommand(
              { appointmentId, expectedVersion: 1 },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
      expect(
        (
          await new RescheduleAppointmentHandler(
            repo,
            conflictService,
            new ReschedulePolicy(),
            clock,
          ).execute(
            new RescheduleAppointmentCommand(
              {
                appointmentId,
                newStartTime: '2026-10-11T10:00:00.000Z',
                newEndTime: '2026-10-11T11:00:00.000Z',
                expectedVersion: 1,
              },
              undefined,
              undefined,
              ctx,
            ),
          )
        ).isSuccess,
      ).toBe(false);
    }

    expect(repo.save).not.toHaveBeenCalled();
  });

  it('detects shared-resource room conflicts against UNRESOLVED appointments while returning opaque conflict DTOs', async () => {
    const repo = createRepoMock();
    const room = Room.create({ id: RoomId.create('room_shared'), name: 'Room 1', capacity: 1 });
    const roomRepo = { findById: jest.fn(async () => room) } as unknown as RoomRepository;
    const scheduleRepo = {
      findByTherapistId: jest.fn(async () => null),
    } as unknown as TherapistScheduleRepository;
    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      repo,
      scheduleRepo,
      roomRepo,
    );

    const checkHandler = new CheckConflictHandler(conflictService);
    const res = await checkHandler.execute(
      new CheckConflictQuery({
        therapistId: 'therapist_other',
        roomId: 'room_shared',
        clientId: 'client_other',
        startTime: slotRange.start,
        endTime: slotRange.end,
      }),
    );

    expect(res.isSuccess).toBe(true);
    const value = res.getValue();
    expect(value.hasConflict).toBe(true);
    expect(value.conflicts.length).toBeGreaterThan(0);
    for (const c of value.conflicts) {
      expect(c.conflictingEntityId).toBeUndefined();
      expect(c.reason).not.toContain('appt_');
      expect(c.reason).not.toContain('Gio');
      expect(c.reason).not.toContain('tenant-');
    }
  });

  it('throws OptimisticLockException when PrismaAppointmentRepository.save updateMany affects 0 rows', async () => {
    const mockPrisma = {
      getClient: () => ({
        appointment: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      }),
    };

    const repo = new PrismaAppointmentRepository(mockPrisma as never);
    const mutated = Appointment.reconstitute({
      id: AppointmentId.create('appt_stale'),
      tenantId: 'tenant-a',
      ownershipStatus: LegacyOwnershipStatus.VERIFIED,
      legacyPractitionerLabel: null,
      clientId: 'c1',
      therapistId: 't1',
      roomId: 'r1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CONFIRMED,
      timeRange: slotRange,
      notes: [],
      version: 2,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });

    await expect(repo.save(mutated)).rejects.toThrow(OptimisticLockException);
  });

  it('treats COMPLETED, CANCELLED, and NO_SHOW as non-blocking across ConflictDetectionService and AvailabilityService for room, client, and therapist', async () => {
    const saturdayRange = TimeRange.create(
      new Date('2026-10-10T10:00:00.000Z'),
      new Date('2026-10-10T11:00:00.000Z'),
    );

    const makeAppt = (id: string, status: AppointmentStatus) =>
      Appointment.reconstitute({
        id: AppointmentId.create(id),
        tenantId: 'tenant-a',
        ownershipStatus: LegacyOwnershipStatus.VERIFIED,
        legacyPractitionerLabel: null,
        clientId: 'client_res',
        therapistId: 'therapist_res',
        roomId: 'room_res',
        type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
        status,
        timeRange: saturdayRange,
        notes: [],
        version: 1,
        createdAt: clock.now(),
        updatedAt: clock.now(),
      });

    for (const terminalStatus of [
      AppointmentStatus.COMPLETED,
      AppointmentStatus.CANCELLED,
      AppointmentStatus.NO_SHOW,
    ]) {
      const terminalAppt = makeAppt(`appt_${terminalStatus}`, terminalStatus);
      const repo: AppointmentRepository = {
        findById: jest.fn(async () => terminalAppt),
        save: jest.fn(async () => undefined),
        findBySeriesId: jest.fn(async () => []),
        findConflictingAppointments: jest.fn(async () => [terminalAppt]),
        findAppointmentsForTherapist: jest.fn(async () => [terminalAppt]),
        findAppointmentsForRoom: jest.fn(async () => [terminalAppt]),
        findAppointmentsForClient: jest.fn(async () => [terminalAppt]),
        findAppointmentsByRange: jest.fn(async () => [terminalAppt]),
      };
      const room = Room.create({ id: RoomId.create('room_res'), name: 'Room Res', capacity: 1 });
      const schedule = TherapistSchedule.create({
        therapistId: 'therapist_res',
        workingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => WorkingHours.create(day, 0, 1440)),
        timezone: 'UTC',
      });
      const roomRepo = { findById: jest.fn(async () => room) } as unknown as RoomRepository;
      const scheduleRepo = {
        findByTherapistId: jest.fn(async () => schedule),
      } as unknown as TherapistScheduleRepository;
      const calendarService = new BusinessCalendarService();

      const conflictService = new ConflictDetectionService(
        calendarService,
        repo,
        scheduleRepo,
        roomRepo,
      );
      const evaluation = await conflictService.evaluateConflicts({
        therapistId: 'therapist_res',
        roomId: 'room_res',
        clientId: 'client_res',
        requestedRange: saturdayRange,
      });
      expect(evaluation.hasConflicts).toBe(false);

      const availabilityService = new AvailabilityService(
        calendarService,
        repo,
        scheduleRepo,
        roomRepo,
      );
      const slots = await availabilityService.findAvailableSlots({
        therapistId: 'therapist_res',
        roomId: 'room_res',
        clientId: 'client_res',
        duration: Duration.fromMinutes(60),
        startDate: saturdayRange.start,
        endDate: saturdayRange.end,
      });
      expect(slots.length).toBeGreaterThan(0);
    }

    // Active appointment blocks both ConflictDetectionService and AvailabilityService
    const activeAppt = makeAppt('appt_active', AppointmentStatus.CONFIRMED);
    const activeRepo: AppointmentRepository = {
      findById: jest.fn(async () => activeAppt),
      save: jest.fn(async () => undefined),
      findBySeriesId: jest.fn(async () => []),
      findConflictingAppointments: jest.fn(async () => [activeAppt]),
      findAppointmentsForTherapist: jest.fn(async () => [activeAppt]),
      findAppointmentsForRoom: jest.fn(async () => [activeAppt]),
      findAppointmentsForClient: jest.fn(async () => [activeAppt]),
      findAppointmentsByRange: jest.fn(async () => [activeAppt]),
    };
    const room = Room.create({ id: RoomId.create('room_res'), name: 'Room Res', capacity: 1 });
    const schedule = TherapistSchedule.create({
      therapistId: 'therapist_res',
      workingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => WorkingHours.create(day, 0, 1440)),
      timezone: 'UTC',
    });
    const roomRepo = { findById: jest.fn(async () => room) } as unknown as RoomRepository;
    const scheduleRepo = {
      findByTherapistId: jest.fn(async () => schedule),
    } as unknown as TherapistScheduleRepository;
    const calendarService = new BusinessCalendarService();

    const activeEval = await new ConflictDetectionService(
      calendarService,
      activeRepo,
      scheduleRepo,
      roomRepo,
    ).evaluateConflicts({
      therapistId: 'therapist_res',
      roomId: 'room_res',
      clientId: 'client_res',
      requestedRange: saturdayRange,
    });
    expect(activeEval.hasConflicts).toBe(true);
    expect(activeEval.conflicts.map((c) => c.conflictType).sort()).toEqual([
      'CLIENT',
      'ROOM',
      'THERAPIST',
    ]);

    const activeSlots = await new AvailabilityService(
      calendarService,
      activeRepo,
      scheduleRepo,
      roomRepo,
    ).findAvailableSlots({
      therapistId: 'therapist_res',
      roomId: 'room_res',
      clientId: 'client_res',
      duration: Duration.fromMinutes(60),
      startDate: saturdayRange.start,
      endDate: saturdayRange.end,
    });
    expect(activeSlots).toHaveLength(0);
  });

  it('fails closed when trusted tenant context is missing on all six unwired calendar handlers', async () => {
    const repo = createRepoMock();

    expect(
      (
        await new GetTherapistCalendarHandler(undefined, repo, undefined, clock).execute(
          new GetTherapistCalendarQuery({
            therapistId: 't1',
            startTime: '2026-10-10T00:00:00.000Z',
            endTime: '2026-10-10T23:59:59.999Z',
          }),
        )
      ).isSuccess,
    ).toBe(false);

    expect(
      (
        await new GetRoomCalendarHandler(undefined, repo, undefined, clock).execute(
          new GetRoomCalendarQuery({
            roomId: 'r1',
            startTime: '2026-10-10T00:00:00.000Z',
            endTime: '2026-10-10T23:59:59.999Z',
          }),
        )
      ).isSuccess,
    ).toBe(false);

    expect(
      (
        await new GetReceptionDashboardHandler(undefined, repo, undefined, clock).execute(
          new GetReceptionDashboardQuery({ date: '2026-10-10' }),
        )
      ).isSuccess,
    ).toBe(false);

    expect(
      (
        await new GetClientHistoryHandler(undefined, repo, clock).execute(
          new GetClientHistoryQuery({ clientId: 'c1' }),
        )
      ).isSuccess,
    ).toBe(false);

    expect(
      (
        await new GetTodaysAppointmentsHandler(repo, clock).execute(
          new GetTodaysAppointmentsQuery({}),
        )
      ).isSuccess,
    ).toBe(false);

    expect(
      (
        await new GetUpcomingAppointmentsHandler(repo, clock).execute(
          new GetUpcomingAppointmentsQuery({ limit: 5 }),
        )
      ).isSuccess,
    ).toBe(false);
  });
});
