import { PrismaClient } from '@prisma/client';
import {
  BusinessCalendarService,
  ConflictDetectionService,
  CreateRecurrenceSeriesCommand,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesCommand,
  EditFutureOccurrencesHandler,
  GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
  GenerateRecurringOccurrencesHandler,
  RecurrenceCommandOperationType,
  RecurrenceFrequency,
  Room,
  RoomId,
  TestClock,
  TherapistSchedule,
  WorkingHours,
} from '../../../index';
import {
  PrismaAppointmentRepository,
  PrismaRecurrenceIdempotencyAdapter,
  PrismaRecurrenceSeriesRepository,
  PrismaSchedulingUnitOfWork,
} from '../../../server';
import { Appointment } from '../../domain/appointment/appointment.aggregate';

const RUN_LIVE_PG_ROLLBACK = process.env.RUN_PG_RECURRENCE_ROLLBACK_TESTS === 'true';
const describeLivePg = RUN_LIVE_PG_ROLLBACK ? describe : describe.skip;

const TEST_TENANT = 'tenant-r455-rollback';
const PROTECTED_APPOINTMENT_ID = 'appt_1794326167014_b54pvhh';

function wrapAppointmentRepositoryForReplacementGenerationFailure(
  inner: PrismaAppointmentRepository,
  originalSeriesId: string,
  failOnReplacementSaveNumber: number,
): PrismaAppointmentRepository {
  let replacementSaves = 0;
  const origSave = inner.save.bind(inner);

  const proxy = Object.create(inner) as PrismaAppointmentRepository;
  proxy.save = async (appointment: Appointment): Promise<void> => {
    if (appointment.seriesId && appointment.seriesId !== originalSeriesId) {
      replacementSaves += 1;
      if (replacementSaves === failOnReplacementSaveNumber) {
        throw new Error(
          `Injected fault during replacement occurrence generation (save #${replacementSaves})`,
        );
      }
    }
    return origSave(appointment);
  };
  return proxy;
}

function wrapIdempotencyPortForPreMarkCompletedFailure(
  inner: PrismaRecurrenceIdempotencyAdapter,
): PrismaRecurrenceIdempotencyAdapter {
  const proxy = Object.create(inner) as PrismaRecurrenceIdempotencyAdapter;
  proxy.markCompleted = async (): Promise<void> => {
    throw new Error('Injected fault immediately before markCompleted');
  };
  return proxy;
}

function buildHandlers(
  prisma: PrismaClient,
  clock: TestClock,
  overrides?: {
    appointmentRepository?: PrismaAppointmentRepository;
    idempotencyPort?: PrismaRecurrenceIdempotencyAdapter;
  },
) {
  const unitOfWork = new PrismaSchedulingUnitOfWork(prisma);
  const seriesRepo = new PrismaRecurrenceSeriesRepository(prisma);
  const apptRepo = overrides?.appointmentRepository ?? new PrismaAppointmentRepository(prisma);
  const idempotencyPort =
    overrides?.idempotencyPort ?? new PrismaRecurrenceIdempotencyAdapter(prisma);

  const roomRepo = {
    findById: async (id: RoomId | string) =>
      Room.create({
        id: RoomId.create(typeof id === 'string' ? id : id.getValue()),
        name: 'Rollback Verify Room',
        capacity: 2,
      }),
    findAvailableRooms: async () => [],
    findAll: async () => [],
    save: async () => undefined,
  };
  const scheduleRepo = {
    findByTherapistId: async (therapistId: string) =>
      TherapistSchedule.create({
        therapistId,
        workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
        timezone: 'UTC',
      }),
    save: async () => undefined,
  };

  const conflictDetectionService = new ConflictDetectionService(
    new BusinessCalendarService(),
    apptRepo,
    scheduleRepo,
    roomRepo,
  );
  const generationHandler = new GenerateRecurringOccurrencesHandler(
    seriesRepo,
    apptRepo,
    conflictDetectionService,
    clock,
    unitOfWork,
  );
  const createHandler = new CreateRecurrenceSeriesHandler(
    seriesRepo,
    generationHandler,
    clock,
    unitOfWork,
    idempotencyPort,
  );
  const editFutureHandler = new EditFutureOccurrencesHandler(
    seriesRepo,
    apptRepo,
    generationHandler,
    clock,
    unitOfWork,
    idempotencyPort,
  );

  return { createHandler, editFutureHandler };
}

describeLivePg('PRO-05B.4.5.5 EditFuture Real PostgreSQL Rollback Completion', () => {
  let prisma: PrismaClient;
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));

  async function cleanupSyntheticData(): Promise<void> {
    await prisma.appointment.deleteMany({
      where: {
        OR: [{ tenantId: TEST_TENANT }, { clientId: { startsWith: 'r455_client_' } }],
      },
    });
    await prisma.recurrenceSeries.deleteMany({
      where: {
        OR: [{ tenantId: TEST_TENANT }, { clientId: { startsWith: 'r455_client_' } }],
      },
    });
    await prisma.recurrenceCommandIdempotency.deleteMany({
      where: { tenantId: TEST_TENANT },
    });
  }

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL ?? '';
    if (!dbUrl.includes('kinergy_tx_verify') || dbUrl.includes('kinergy_dev')) {
      throw new Error(
        `Refusing to run live PostgreSQL rollback suite against non-disposable DATABASE_URL: '${dbUrl}'`,
      );
    }

    prisma = new PrismaClient();
    const dbIdentity = await prisma.$queryRaw<Array<{ current_database: string }>>`
      SELECT current_database()
    `;
    if (dbIdentity[0]?.current_database !== 'kinergy_tx_verify') {
      throw new Error(
        `Expected connected database 'kinergy_tx_verify', got '${dbIdentity[0]?.current_database}'`,
      );
    }

    await cleanupSyntheticData();
  });

  afterAll(async () => {
    if (prisma) {
      await cleanupSyntheticData();
      await prisma.$disconnect();
    }
  });

  async function seedSeries(suffix: string) {
    const clientId = `r455_client_${suffix}`;
    const therapistId = `r455_therapist_${suffix}`;
    const roomId = `r455_room_${suffix}`;
    const { createHandler } = buildHandlers(prisma, clock);

    const createResult = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId,
          therapistId,
          roomId,
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          maxOccurrences: 3,
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          timezone: 'UTC',
          idempotencyKey: `r455-seed-${suffix}`,
        },
        undefined,
        undefined,
        { tenantId: TEST_TENANT, actorId: 'r455-actor' },
      ),
    );
    expect(createResult.isSuccess).toBe(true);
    const created = createResult.getValue();
    expect(created.initialGeneration.generatedCount).toBe(3);

    return {
      clientId,
      seriesId: created.series.id,
    };
  }

  it('Test A & C: rolls back atomically on failure during replacement occurrence generation, then succeeds and replays on retry', async () => {
    const { clientId, seriesId } = await seedSeries('test_a');
    const baselineApptCount = await prisma.appointment.count();
    const protectedBefore = await prisma.appointment.findUnique({
      where: { id: PROTECTED_APPOINTMENT_ID },
    });

    const seriesBefore = await prisma.recurrenceSeries.findUnique({ where: { id: seriesId } });
    const apptsBefore = await prisma.appointment.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(seriesBefore?.status).toBe('ACTIVE');
    expect(apptsBefore).toHaveLength(3);

    const failingApptRepo = wrapAppointmentRepositoryForReplacementGenerationFailure(
      new PrismaAppointmentRepository(prisma),
      seriesId,
      2,
    );
    const failingHandlers = buildHandlers(prisma, clock, {
      appointmentRepository: failingApptRepo,
    });

    const idempotencyKey = 'r455-ef-test-a-key';
    const commandInput = {
      seriesId,
      fromOccurrenceIndex: 1,
      fromDate: new Date('2026-08-10T00:00:00.000Z'),
      newLocalStartTime: { hour: 13, minute: 0 },
      idempotencyKey,
    };

    const failRes = await failingHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );

    expect(failRes.isSuccess).toBe(false);
    expect(failRes.getError()).toBe(GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE);
    expect(failRes.getError()).not.toContain('Injected fault');
    expect(failRes.getErrorDetails()).toMatchObject({
      code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
      message: GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
      category: 'INFRASTRUCTURE',
    });

    // Verify full atomic rollback
    const seriesAfterFail = await prisma.recurrenceSeries.findMany({ where: { clientId } });
    expect(seriesAfterFail).toHaveLength(1);
    expect(seriesAfterFail[0]?.id).toBe(seriesId);
    expect(seriesAfterFail[0]?.status).toBe('ACTIVE');
    expect(seriesAfterFail[0]?.version).toBe(seriesBefore?.version);

    const apptsAfterFail = await prisma.appointment.findMany({
      where: { clientId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(apptsAfterFail).toHaveLength(3);
    expect(
      apptsAfterFail.map((a) => ({
        id: a.id,
        status: a.status,
        tenantId: a.tenantId,
        ownershipStatus: a.ownershipStatus,
        legacyPractitionerLabel: a.legacyPractitionerLabel,
        seriesId: a.seriesId,
        occurrenceIndex: a.occurrenceIndex,
      })),
    ).toEqual(
      apptsBefore.map((a) => ({
        id: a.id,
        status: a.status,
        tenantId: a.tenantId,
        ownershipStatus: a.ownershipStatus,
        legacyPractitionerLabel: a.legacyPractitionerLabel,
        seriesId: a.seriesId,
        occurrenceIndex: a.occurrenceIndex,
      })),
    );

    expect(
      await prisma.recurrenceCommandIdempotency.count({
        where: {
          tenantId: TEST_TENANT,
          operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          idempotencyKey,
        },
      }),
    ).toBe(0);
    expect(await prisma.appointment.count()).toBe(baselineApptCount);
    expect(
      await prisma.appointment.findUnique({ where: { id: PROTECTED_APPOINTMENT_ID } }),
    ).toEqual(protectedBefore);

    // Test C: Retry after rollback
    const cleanHandlers = buildHandlers(prisma, clock);
    const retryRes = await cleanHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );
    expect(retryRes.isSuccess).toBe(true);
    const retryDto = retryRes.getValue();
    expect(retryDto.oldSeriesId).toBe(seriesId);
    expect(retryDto.cancelledAppointmentsCount).toBe(2);
    expect(retryDto.newSeriesGeneratedCount).toBe(2);

    const seriesAfterRetry = await prisma.recurrenceSeries.findMany({ where: { clientId } });
    expect(seriesAfterRetry).toHaveLength(2);
    const replacementSeries = seriesAfterRetry.find((s) => s.id === retryDto.newSeriesId);
    expect(replacementSeries?.status).toBe('ACTIVE');
    const replacementAppts = await prisma.appointment.findMany({
      where: { seriesId: retryDto.newSeriesId },
    });
    expect(replacementAppts).toHaveLength(2);

    const idemRow = await prisma.recurrenceCommandIdempotency.findUnique({
      where: {
        uq_recurrence_cmd_idempotency_scope: {
          tenantId: TEST_TENANT,
          operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          idempotencyKey,
        },
      },
    });
    expect(idemRow?.status).toBe('COMPLETED');
    expect(idemRow?.resultJson).toEqual(JSON.parse(JSON.stringify(retryDto)));

    // Replay again with same key and fingerprint
    const replayRes = await cleanHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );
    expect(replayRes.isSuccess).toBe(true);
    expect(replayRes.getValue()).toEqual(JSON.parse(JSON.stringify(retryDto)));
    expect(await prisma.recurrenceSeries.count({ where: { clientId } })).toBe(2);
    expect(await prisma.appointment.count({ where: { clientId } })).toBe(5);
  });

  it('Test B, C & D: rolls back atomically on failure immediately before markCompleted, succeeds & replays on retry, and rejects different fingerprint reuse', async () => {
    const { clientId, seriesId } = await seedSeries('test_b');
    const seriesBefore = await prisma.recurrenceSeries.findUnique({ where: { id: seriesId } });
    const apptsBefore = await prisma.appointment.findMany({
      where: { seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });

    const failingIdemPort = wrapIdempotencyPortForPreMarkCompletedFailure(
      new PrismaRecurrenceIdempotencyAdapter(prisma),
    );
    const failingHandlers = buildHandlers(prisma, clock, {
      idempotencyPort: failingIdemPort,
    });

    const idempotencyKey = 'r455-ef-test-b-key';
    const commandInput = {
      seriesId,
      fromOccurrenceIndex: 1,
      fromDate: new Date('2026-08-10T00:00:00.000Z'),
      newLocalStartTime: { hour: 14, minute: 0 },
      idempotencyKey,
    };

    const failRes = await failingHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );

    expect(failRes.isSuccess).toBe(false);
    expect(failRes.getError()).toContain('Injected fault immediately before markCompleted');

    // Verify full atomic rollback
    const seriesAfterFail = await prisma.recurrenceSeries.findMany({ where: { clientId } });
    expect(seriesAfterFail).toHaveLength(1);
    expect(seriesAfterFail[0]?.id).toBe(seriesId);
    expect(seriesAfterFail[0]?.status).toBe('ACTIVE');
    expect(seriesAfterFail[0]?.version).toBe(seriesBefore?.version);

    const apptsAfterFail = await prisma.appointment.findMany({
      where: { clientId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(apptsAfterFail).toHaveLength(3);
    expect(apptsAfterFail.map((a) => ({ id: a.id, status: a.status }))).toEqual(
      apptsBefore.map((a) => ({ id: a.id, status: a.status })),
    );

    expect(
      await prisma.recurrenceCommandIdempotency.count({
        where: {
          tenantId: TEST_TENANT,
          operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          idempotencyKey,
        },
      }),
    ).toBe(0);

    // Test C: Retry after rollback
    const cleanHandlers = buildHandlers(prisma, clock);
    const retryRes = await cleanHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );
    expect(retryRes.isSuccess).toBe(true);
    const retryDto = retryRes.getValue();
    expect(retryDto.cancelledAppointmentsCount).toBe(2);
    expect(retryDto.newSeriesGeneratedCount).toBe(2);

    const idemRow = await prisma.recurrenceCommandIdempotency.findUnique({
      where: {
        uq_recurrence_cmd_idempotency_scope: {
          tenantId: TEST_TENANT,
          operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          idempotencyKey,
        },
      },
    });
    expect(idemRow?.status).toBe('COMPLETED');
    expect(idemRow?.resultJson).toEqual(JSON.parse(JSON.stringify(retryDto)));

    // Replay again
    const replayRes = await cleanHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(commandInput, undefined, undefined, {
        tenantId: TEST_TENANT,
        actorId: 'r455-actor',
      }),
    );
    expect(replayRes.isSuccess).toBe(true);
    expect(replayRes.getValue()).toEqual(JSON.parse(JSON.stringify(retryDto)));

    // Test D: Different fingerprint reuse after completion
    const conflictRes = await cleanHandlers.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          ...commandInput,
          newLocalStartTime: { hour: 16, minute: 30 },
        },
        undefined,
        undefined,
        { tenantId: TEST_TENANT, actorId: 'r455-actor' },
      ),
    );
    expect(conflictRes.isSuccess).toBe(false);
    expect(conflictRes.getError()).toContain('was already used');
    expect(conflictRes.getError()).toContain('with different parameters');
    expect(await prisma.recurrenceSeries.count({ where: { clientId } })).toBe(2);
    expect(await prisma.appointment.count({ where: { clientId } })).toBe(5);
  });
});
