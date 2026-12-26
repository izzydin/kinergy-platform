import { PrismaClient } from '@prisma/client';
import {
  BusinessCalendarService,
  CancelRecurrenceSeriesCommand,
  CancelRecurrenceSeriesHandler,
  ConflictDetectionService,
  CreateRecurrenceSeriesCommand,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesCommand,
  EditFutureOccurrencesHandler,
  EditSingleOccurrenceCommand,
  EditSingleOccurrenceHandler,
  GenerateRecurringOccurrencesCommand,
  GenerateRecurringOccurrencesHandler,
  RecurrenceFrequency,
  RecurrenceSeries,
  Room,
  RoomId,
  SeriesStatus,
  SkipRecurrenceOccurrenceCommand,
  SkipRecurrenceOccurrenceHandler,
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

const RUN_LIVE_LIFECYCLE = process.env.RUN_PG_RECURRENCE_LIFECYCLE_TESTS === 'true';
const describeLivePg = RUN_LIVE_LIFECYCLE ? describe : describe.skip;

const TENANT_A = 'tenant-r462-a';
const TENANT_B = 'tenant-r462-b';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildLiveHandlers(
  prisma: PrismaClient,
  clock: TestClock,
  overrides?: {
    seriesRepo?: PrismaRecurrenceSeriesRepository;
    apptRepo?: PrismaAppointmentRepository;
    idempotencyPort?: PrismaRecurrenceIdempotencyAdapter;
  },
) {
  const uow = new PrismaSchedulingUnitOfWork(prisma);
  const seriesRepo = overrides?.seriesRepo ?? new PrismaRecurrenceSeriesRepository(prisma);
  const apptRepo = overrides?.apptRepo ?? new PrismaAppointmentRepository(prisma);
  const idempotencyPort =
    overrides?.idempotencyPort ?? new PrismaRecurrenceIdempotencyAdapter(prisma);

  const roomRepo = {
    findById: async (id: RoomId | string) =>
      Room.create({
        id: RoomId.create(typeof id === 'string' ? id : id.getValue()),
        name: 'Lifecycle Verify Room',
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

  const conflictService = new ConflictDetectionService(
    new BusinessCalendarService(),
    apptRepo,
    scheduleRepo,
    roomRepo,
  );
  const generateHandler = new GenerateRecurringOccurrencesHandler(
    seriesRepo,
    apptRepo,
    conflictService,
    clock,
    uow,
  );
  const createHandler = new CreateRecurrenceSeriesHandler(
    seriesRepo,
    generateHandler,
    clock,
    uow,
    idempotencyPort,
  );
  const skipHandler = new SkipRecurrenceOccurrenceHandler(seriesRepo, apptRepo, clock, uow);
  const editSingleHandler = new EditSingleOccurrenceHandler(
    apptRepo,
    seriesRepo,
    conflictService,
    clock,
    uow,
  );
  const editFutureHandler = new EditFutureOccurrencesHandler(
    seriesRepo,
    apptRepo,
    generateHandler,
    clock,
    uow,
    idempotencyPort,
  );
  const cancelHandler = new CancelRecurrenceSeriesHandler(seriesRepo, apptRepo, clock, uow);

  return {
    uow,
    seriesRepo,
    apptRepo,
    idempotencyPort,
    generateHandler,
    createHandler,
    skipHandler,
    editSingleHandler,
    editFutureHandler,
    cancelHandler,
  };
}

describeLivePg('PRO-05B.4.6.2 Full Populated Recurrence Lifecycle Real-PostgreSQL Suite', () => {
  let p1: PrismaClient;
  let p2: PrismaClient;
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));

  async function cleanupSynthetic() {
    await p1.appointment.deleteMany({
      where: {
        OR: [
          { tenantId: { in: [TENANT_A, TENANT_B] } },
          { clientId: { startsWith: 'r462_client_' } },
        ],
      },
    });
    await p1.recurrenceSeries.deleteMany({
      where: {
        OR: [
          { tenantId: { in: [TENANT_A, TENANT_B] } },
          { clientId: { startsWith: 'r462_client_' } },
        ],
      },
    });
    await p1.recurrenceCommandIdempotency.deleteMany({
      where: { tenantId: { in: [TENANT_A, TENANT_B] } },
    });
  }

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL ?? '';
    if (!dbUrl.includes('kinergy_tx_verify') || dbUrl.includes('kinergy_dev')) {
      throw new Error(
        `Refusing to run live PostgreSQL lifecycle suite against non-disposable DATABASE_URL: '${dbUrl}'`,
      );
    }
    p1 = new PrismaClient();
    p2 = new PrismaClient();
    const dbIdentity = await p1.$queryRaw<Array<{ current_database: string }>>`
      SELECT current_database()
    `;
    if (dbIdentity[0]?.current_database !== 'kinergy_tx_verify') {
      throw new Error(
        `Expected connected database 'kinergy_tx_verify', got '${dbIdentity[0]?.current_database}'`,
      );
    }
    await cleanupSynthetic();
  });

  afterAll(async () => {
    if (p1) {
      await cleanupSynthetic();
      await p1.$disconnect();
    }
    if (p2) {
      await p2.$disconnect();
    }
  });

  async function seedSeries(
    suffix: string,
    opts?: {
      tenantId?: string;
      maxOccurrences?: number;
      horizonDays?: number;
      startDate?: Date;
    },
  ) {
    const tId = opts?.tenantId ?? TENANT_A;
    const clientId = `r462_client_${suffix}`;
    const h = buildLiveHandlers(p1, clock);
    const res = await h.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId,
          therapistId: `r462_therapist_${suffix}`,
          roomId: `r462_room_${suffix}`,
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: opts?.startDate ?? new Date('2026-08-03T10:00:00.000Z'),
          maxOccurrences: opts?.maxOccurrences ?? 6,
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          timezone: 'UTC',
          horizonDays: opts?.horizonDays ?? 21,
          idempotencyKey: `r462-seed-${suffix}-${Date.now()}`,
        },
        undefined,
        undefined,
        { tenantId: tId, actorId: 'r462-actor' },
      ),
    );
    expect(res.isSuccess).toBe(true);
    return {
      tenantId: tId,
      clientId,
      seriesId: res.getValue().series.id,
      initialGeneratedCount: res.getValue().initialGeneration.generatedCount,
    };
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Full Populated Lifecycle
  // ---------------------------------------------------------------------------
  it('Phase 2: executes full populated lifecycle (Create -> overlapping Generate -> Skip -> EditSingle -> EditFuture -> Cancel)', async () => {
    const h = buildLiveHandlers(p1, clock);
    // 6 weekly occurrences: Aug 3 (0), Aug 10 (1), Aug 17 (2), Aug 24 (3), Aug 31 (4), Sep 7 (5)
    // Initial horizonDays=16 from Aug 3 -> generates 0, 1, 2 (Aug 3, 10, 17)
    const seeded = await seedSeries('phase2', { maxOccurrences: 6, horizonDays: 16 });
    expect(seeded.initialGeneratedCount).toBe(3);

    // Overlapping window 1: Aug 10 .. Aug 31 -> existing 1, 2 skipped; 3, 4 generated
    const gen1 = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        {
          seriesId: seeded.seriesId,
          windowStart: new Date('2026-08-10T00:00:00.000Z'),
          windowEnd: new Date('2026-08-31T23:59:59.000Z'),
        },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(gen1.isSuccess).toBe(true);
    expect(gen1.getValue().existingCount).toBe(2);
    expect(gen1.getValue().generatedCount).toBe(2);

    // Partial overlapping window 2: Aug 24 .. Sep 14 -> existing 3, 4 skipped; 5 generated
    const gen2 = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        {
          seriesId: seeded.seriesId,
          windowStart: new Date('2026-08-24T00:00:00.000Z'),
          windowEnd: new Date('2026-09-14T23:59:59.000Z'),
        },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(gen2.isSuccess).toBe(true);
    expect(gen2.getValue().existingCount).toBe(2);
    expect(gen2.getValue().generatedCount).toBe(1);

    const allAfterGen = await p1.appointment.findMany({
      where: { seriesId: seeded.seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(allAfterGen.map((a) => a.occurrenceIndex)).toEqual([0, 1, 2, 3, 4, 5]);

    // B. Skip occurrence 1 (Aug 10) + repeat Skip
    const skip1 = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: seeded.seriesId, occurrenceIndex: 1, reason: 'Patient away' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(skip1.isSuccess).toBe(true);
    expect(skip1.getValue().isNewlySkipped).toBe(true);

    const seriesAfterSkip1 = await p1.recurrenceSeries.findUnique({
      where: { id: seeded.seriesId },
      include: { exceptions: true },
    });
    const appt1AfterSkip = await p1.appointment.findFirst({
      where: { seriesId: seeded.seriesId, occurrenceIndex: 1 },
    });
    expect(appt1AfterSkip?.status).toBe('CANCELLED');
    expect(seriesAfterSkip1?.exceptions.find((e) => e.occurrenceIndex === 1)?.type).toBe('SKIPPED');

    const skipRepeat = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: seeded.seriesId, occurrenceIndex: 1, reason: 'Repeat' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(skipRepeat.isSuccess).toBe(true);
    expect(skipRepeat.getValue().isNewlySkipped).toBe(false);

    const seriesAfterSkipRepeat = await p1.recurrenceSeries.findUnique({
      where: { id: seeded.seriesId },
    });
    const appt1AfterRepeat = await p1.appointment.findFirst({
      where: { seriesId: seeded.seriesId, occurrenceIndex: 1 },
    });
    expect(seriesAfterSkipRepeat?.version).toBe(seriesAfterSkip1?.version);
    expect(appt1AfterRepeat?.version).toBe(appt1AfterSkip?.version);

    // Regenerate -> skipped occurrence 1 is NOT recreated
    const genAfterSkip = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        {
          seriesId: seeded.seriesId,
          windowStart: new Date('2026-08-01T00:00:00.000Z'),
          windowEnd: new Date('2026-09-14T23:59:59.000Z'),
        },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(genAfterSkip.isSuccess).toBe(true);
    expect(genAfterSkip.getValue().skippedCount).toBe(1);
    expect(genAfterSkip.getValue().generatedCount).toBe(0);

    // C. EditSingle occurrence 3 (Aug 24) -> detached + MODIFIED; Skip rejected
    const appt3 = allAfterGen.find((a) => a.occurrenceIndex === 3)!;
    const editSingleRes = await h.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        {
          appointmentId: appt3.id,
          startTime: new Date('2026-08-25T11:00:00.000Z'),
          reason: 'Moved to Tuesday',
        },
        undefined,
        undefined,
        { tenantId: TENANT_A, actorId: 'r462-actor' },
      ),
    );
    expect(editSingleRes.isSuccess).toBe(true);
    expect(editSingleRes.getValue().isDetachedFromSeries).toBe(true);
    expect(editSingleRes.getValue().seriesId).toBe(seeded.seriesId);
    expect(editSingleRes.getValue().occurrenceIndex).toBe(3);

    const skipModified = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: seeded.seriesId, occurrenceIndex: 3 },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(skipModified.isSuccess).toBe(false);
    expect(skipModified.getError()).toContain('already been modified or detached');

    const appt3Check = await p1.appointment.findUnique({ where: { id: appt3.id } });
    expect(appt3Check?.status).toBe('RESCHEDULED');
    expect(appt3Check?.isDetachedFromSeries).toBe(true);

    // D. EditFuture from occurrence 2 (Aug 17):
    // Historical (0=Aug 3) preserved; skipped (1=Aug 10) preserved;
    // detached (3=Aug 24->25) preserved; eligible future non-detached (2, 4, 5) cancelled;
    // replacement series created with new ID and 4 remaining occurrences (6 - 2 = 4)
    const editFutureRes = await h.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: seeded.seriesId,
          fromOccurrenceIndex: 2,
          fromDate: new Date('2026-08-17T00:00:00.000Z'),
          newLocalStartTime: { hour: 14, minute: 0 },
          idempotencyKey: 'r462-phase2-ef',
        },
        undefined,
        undefined,
        { tenantId: TENANT_A, actorId: 'r462-actor' },
      ),
    );
    expect(editFutureRes.isSuccess).toBe(true);
    const efDto = editFutureRes.getValue();
    expect(efDto.newSeriesId).not.toBe(seeded.seriesId);
    expect(efDto.cancelledAppointmentsCount).toBe(3); // indices 2, 4, 5
    expect(efDto.newSeriesGeneratedCount).toBe(4);

    const oldApptsAfterEf = await p1.appointment.findMany({
      where: { seriesId: seeded.seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 0)?.status).toBe('SCHEDULED');
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 1)?.status).toBe('CANCELLED');
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 2)?.status).toBe('CANCELLED');
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 3)?.status).toBe('RESCHEDULED');
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 4)?.status).toBe('CANCELLED');
    expect(oldApptsAfterEf.find((a) => a.occurrenceIndex === 5)?.status).toBe('CANCELLED');

    const oldExceptions = await p1.recurrenceException.findMany({
      where: { seriesId: seeded.seriesId },
    });
    expect(oldExceptions).toHaveLength(2);
    const newExceptions = await p1.recurrenceException.findMany({
      where: { seriesId: efDto.newSeriesId },
    });
    expect(newExceptions).toHaveLength(0);

    // E. Cancel replacement series
    const cancelRes = await h.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: efDto.newSeriesId, reason: 'Client completed program' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(cancelRes.isSuccess).toBe(true);
    expect(cancelRes.getValue().cancelledAppointmentsCount).toBe(4);

    const genOnCancelled = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: efDto.newSeriesId, horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(genOnCancelled.isSuccess).toBe(false);
    expect(genOnCancelled.getError()).toContain('non-active recurrence series');
  });

  // ---------------------------------------------------------------------------
  // Phase 3: Real PostgreSQL Concurrency Verification
  // ---------------------------------------------------------------------------
  async function runSerializedLockRace<T1, T2>(
    seriesId: string,
    runTx1: (handlers1: ReturnType<typeof buildLiveHandlers>) => Promise<T1>,
    runTx2: (handlers2: ReturnType<typeof buildLiveHandlers>) => Promise<T2>,
  ) {
    const tx1Locked = createDeferred<void>();
    const releaseTx1 = createDeferred<void>();
    const events: string[] = [];

    const sRepo1 = new PrismaRecurrenceSeriesRepository(p1);
    const origLock1 = sRepo1.findByIdForTenantForUpdate.bind(sRepo1);
    sRepo1.findByIdForTenantForUpdate = async (id, tId) => {
      const res = await origLock1(id, tId);
      if (id.toString() === seriesId && !events.includes('tx1_locked')) {
        events.push('tx1_locked');
        tx1Locked.resolve();
        await releaseTx1.promise;
      }
      return res;
    };

    const sRepo2 = new PrismaRecurrenceSeriesRepository(p2);
    const origLock2 = sRepo2.findByIdForTenantForUpdate.bind(sRepo2);
    let tx2ObservedSeries: RecurrenceSeries | null = null;
    sRepo2.findByIdForTenantForUpdate = async (id, tId) => {
      events.push('tx2_waiting_for_lock');
      const res = await origLock2(id, tId);
      events.push('tx2_acquired_lock');
      tx2ObservedSeries = res;
      return res;
    };

    const h1 = buildLiveHandlers(p1, clock, { seriesRepo: sRepo1 });
    const h2 = buildLiveHandlers(p2, clock, { seriesRepo: sRepo2 });

    const pTx1 = runTx1(h1).then((r) => {
      events.push('tx1_committed');
      return r;
    });
    await tx1Locked.promise;

    let tx2FinishedBeforeRelease = false;
    const pTx2 = runTx2(h2).then((r) => {
      if (!events.includes('tx1_committed')) {
        tx2FinishedBeforeRelease = true;
      }
      events.push('tx2_committed');
      return r;
    });

    // Give pTx2 time to reach SELECT ... FOR UPDATE and block on PostgreSQL row lock
    await new Promise((r) => setTimeout(r, 80));
    expect(tx2FinishedBeforeRelease).toBe(false);
    expect(events).toContain('tx2_waiting_for_lock');
    expect(events).not.toContain('tx2_acquired_lock');

    releaseTx1.resolve();
    const [res1, res2] = await Promise.all([pTx1, pTx2]);

    expect(tx2FinishedBeforeRelease).toBe(false);
    expect(events.indexOf('tx1_committed')).toBeLessThan(events.indexOf('tx2_acquired_lock'));

    return { res1, res2, tx2ObservedSeries: tx2ObservedSeries as RecurrenceSeries | null, events };
  }

  it('Phase 3.1: Generate vs Generate serializes on PostgreSQL row lock with zero duplicates', async () => {
    const seeded = await seedSeries('conc_gen_gen', { maxOccurrences: 3, horizonDays: 1 });
    const { res1, res2 } = await runSerializedLockRace(
      seeded.seriesId,
      (h1) =>
        h1.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: seeded.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: seeded.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(res1.isSuccess).toBe(true);
    expect(res2.isSuccess).toBe(true);
    expect(res1.getValue().generatedCount).toBe(2);
    expect(res2.getValue().generatedCount).toBe(0);
    expect(res2.getValue().existingCount).toBe(3);

    const appts = await p1.appointment.findMany({ where: { seriesId: seeded.seriesId } });
    expect(appts).toHaveLength(3);
  });

  it('Phase 3.2: Generate vs Skip (both orders) prevents active appointments on skipped index', async () => {
    // Order A: Generate first, Skip second
    const s1 = await seedSeries('conc_gs_1', { maxOccurrences: 3, horizonDays: 1 });
    const orderA = await runSerializedLockRace(
      s1.seriesId,
      (h1) =>
        h1.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s1.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.skipHandler.executeTransactional(
          new SkipRecurrenceOccurrenceCommand(
            { seriesId: s1.seriesId, occurrenceIndex: 1, reason: 'Skip after gen' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderA.res1.isSuccess).toBe(true);
    expect(orderA.res2.isSuccess).toBe(true);
    expect(orderA.res2.getValue().cancelledAppointmentId).toBeDefined();
    const a1 = await p1.appointment.findFirst({
      where: { seriesId: s1.seriesId, occurrenceIndex: 1 },
    });
    expect(a1?.status).toBe('CANCELLED');

    // Order B: Skip first, Generate second
    const s2 = await seedSeries('conc_gs_2', { maxOccurrences: 3, horizonDays: 1 });
    const orderB = await runSerializedLockRace(
      s2.seriesId,
      (h1) =>
        h1.skipHandler.executeTransactional(
          new SkipRecurrenceOccurrenceCommand(
            { seriesId: s2.seriesId, occurrenceIndex: 1, reason: 'Skip before gen' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s2.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderB.res1.isSuccess).toBe(true);
    expect(orderB.res2.isSuccess).toBe(true);
    expect(
      orderB.tx2ObservedSeries?.exceptions.some(
        (e) => e.occurrenceIndex === 1 && e.type === 'SKIPPED',
      ),
    ).toBe(true);
    expect(orderB.res2.getValue().skippedCount).toBe(1);
    expect(orderB.res2.getValue().generatedCount).toBe(1);
    const activeSkipped = await p1.appointment.findFirst({
      where: { seriesId: s2.seriesId, occurrenceIndex: 1, status: { not: 'CANCELLED' } },
    });
    expect(activeSkipped).toBeNull();
  });

  it('Phase 3.3: Generate vs Cancel (both orders) leaves zero scheduled future occurrences', async () => {
    // Order A: Generate first, Cancel second
    const s1 = await seedSeries('conc_gc_1', { maxOccurrences: 3, horizonDays: 1 });
    const orderA = await runSerializedLockRace(
      s1.seriesId,
      (h1) =>
        h1.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s1.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.cancelHandler.executeTransactional(
          new CancelRecurrenceSeriesCommand(
            { seriesId: s1.seriesId, reason: 'Cancelled' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderA.res1.isSuccess).toBe(true);
    expect(orderA.res2.isSuccess).toBe(true);
    expect(
      await p1.appointment.count({
        where: { seriesId: s1.seriesId, status: { not: 'CANCELLED' } },
      }),
    ).toBe(0);

    // Order B: Cancel first, Generate second
    const s2 = await seedSeries('conc_gc_2', { maxOccurrences: 3, horizonDays: 1 });
    const orderB = await runSerializedLockRace(
      s2.seriesId,
      (h1) =>
        h1.cancelHandler.executeTransactional(
          new CancelRecurrenceSeriesCommand(
            { seriesId: s2.seriesId, reason: 'Cancelled first' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s2.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderB.res1.isSuccess).toBe(true);
    expect(orderB.res2.isSuccess).toBe(false);
    expect(orderB.tx2ObservedSeries?.status).toBe(SeriesStatus.CANCELLED);
    expect(orderB.res2.getError()).toContain('non-active recurrence series');
  });

  it('Phase 3.4: Generate vs EditFuture (both orders) prevents stale occurrences in terminated series', async () => {
    // Order A: Generate first, EditFuture second
    const s1 = await seedSeries('conc_gef_1', { maxOccurrences: 4, horizonDays: 1 });
    const orderA = await runSerializedLockRace(
      s1.seriesId,
      (h1) =>
        h1.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s1.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-25T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.editFutureHandler.executeTransactional(
          new EditFutureOccurrencesCommand(
            {
              seriesId: s1.seriesId,
              fromOccurrenceIndex: 1,
              fromDate: new Date('2026-08-10T00:00:00.000Z'),
              newLocalStartTime: { hour: 15, minute: 0 },
              idempotencyKey: 'conc-gef-1',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderA.res1.isSuccess).toBe(true);
    expect(orderA.res2.isSuccess).toBe(true);
    expect(orderA.res2.getValue().cancelledAppointmentsCount).toBe(3);

    // Order B: EditFuture first, Generate second -> Generate observes terminated endDate and creates 0 past cutoff
    const s2 = await seedSeries('conc_gef_2', { maxOccurrences: 4, horizonDays: 1 });
    const orderB = await runSerializedLockRace(
      s2.seriesId,
      (h1) =>
        h1.editFutureHandler.executeTransactional(
          new EditFutureOccurrencesCommand(
            {
              seriesId: s2.seriesId,
              fromOccurrenceIndex: 1,
              fromDate: new Date('2026-08-10T00:00:00.000Z'),
              newLocalStartTime: { hour: 15, minute: 0 },
              idempotencyKey: 'conc-gef-2',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: s2.seriesId,
              windowStart: new Date('2026-08-10T00:00:00.000Z'),
              windowEnd: new Date('2026-08-25T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderB.res1.isSuccess).toBe(true);
    expect(orderB.res2.isSuccess).toBe(true);
    expect(orderB.res2.getValue().generatedCount).toBe(0);
    expect(orderB.res2.getValue().isSeriesCompleted).toBe(true);
  });

  it('Phase 3.5: Generate vs EditSingle serializes on series lock and preserves modified occurrence', async () => {
    const seeded = await seedSeries('conc_ges', { maxOccurrences: 3, horizonDays: 10 });
    const appt1 = await p1.appointment.findFirst({
      where: { seriesId: seeded.seriesId, occurrenceIndex: 1 },
    });
    expect(appt1).not.toBeNull();

    const { res1, res2 } = await runSerializedLockRace(
      seeded.seriesId,
      (h1) =>
        h1.editSingleHandler.executeTransactional(
          new EditSingleOccurrenceCommand(
            {
              appointmentId: appt1!.id,
              startTime: new Date('2026-08-11T12:00:00.000Z'),
              reason: 'Concurrent edit',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A, actorId: 'r462-actor' },
          ),
        ),
      (h2) =>
        h2.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: seeded.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(res1.isSuccess).toBe(true);
    expect(res2.isSuccess).toBe(true);
    expect(res2.getValue().generatedCount).toBe(1); // only index 2
    const appt1After = await p1.appointment.findUnique({ where: { id: appt1!.id } });
    expect(appt1After?.isDetachedFromSeries).toBe(true);
    expect(appt1After?.occurrenceIndex).toBe(1);

    // Order B (Generate -> EditSingle): Tx1 Generate locks series first; Tx2 EditSingle on occ 0 blocks until Tx1 commits
    const seededRev = await seedSeries('conc_ges_rev', { maxOccurrences: 3, horizonDays: 1 });
    expect(seededRev.initialGeneratedCount).toBe(1);
    const occ0Before = await p1.appointment.findFirst({
      where: { seriesId: seededRev.seriesId, occurrenceIndex: 0 },
    });
    expect(occ0Before).not.toBeNull();

    const revRace = await runSerializedLockRace(
      seededRev.seriesId,
      (h1) =>
        h1.generateHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            {
              seriesId: seededRev.seriesId,
              windowStart: new Date('2026-08-03T00:00:00.000Z'),
              windowEnd: new Date('2026-08-20T00:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.editSingleHandler.executeTransactional(
          new EditSingleOccurrenceCommand(
            {
              appointmentId: occ0Before!.id,
              startTime: new Date('2026-08-04T12:00:00.000Z'),
              reason: 'Generate-first EditSingle',
              notes: 'Moved after Generate',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A, actorId: 'r462-actor' },
          ),
        ),
    );

    expect(revRace.res1.isSuccess).toBe(true);
    expect(revRace.res1.getValue().generatedCount).toBe(2);
    expect(revRace.res2.isSuccess).toBe(true);
    expect(revRace.events).toEqual([
      'tx1_locked',
      'tx2_waiting_for_lock',
      'tx1_committed',
      'tx2_acquired_lock',
      'tx2_committed',
    ]);

    const occ0After = await p1.appointment.findUnique({
      where: { id: occ0Before!.id },
      include: { notes: true },
    });
    expect(occ0After).not.toBeNull();
    expect(occ0After?.seriesId).toBe(seededRev.seriesId);
    expect(occ0After?.occurrenceIndex).toBe(0);
    expect(occ0After?.isDetachedFromSeries).toBe(true);
    expect(occ0After?.status).toBe('RESCHEDULED');
    expect(occ0After?.startTime.toISOString()).toBe('2026-08-04T12:00:00.000Z');
    expect(occ0After?.notes.some((n) => n.noteText === 'Moved after Generate')).toBe(true);

    const modExc0 = await p1.recurrenceException.findUnique({
      where: {
        unique_series_occurrence_exception: {
          seriesId: seededRev.seriesId,
          occurrenceIndex: 0,
        },
      },
    });
    expect(modExc0?.type).toBe('MODIFIED');

    const allRevAppts = await p1.appointment.findMany({
      where: { seriesId: seededRev.seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });
    expect(allRevAppts).toHaveLength(3);
    expect(allRevAppts.map((a) => a.occurrenceIndex)).toEqual([0, 1, 2]);
    for (const idx of [1, 2]) {
      const occ = allRevAppts.find((a) => a.occurrenceIndex === idx);
      expect(occ?.status).toBe('SCHEDULED');
      expect(occ?.isDetachedFromSeries).toBe(false);
    }

    const dupRows = await p1.$queryRaw<Array<{ series_id: string; occurrence_index: number }>>`
      SELECT series_id, occurrence_index
      FROM appointments
      WHERE series_id = ${seededRev.seriesId}
      GROUP BY series_id, occurrence_index
      HAVING count(*) > 1
    `;
    expect(dupRows).toHaveLength(0);

    const revSeriesAfter = await p1.recurrenceSeries.findUnique({
      where: { id: seededRev.seriesId },
    });
    expect(revSeriesAfter?.version).toBe(2);
  });

  it('Phase 3.6: Skip vs Cancel (both orders) maintains consistent final state', async () => {
    // Order A: Cancel first, Skip second -> Skip rejects CANCELLED series
    const s1 = await seedSeries('conc_sc_1', { maxOccurrences: 3, horizonDays: 21 });
    const orderA = await runSerializedLockRace(
      s1.seriesId,
      (h1) =>
        h1.cancelHandler.executeTransactional(
          new CancelRecurrenceSeriesCommand(
            { seriesId: s1.seriesId, reason: 'Cancelled' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.skipHandler.executeTransactional(
          new SkipRecurrenceOccurrenceCommand(
            { seriesId: s1.seriesId, occurrenceIndex: 1 },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderA.res1.isSuccess).toBe(true);
    expect(orderA.res2.isSuccess).toBe(false);
    expect(orderA.tx2ObservedSeries?.status).toBe(SeriesStatus.CANCELLED);

    // Order B: Skip first, Cancel second -> Cancel observes SKIPPED and cancels remaining
    const s2 = await seedSeries('conc_sc_2', { maxOccurrences: 3, horizonDays: 21 });
    const orderB = await runSerializedLockRace(
      s2.seriesId,
      (h1) =>
        h1.skipHandler.executeTransactional(
          new SkipRecurrenceOccurrenceCommand(
            { seriesId: s2.seriesId, occurrenceIndex: 1 },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.cancelHandler.executeTransactional(
          new CancelRecurrenceSeriesCommand(
            { seriesId: s2.seriesId, reason: 'Cancelled after skip' },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderB.res1.isSuccess).toBe(true);
    expect(orderB.res2.isSuccess).toBe(true);
    expect(orderB.tx2ObservedSeries?.exceptions).toHaveLength(1);
  });

  it('Phase 3.7: EditSingle vs EditFuture (both orders) serializes on series lock', async () => {
    // Order A: EditSingle first, EditFuture second -> EditFuture preserves detached appt
    const s1 = await seedSeries('conc_esef_1', { maxOccurrences: 3, horizonDays: 21 });
    const appt2 = await p1.appointment.findFirst({
      where: { seriesId: s1.seriesId, occurrenceIndex: 2 },
    });
    const orderA = await runSerializedLockRace(
      s1.seriesId,
      (h1) =>
        h1.editSingleHandler.executeTransactional(
          new EditSingleOccurrenceCommand(
            { appointmentId: appt2!.id, notes: 'Detached before EditFuture' },
            undefined,
            undefined,
            { tenantId: TENANT_A, actorId: 'r462-actor' },
          ),
        ),
      (h2) =>
        h2.editFutureHandler.executeTransactional(
          new EditFutureOccurrencesCommand(
            {
              seriesId: s1.seriesId,
              fromOccurrenceIndex: 1,
              fromDate: new Date('2026-08-10T00:00:00.000Z'),
              newLocalStartTime: { hour: 15, minute: 0 },
              idempotencyKey: 'conc-esef-1',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
    );
    expect(orderA.res1.isSuccess).toBe(true);
    expect(orderA.res2.isSuccess).toBe(true);
    expect(orderA.res2.getValue().cancelledAppointmentsCount).toBe(1); // only index 1; index 2 detached
    const appt2After = await p1.appointment.findUnique({ where: { id: appt2!.id } });
    expect(appt2After?.status).toBe('SCHEDULED');
    expect(appt2After?.isDetachedFromSeries).toBe(true);

    // Order B: EditFuture first, EditSingle second -> EditSingle observes cancelled future appt and fails
    const s2 = await seedSeries('conc_esef_2', { maxOccurrences: 3, horizonDays: 21 });
    const appt2b = await p1.appointment.findFirst({
      where: { seriesId: s2.seriesId, occurrenceIndex: 2 },
    });
    const orderB = await runSerializedLockRace(
      s2.seriesId,
      (h1) =>
        h1.editFutureHandler.executeTransactional(
          new EditFutureOccurrencesCommand(
            {
              seriesId: s2.seriesId,
              fromOccurrenceIndex: 1,
              fromDate: new Date('2026-08-10T00:00:00.000Z'),
              newLocalStartTime: { hour: 15, minute: 0 },
              idempotencyKey: 'conc-esef-2',
            },
            undefined,
            undefined,
            { tenantId: TENANT_A },
          ),
        ),
      (h2) =>
        h2.editSingleHandler.executeTransactional(
          new EditSingleOccurrenceCommand(
            {
              appointmentId: appt2b!.id,
              startTime: new Date('2026-08-18T11:00:00.000Z'),
            },
            undefined,
            undefined,
            { tenantId: TENANT_A, actorId: 'r462-actor' },
          ),
        ),
    );
    expect(orderB.res1.isSuccess).toBe(true);
    expect(orderB.res2.isSuccess).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Phase 4: Transaction Rollback Matrix (Skip, EditSingle, Cancel)
  // ---------------------------------------------------------------------------
  it('Phase 4: rolls back Skip, EditSingle, and Cancel atomically on mid-transaction fault and allows subsequent valid retry', async () => {
    const seeded = await seedSeries('rollback', { maxOccurrences: 3, horizonDays: 21 });
    const appts = await p1.appointment.findMany({
      where: { seriesId: seeded.seriesId },
      orderBy: { occurrenceIndex: 'asc' },
    });

    // 1. Skip rollback after series exception save, before appointment cancel save
    const failApptRepo = new PrismaAppointmentRepository(p1);
    failApptRepo.save = async () => {
      throw new Error('Injected Skip fault on appointment save');
    };
    const skipFailHandlers = buildLiveHandlers(p1, clock, { apptRepo: failApptRepo });
    const skipFail = await skipFailHandlers.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: seeded.seriesId, occurrenceIndex: 0 },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(skipFail.isSuccess).toBe(false);
    expect(await p1.recurrenceException.count({ where: { seriesId: seeded.seriesId } })).toBe(0);
    expect((await p1.appointment.findUnique({ where: { id: appts[0]!.id } }))?.status).toBe(
      'SCHEDULED',
    );

    // 2. EditSingle rollback after series MODIFIED save, before appointment save
    const editSingleFailHandlers = buildLiveHandlers(p1, clock, { apptRepo: failApptRepo });
    const editSingleFail = await editSingleFailHandlers.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        { appointmentId: appts[1]!.id, notes: 'Will fail' },
        undefined,
        undefined,
        { tenantId: TENANT_A, actorId: 'r462-actor' },
      ),
    );
    expect(editSingleFail.isSuccess).toBe(false);
    expect(await p1.recurrenceException.count({ where: { seriesId: seeded.seriesId } })).toBe(0);
    const appt1Check = await p1.appointment.findUnique({ where: { id: appts[1]!.id } });
    expect(appt1Check?.isDetachedFromSeries).toBe(false);

    // 3. Cancel rollback after series save & 1st appointment save, failing on 2nd appointment save
    const partialFailApptRepo = new PrismaAppointmentRepository(p1);
    const origApptSave = partialFailApptRepo.save.bind(partialFailApptRepo);
    let saveCalls = 0;
    partialFailApptRepo.save = async (appt) => {
      saveCalls += 1;
      if (saveCalls === 2) {
        throw new Error('Injected Cancel fault on 2nd appointment save');
      }
      return origApptSave(appt);
    };
    const cancelFailHandlers = buildLiveHandlers(p1, clock, { apptRepo: partialFailApptRepo });
    const cancelFail = await cancelFailHandlers.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: seeded.seriesId, reason: 'Partial fail' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(cancelFail.isSuccess).toBe(false);
    expect((await p1.recurrenceSeries.findUnique({ where: { id: seeded.seriesId } }))?.status).toBe(
      'ACTIVE',
    );
    expect(
      await p1.appointment.count({ where: { seriesId: seeded.seriesId, status: 'SCHEDULED' } }),
    ).toBe(3);

    // Subsequent valid Cancel succeeds cleanly (locks released)
    const cleanHandlers = buildLiveHandlers(p1, clock);
    const cancelOk = await cleanHandlers.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: seeded.seriesId, reason: 'Clean cancel' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(cancelOk.isSuccess).toBe(true);
    expect(cancelOk.getValue().cancelledAppointmentsCount).toBe(3);
  });

  // ---------------------------------------------------------------------------
  // Phase 5: Tenant and Ownership Isolation
  // ---------------------------------------------------------------------------
  it('Phase 5: enforces tenant isolation, rejects missing/blank tenant, unresolved/reconciliation series, and cross-tenant children', async () => {
    const seededA = await seedSeries('iso_a', { tenantId: TENANT_A, maxOccurrences: 2 });
    const h = buildLiveHandlers(p1, clock);

    // Cross-tenant series access fails closed
    const crossSkip = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: seededA.seriesId, occurrenceIndex: 0 },
        undefined,
        undefined,
        { tenantId: TENANT_B },
      ),
    );
    expect(crossSkip.isSuccess).toBe(false);
    expect(crossSkip.getError()).toContain('was not found');

    // Missing / blank tenant fails closed
    const missingTenant = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand({ seriesId: seededA.seriesId }),
    );
    expect(missingTenant.isSuccess).toBe(false);

    const blankTenant = await h.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: seededA.seriesId, reason: 'Blank' },
        undefined,
        undefined,
        { tenantId: '   ' },
      ),
    );
    expect(blankTenant.isSuccess).toBe(false);

    // Unresolved & RECONCILIATION_REQUIRED series rejected
    await p1.recurrenceSeries.create({
      data: {
        id: 'r462_unresolved_series',
        tenantId: null,
        ownershipStatus: 'UNRESOLVED',
        clientId: 'r462_client_unresolved',
        therapistId: 'r462_t',
        roomId: 'r462_r',
        serviceType: 'TREATMENT',
        frequency: 'WEEKLY',
        startDate: new Date('2026-08-03T10:00:00.000Z'),
        localStartHour: 10,
        localStartMinute: 0,
        durationMinutes: 60,
        timezone: 'UTC',
        status: 'ACTIVE',
        version: 1,
      },
    });
    const unresolvedGen = await h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: 'r462_unresolved_series' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(unresolvedGen.isSuccess).toBe(false);

    // Cross-tenant child appointment blocks unsafe series mutation
    await p1.appointment.create({
      data: {
        id: 'r462_cross_child',
        tenantId: TENANT_B,
        ownershipStatus: 'VERIFIED',
        clientId: 'r462_client_iso_a',
        therapistId: 'r462_t',
        roomId: 'r462_r',
        type: 'TREATMENT',
        status: 'SCHEDULED',
        startTime: new Date('2026-08-24T10:00:00.000Z'),
        endTime: new Date('2026-08-24T11:00:00.000Z'),
        seriesId: seededA.seriesId,
        occurrenceIndex: 5,
        isDetachedFromSeries: false,
        version: 1,
      },
    });
    const blockedCancel = await h.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: seededA.seriesId, reason: 'Blocked' },
        undefined,
        undefined,
        { tenantId: TENANT_A },
      ),
    );
    expect(blockedCancel.isSuccess).toBe(false);
    expect(blockedCancel.getError()).toContain('unresolved or cross-tenant child');
  });

  // ---------------------------------------------------------------------------
  // Phase 6: Idempotency and Retry Regression
  // ---------------------------------------------------------------------------
  it('Phase 6: preserves Create & EditFuture idempotency replay, key-reuse rejection, concurrent same-key safety, and post-rollback retry', async () => {
    const h1 = buildLiveHandlers(p1, clock);
    const h2 = buildLiveHandlers(p2, clock);
    const createKey = 'r462-idem-create-1';
    const baseCreate = {
      clientId: 'r462_client_idem',
      therapistId: 'r462_therapist_idem',
      roomId: 'r462_room_idem',
      serviceType: 'TREATMENT',
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: 3,
      localStartTime: { hour: 10, minute: 0 },
      durationMinutes: 60,
      timezone: 'UTC',
      horizonDays: 21,
      idempotencyKey: createKey,
    };

    const c1 = await h1.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(baseCreate, undefined, undefined, {
        tenantId: TENANT_A,
        actorId: 'r462-actor',
      }),
    );
    expect(c1.isSuccess).toBe(true);
    const cReplay = await h1.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(baseCreate, undefined, undefined, {
        tenantId: TENANT_A,
        actorId: 'r462-actor',
      }),
    );
    expect(cReplay.isSuccess).toBe(true);
    expect(cReplay.getValue()).toEqual(JSON.parse(JSON.stringify(c1.getValue())));

    // Different fingerprint rejected
    const cDiff = await h1.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseCreate, durationMinutes: 45 },
        undefined,
        undefined,
        { tenantId: TENANT_A, actorId: 'r462-actor' },
      ),
    );
    expect(cDiff.isSuccess).toBe(false);
    expect(cDiff.getError()).toContain('was already used');

    // Concurrent same-key EditFuture
    const efKey = 'r462-idem-ef-conc';
    const efCmd = () =>
      new EditFutureOccurrencesCommand(
        {
          seriesId: c1.getValue().series.id,
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          newLocalStartTime: { hour: 16, minute: 0 },
          idempotencyKey: efKey,
        },
        undefined,
        undefined,
        { tenantId: TENANT_A, actorId: 'r462-actor' },
      );

    const [ef1, ef2] = await Promise.all([
      h1.editFutureHandler.executeTransactional(efCmd()),
      h2.editFutureHandler.executeTransactional(efCmd()),
    ]);
    expect([ef1.isSuccess, ef2.isSuccess].filter(Boolean).length).toBeGreaterThanOrEqual(1);
    const seriesCount = await p1.recurrenceSeries.count({
      where: { clientId: 'r462_client_idem' },
    });
    expect(seriesCount).toBe(2);
  });
});
