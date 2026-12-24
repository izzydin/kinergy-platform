import {
  Appointment,
  AppointmentRepository,
  AppointmentTypeEnum,
  BookingIdempotencyPolicy,
  BookingWindowPolicy,
  BusinessCalendarService,
  Clock,
  ConflictDetectionService,
  CreateAppointmentHandler,
  DefaultAppointmentDurationPolicy,
  FindAppointmentsByRangeHandler,
  Room,
  RoomId,
  RoomRepository,
  TherapistSchedule,
  TherapistScheduleRepository,
  WorkingHours,
} from '@kinergy-platform/core';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  PrismaSchedulingBookingOperationStoreAdapter,
  SchedulingBookingOperationLifecycle,
  SchedulingBookingService,
  TrustedGraphExecutionContext,
} from '../index';

describe('AI-13.6.5 Durable Booking Idempotency, Concurrency & Recovery (PostgreSQL)', () => {
  let prisma: PrismaService;
  let store: PrismaSchedulingBookingOperationStoreAdapter;
  const lifecycle = new SchedulingBookingOperationLifecycle();
  const runId = Date.now();
  const tenantId = `tenant-1365-${runId}`;
  const baseNowIso = '2026-08-02T12:00:00.000Z';

  const makeTrustedContext = (
    overrides?: Partial<TrustedGraphExecutionContext>,
  ): TrustedGraphExecutionContext => ({
    actorId: `staff-1365-${runId}`,
    tenantId,
    facilityId: 'facility-main',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId: `conv-1365-${runId}`,
    executionId: `exec-1365-${runId}`,
    ...overrides,
  });

  const makeConfirmedOp = (opSuffix: string, startIso = '2026-08-03T14:00:00.000Z') => {
    const now = new Date(baseNowIso);
    const endIso = new Date(new Date(startIso).getTime() + 60 * 60 * 1000).toISOString();
    const proposal = lifecycle.createProposal({
      operationId: `bkop_${runId}_${opSuffix}`,
      snapshot: {
        clientId: `client-${runId}`,
        clientDisplayLabel: 'Carlos Fernández',
        therapistId: `prof-maria-${runId}`,
        therapistDisplayLabel: 'María López',
        roomId: `room-${runId}`,
        serviceType: AppointmentTypeEnum.TREATMENT,
        facilityId: 'facility-main',
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: startIso,
        endTimeIso: endIso,
        actorId: `staff-1365-${runId}`,
        tenantId,
      },
      now,
    });
    const conf = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: proposal.snapshot.actorId,
        tenantId,
        facilityId: 'facility-main',
        confirmedAtIso: baseNowIso,
        utterance: 'Sí, confirma.',
      },
      trustedContext: makeTrustedContext(),
      now,
    });
    if (!conf.ok) throw new Error('Failed to confirm test op');
    return conf.operation;
  };

  const buildBookingService = (sharedAppointments: Appointment[], createDelayMs = 0) => {
    const fixedClock: Clock = {
      now: () => new Date(baseNowIso),
      today: () => new Date(`${baseNowIso.slice(0, 10)}T00:00:00.000Z`),
      timezone: () => 'UTC',
    };
    const room = Room.create({
      id: RoomId.create(`room-${runId}`),
      name: 'Suite 1',
      capacity: 1,
    });
    const schedule = TherapistSchedule.create({
      therapistId: `prof-maria-${runId}`,
      workingHours: [
        WorkingHours.fromTimeStrings(0, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(1, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(2, '08:00', '18:00'),
      ],
      vacations: [],
    });

    const apptRepo: jest.Mocked<AppointmentRepository> = {
      findById: jest.fn(async (id) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return sharedAppointments.find((a) => a.id.getValue() === key) ?? null;
      }),
      findConflictingAppointments: jest.fn().mockResolvedValue([]),
      findAppointmentsForTherapist: jest.fn(async (_t, range) =>
        sharedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForRoom: jest.fn(async (_r, range) =>
        sharedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForClient: jest.fn(async (_c, range) =>
        sharedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsByRange: jest.fn(async (range) =>
        sharedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      save: jest.fn(async (appt: Appointment) => {
        if (createDelayMs > 0) {
          await new Promise((r) => setTimeout(r, createDelayMs));
        }
        sharedAppointments.push(appt);
      }),
    };

    const scheduleRepo: jest.Mocked<TherapistScheduleRepository> = {
      findByTherapistId: jest.fn().mockResolvedValue(schedule),
      save: jest.fn(),
    };
    const roomRepo: jest.Mocked<RoomRepository> = {
      findById: jest.fn().mockResolvedValue(room),
      findAvailableRooms: jest.fn().mockResolvedValue([room]),
      findAll: jest.fn().mockResolvedValue([room]),
      save: jest.fn(),
    };

    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      apptRepo,
      scheduleRepo,
      roomRepo,
    );
    const createHandler = new CreateAppointmentHandler(
      apptRepo,
      conflictService,
      new BookingWindowPolicy(),
      new DefaultAppointmentDurationPolicy(),
      new BookingIdempotencyPolicy(),
      fixedClock,
    );
    const findHandler = new FindAppointmentsByRangeHandler(apptRepo);

    return new SchedulingBookingService(
      createHandler,
      undefined,
      undefined,
      fixedClock,
      store,
      findHandler,
    );
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    store = new PrismaSchedulingBookingOperationStoreAdapter(prisma);
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      `DELETE FROM ai_scheduling_booking_operations WHERE tenant_id = $1`,
      tenantId,
    );
    await prisma.$disconnect();
  });

  it('prevents duplicate appointment creation across separate service instances (durable PostgreSQL idempotency)', async () => {
    const sharedAppointments: Appointment[] = [];
    const op = makeConfirmedOp('dup-1');

    const serviceA = buildBookingService(sharedAppointments);
    const first = await serviceA.executeConfirmedBooking({
      operation: op,
      trustedContext: makeTrustedContext(),
    });
    expect(first.status).toBe('CREATED');
    expect(sharedAppointments).toHaveLength(1);

    // Simulate process restart with a brand-new service instance
    const serviceB = buildBookingService(sharedAppointments);
    const second = await serviceB.executeConfirmedBooking({
      operation: op,
      trustedContext: makeTrustedContext(),
    });
    expect(second.status).toBe('ALREADY_COMPLETED');
    expect(second.appointmentId).toBe(first.appointmentId);
    expect(sharedAppointments).toHaveLength(1);
  });

  it('rejects idempotency key reuse with a modified payload', async () => {
    const sharedAppointments: Appointment[] = [];
    const op = makeConfirmedOp('tamper-1', '2026-08-03T15:00:00.000Z');
    const service = buildBookingService(sharedAppointments);

    await service.executeConfirmedBooking({
      operation: op,
      trustedContext: makeTrustedContext(),
    });

    const modified = {
      ...op,
      proposalHash: lifecycle.computeProposalHash({
        ...op.snapshot,
        startTimeIso: '2026-08-03T16:00:00.000Z',
      }),
      snapshot: { ...op.snapshot, startTimeIso: '2026-08-03T16:00:00.000Z' },
    };

    const res = await service.executeConfirmedBooking({
      operation: modified,
      trustedContext: makeTrustedContext(),
    });
    expect(res.status).toBe('INVALID_OPERATION_STATE');
    expect(sharedAppointments).toHaveLength(1);
  });

  it('serializes concurrent overlapping bookings via PostgreSQL advisory lock so only one succeeds', async () => {
    const sharedAppointments: Appointment[] = [];
    const op1 = makeConfirmedOp('conc-a', '2026-08-03T16:00:00.000Z');
    const op2 = makeConfirmedOp('conc-b', '2026-08-03T16:00:00.000Z');

    const service1 = buildBookingService(sharedAppointments, 40);
    const service2 = buildBookingService(sharedAppointments, 40);

    const [res1, res2] = await Promise.all([
      service1.executeConfirmedBooking({ operation: op1, trustedContext: makeTrustedContext() }),
      service2.executeConfirmedBooking({ operation: op2, trustedContext: makeTrustedContext() }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual(['CREATED', 'SLOT_CONFLICT']);
    expect(sharedAppointments).toHaveLength(1);
  });

  it('reconciles uncertain OUTCOME_UNKNOWN from authoritative appointment store when response was lost', async () => {
    const sharedAppointments: Appointment[] = [];
    const op = makeConfirmedOp('recon-1', '2026-08-03T17:00:00.000Z');
    const service = buildBookingService(sharedAppointments);

    // 1. Acquire durable lock and simulate appointment created before response lost
    await store.acquireForExecution({
      operation: op,
      trustedContext: makeTrustedContext(),
    });
    await service['createAppointmentHandler']!.execute({
      commandId: 'cmd-recon-1',
      timestamp: new Date(baseNowIso),
      input: {
        clientId: op.snapshot.clientId,
        therapistId: op.snapshot.therapistId,
        roomId: op.snapshot.roomId,
        type: op.snapshot.serviceType,
        startTime: op.snapshot.startTimeIso,
        endTime: op.snapshot.endTimeIso,
      },
      trustedContext: makeTrustedContext(),
    });
    await store.recordOutcome({
      operationId: op.operationId,
      proposalHash: op.proposalHash,
      status: 'OUTCOME_UNKNOWN',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'TOOL_TIMEOUT',
      message: 'Response lost.',
    });

    // 2. Reconcile without creating a 2nd appointment
    const reconciled = await service.reconcileOperation({
      operation: { ...op, status: 'OUTCOME_UNKNOWN' },
      trustedContext: makeTrustedContext(),
    });

    expect(reconciled.status).toBe('ALREADY_COMPLETED');
    expect(reconciled.appointmentId).toBe(sharedAppointments[0]?.id.getValue());
    expect(sharedAppointments).toHaveLength(1);

    const durableRecord = await store.getOperationRecord({
      operationId: op.operationId,
      tenantId,
    });
    expect(durableRecord?.status).toBe('SUCCEEDED');
  });

  it('keeps OUTCOME_UNKNOWN conservatively when appointment was not created and rejects revoked authorization on recovery', async () => {
    const sharedAppointments: Appointment[] = [];
    const op = makeConfirmedOp('unknown-1', '2026-08-03T18:00:00.000Z');
    const service = buildBookingService(sharedAppointments);

    await store.acquireForExecution({
      operation: op,
      trustedContext: makeTrustedContext(),
    });
    await store.recordOutcome({
      operationId: op.operationId,
      proposalHash: op.proposalHash,
      status: 'OUTCOME_UNKNOWN',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'TOOL_TIMEOUT',
      message: 'Timed out.',
    });

    const reconciled = await service.reconcileOperation({
      operation: { ...op, status: 'OUTCOME_UNKNOWN' },
      trustedContext: makeTrustedContext(),
    });
    expect(reconciled.status).toBe('OUTCOME_UNKNOWN');

    // Revoked permissions on retry -> UNAUTHORIZED
    const unauth = await service.executeConfirmedBooking({
      operation: op,
      trustedContext: makeTrustedContext({ permissions: ['appointments.read'] }),
    });
    expect(unauth.status).toBe('UNAUTHORIZED');
  });
});
