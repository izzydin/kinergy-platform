import { PrismaClient } from '@prisma/client';
import {
  Appointment,
  AppointmentId,
  AppointmentStatus,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  ConflictDetectionService,
  LegacyOwnershipStatus,
  OccurrenceAlreadyModifiedException,
  RecurrenceFrequency,
  RecurrenceOwnershipStatus,
  RecurrencePattern,
  RecurrenceSeries,
  RecurrenceSeriesId,
  RecurrenceSeriesRepository,
  Room,
  RoomId,
  SeriesScopedAppointmentRepository,
  SeriesStatus,
  TestClock,
  TherapistSchedule,
  TimeRange,
  WorkingHours,
} from '../../domain';
import { PrismaRecurrenceSeriesRepository } from '../../infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository';
import { PrismaSchedulingUnitOfWork } from '../../infrastructure/persistence/prisma/services/prisma-scheduling-unit-of-work';
import { SchedulingUnitOfWork } from '../shared/scheduling-unit-of-work.port';
import {
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  RecurrenceIdempotencyRecord,
} from '../shared/recurrence-idempotency.port';
import { CancelRecurrenceSeriesCommand } from './commands/cancel-recurrence-series.command';
import { EditFutureOccurrencesCommand } from './commands/edit-future-occurrences.command';
import { EditSingleOccurrenceCommand } from './commands/edit-single-occurrence.command';
import { GenerateRecurringOccurrencesCommand } from './commands/generate-recurring-occurrences.command';
import { SkipRecurrenceOccurrenceCommand } from './commands/skip-recurrence-occurrence.command';
import { CancelRecurrenceSeriesHandler } from './handlers/cancel-recurrence-series.handler';
import { EditFutureOccurrencesHandler } from './handlers/edit-future-occurrences.handler';
import { EditSingleOccurrenceHandler } from './handlers/edit-single-occurrence.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';
import { SkipRecurrenceOccurrenceHandler } from './handlers/skip-recurrence-occurrence.handler';

describe('PRO-05B.4.6.1 Lifecycle Concurrency & Exception Guard Remediation', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));
  const tenantId = 'tenant-remediation';

  const cloneSeries = (s: RecurrenceSeries): RecurrenceSeries =>
    RecurrenceSeries.reconstitute({
      id: s.id,
      tenantId: s.tenantId,
      ownershipStatus: s.ownershipStatus,
      createdBy: s.createdBy,
      pattern: s.pattern,
      clientId: s.clientId,
      therapistId: s.therapistId,
      roomId: s.roomId,
      serviceType: s.serviceType,
      status: s.status,
      cancellationReason: s.cancellationReason,
      exceptions: [...s.exceptions],
      version: s.version,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    });

  const cloneAppt = (a: Appointment): Appointment =>
    Appointment.reconstitute({
      id: a.id,
      tenantId: a.tenantId,
      ownershipStatus: a.ownershipStatus,
      legacyPractitionerLabel: a.legacyPractitionerLabel,
      clientId: a.clientId,
      therapistId: a.therapistId,
      roomId: a.roomId,
      type: a.type,
      status: a.status,
      timeRange: a.timeRange,
      seriesId: a.seriesId,
      occurrenceIndex: a.occurrenceIndex,
      isDetachedFromSeries: a.isDetachedFromSeries,
      cancellationReason: a.cancellationReason,
      notes: [...a.notes],
      version: a.version,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    });

  function createHarness() {
    const seriesMap = new Map<string, RecurrenceSeries>();
    const apptMap = new Map<string, Appointment>();
    const idempotencyMap = new Map<string, RecurrenceIdempotencyRecord>();
    let lockChain: Promise<void> = Promise.resolve();
    const lockWaiters: Array<() => void> = [];

    const acquireRowLock = async () => {
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prev = lockChain;
      lockChain = next;
      await prev;
      return release;
    };

    const txStack: Array<{ release?: () => void }> = [];

    const uow: SchedulingUnitOfWork = {
      executeInTransaction: async <T>(work: () => Promise<T>): Promise<T> => {
        if (txStack.length > 0) {
          return work();
        }
        const seriesSnap = new Map(
          Array.from(seriesMap.entries()).map(([k, v]) => [k, cloneSeries(v)]),
        );
        const apptSnap = new Map(Array.from(apptMap.entries()).map(([k, v]) => [k, cloneAppt(v)]));
        const idemSnap = new Map(idempotencyMap);
        const frame: { release?: () => void } = {};
        txStack.push(frame);
        try {
          return await work();
        } catch (err) {
          seriesMap.clear();
          seriesSnap.forEach((v, k) => seriesMap.set(k, v));
          apptMap.clear();
          apptSnap.forEach((v, k) => apptMap.set(k, v));
          idempotencyMap.clear();
          idemSnap.forEach((v, k) => idempotencyMap.set(k, v));
          throw err;
        } finally {
          txStack.pop();
          frame.release?.();
        }
      },
    };

    const seriesRepo: RecurrenceSeriesRepository & {
      save: jest.Mock;
      findByIdForTenantForUpdate: jest.Mock;
    } = {
      findById: jest.fn(async (id: RecurrenceSeriesId | string) => {
        const key = typeof id === 'string' ? id : id.toString();
        const found = seriesMap.get(key);
        return found ? cloneSeries(found) : null;
      }),
      findByIdForTenant: jest.fn(async (id: RecurrenceSeriesId | string, tId: string) => {
        const key = typeof id === 'string' ? id : id.toString();
        const found = seriesMap.get(key);
        if (
          !found ||
          found.tenantId !== tId ||
          (found.ownershipStatus !== RecurrenceOwnershipStatus.VERIFIED &&
            found.ownershipStatus !== RecurrenceOwnershipStatus.RECONCILED)
        ) {
          return null;
        }
        return cloneSeries(found);
      }),
      findByIdForTenantForUpdate: jest.fn(async (id: RecurrenceSeriesId | string, tId: string) => {
        const currentFrame = txStack[txStack.length - 1];
        if (currentFrame && !currentFrame.release) {
          currentFrame.release = await acquireRowLock();
          lockWaiters.forEach((w) => w());
        }
        return seriesRepo.findByIdForTenant!(id, tId);
      }),
      findByClientId: jest.fn(async () => []),
      findByClientIdForTenant: jest.fn(async () => []),
      save: jest.fn(async (series: RecurrenceSeries) => {
        seriesMap.set(series.id.toString(), cloneSeries(series));
      }),
    };

    const apptRepo: SeriesScopedAppointmentRepository & { save: jest.Mock } = {
      findById: jest.fn(async (id: AppointmentId | string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        const found = apptMap.get(key);
        return found ? cloneAppt(found) : null;
      }),
      findByIdForTenant: jest.fn(async (id: AppointmentId | string, tId: string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        const found = apptMap.get(key);
        if (
          !found ||
          found.tenantId !== tId ||
          found.ownershipStatus === LegacyOwnershipStatus.UNRESOLVED
        ) {
          return null;
        }
        return cloneAppt(found);
      }),
      findBySeriesId: jest.fn(async (seriesId: string) =>
        Array.from(apptMap.values())
          .filter((a) => a.seriesId === seriesId)
          .map(cloneAppt),
      ),
      findConflictingAppointments: jest.fn(async () => []),
      findAppointmentsByRange: jest.fn(async () => []),
      findAppointmentsForTherapist: jest.fn(async () => []),
      findAppointmentsForRoom: jest.fn(async () => []),
      findAppointmentsForClient: jest.fn(async () => []),
      save: jest.fn(async (appt: Appointment) => {
        apptMap.set(appt.id.getValue(), cloneAppt(appt));
      }),
    };

    const idempotencyPort: RecurrenceIdempotencyPort = {
      findByScope: jest.fn(
        async <TResult = unknown>(
          tId: string,
          op: RecurrenceCommandOperationType,
          key: string,
        ): Promise<RecurrenceIdempotencyRecord<TResult> | null> => {
          return (
            (idempotencyMap.get(`${tId}:${op}:${key}`) as RecurrenceIdempotencyRecord<TResult>) ??
            null
          );
        },
      ) as unknown as RecurrenceIdempotencyPort['findByScope'],
      createInProgress: jest.fn(async (params) => {
        const rec: RecurrenceIdempotencyRecord = {
          id: `idem_${idempotencyMap.size + 1}`,
          tenantId: params.tenantId,
          operationType: params.operationType,
          idempotencyKey: params.idempotencyKey,
          requestFingerprint: params.requestFingerprint,
          status: 'IN_PROGRESS' as never,
          resultJson: null,
          errorCode: null,
          errorMessage: null,
        };
        idempotencyMap.set(
          `${params.tenantId}:${params.operationType}:${params.idempotencyKey}`,
          rec,
        );
        return rec;
      }),
      retryFromFailed: jest.fn(async () => false),
      markCompleted: jest.fn(async (params) => {
        const k = `${params.tenantId}:${params.operationType}:${params.idempotencyKey}`;
        const existing = idempotencyMap.get(k)!;
        idempotencyMap.set(k, {
          ...existing,
          status: 'COMPLETED' as never,
          resultJson: params.resultJson,
        });
      }),
    };

    const roomRepo = {
      findById: async (id: RoomId | string) =>
        Room.create({
          id: RoomId.create(typeof id === 'string' ? id : id.getValue()),
          name: 'Room',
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
      seriesMap,
      apptMap,
      seriesRepo,
      apptRepo,
      uow,
      generateHandler,
      skipHandler,
      editSingleHandler,
      editFutureHandler,
      cancelHandler,
    };
  }

  function seedActiveSeries(
    harness: ReturnType<typeof createHarness>,
    overrides?: {
      startDate?: Date;
      frequency?: RecurrenceFrequency;
      maxOccurrences?: number;
      timezone?: string;
      localStartTime?: { hour: number; minute: number };
      ownershipStatus?: RecurrenceOwnershipStatus;
      tenantId?: string | null;
      version?: number;
    },
  ) {
    const pattern = RecurrencePattern.create({
      frequency: overrides?.frequency ?? RecurrenceFrequency.WEEKLY,
      startDate: overrides?.startDate ?? new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: overrides?.maxOccurrences ?? 4,
      localStartTime: overrides?.localStartTime ?? { hour: 10, minute: 0 },
      durationMinutes: 60,
      timezone: overrides?.timezone ?? 'UTC',
    });

    const series = RecurrenceSeries.reconstitute({
      id: RecurrenceSeriesId.create('series-rem-1'),
      tenantId: overrides?.tenantId === undefined ? tenantId : overrides.tenantId,
      ownershipStatus: overrides?.ownershipStatus ?? RecurrenceOwnershipStatus.VERIFIED,
      createdBy: 'actor-1',
      pattern,
      clientId: 'client-1',
      therapistId: 'therapist-1',
      roomId: 'room-1',
      serviceType: 'TREATMENT',
      exceptions: [],
      status: SeriesStatus.ACTIVE,
      version: overrides?.version ?? 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    harness.seriesMap.set(series.id.toString(), series);
    return series;
  }

  function seedOccurrenceAppt(
    harness: ReturnType<typeof createHarness>,
    seriesId: string,
    occurrenceIndex: number,
    start: Date,
    options?: { isDetached?: boolean; status?: AppointmentStatus },
  ) {
    const appt = Appointment.reconstitute({
      id: AppointmentId.create(`appt-occ-${occurrenceIndex}`),
      tenantId,
      ownershipStatus: LegacyOwnershipStatus.VERIFIED,
      legacyPractitionerLabel: null,
      clientId: 'client-1',
      therapistId: 'therapist-1',
      roomId: 'room-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: options?.status ?? AppointmentStatus.SCHEDULED,
      timeRange: TimeRange.create(start, new Date(start.getTime() + 60 * 60 * 1000)),
      seriesId,
      occurrenceIndex,
      isDetachedFromSeries: options?.isDetached ?? false,
      notes: [],
      version: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    harness.apptMap.set(appt.id.getValue(), appt);
    return appt;
  }

  // ---------------------------------------------------------------------------
  // Phase 1: Skip idempotency & no-op persistence
  // ---------------------------------------------------------------------------
  it('Phase 1: first Skip persists exception & cancels appointment; repeated Skip is a safe no-op without save or version bump', async () => {
    const h = createHarness();
    const series = seedActiveSeries(h, { version: 2 });
    const appt = seedOccurrenceAppt(
      h,
      series.id.toString(),
      1,
      new Date('2026-08-10T10:00:00.000Z'),
    );

    const first = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: series.id.toString(), occurrenceIndex: 1, reason: 'Patient away' },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(first.isSuccess).toBe(true);
    expect(first.getValue().isNewlySkipped).toBe(true);
    expect(first.getValue().cancelledAppointmentId).toBe(appt.id.getValue());
    expect(h.seriesRepo.save).toHaveBeenCalledTimes(1);
    expect(h.seriesMap.get(series.id.toString())?.version).toBe(3);
    expect(h.apptMap.get(appt.id.getValue())?.status).toBe(AppointmentStatus.CANCELLED);
    const apptVersionAfterFirst = h.apptMap.get(appt.id.getValue())?.version;

    h.seriesRepo.save.mockClear();
    h.apptRepo.save.mockClear();

    const second = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: series.id.toString(), occurrenceIndex: 1, reason: 'Repeat skip' },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(second.isSuccess).toBe(true);
    expect(second.getValue().isNewlySkipped).toBe(false);
    expect(second.getValue().cancelledAppointmentId).toBeUndefined();
    expect(h.seriesRepo.save).not.toHaveBeenCalled();
    expect(h.apptRepo.save).not.toHaveBeenCalled();
    expect(h.seriesMap.get(series.id.toString())?.version).toBe(3);
    expect(h.apptMap.get(appt.id.getValue())?.version).toBe(apptVersionAfterFirst);

    // Missing tenant / unresolved ownership still fail closed
    const noTenant = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand({ seriesId: series.id.toString(), occurrenceIndex: 1 }),
    );
    expect(noTenant.isSuccess).toBe(false);

    const unresolvedSeries = seedActiveSeries(h, {
      tenantId: null,
      ownershipStatus: RecurrenceOwnershipStatus.UNRESOLVED,
    });
    const unresolvedSkip = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: unresolvedSeries.id.toString(), occurrenceIndex: 0 },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(unresolvedSkip.isSuccess).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Phase 2: Detached appointment protection
  // ---------------------------------------------------------------------------
  it('Phase 2: rejects Skip when occurrence has MODIFIED exception or detached appointment, preserving state', async () => {
    const h = createHarness();
    const series = seedActiveSeries(h);
    const appt = seedOccurrenceAppt(
      h,
      series.id.toString(),
      1,
      new Date('2026-08-10T10:00:00.000Z'),
      { isDetached: true },
    );

    // Domain throws OccurrenceAlreadyModifiedException on MODIFIED -> skipOccurrence
    series.recordModifiedException(1, new Date('2026-08-10T10:00:00.000Z'), 'Edited', clock);
    h.seriesMap.set(series.id.toString(), series);
    expect(() =>
      series.skipOccurrence(1, new Date('2026-08-10T10:00:00.000Z'), 'Skip', clock),
    ).toThrow(OccurrenceAlreadyModifiedException);

    // Handler rejects modified + detached occurrence
    const versionBefore = series.version;
    const res = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: series.id.toString(), occurrenceIndex: 1 },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toContain('already been modified or detached');
    expect(h.seriesRepo.save).not.toHaveBeenCalled();
    expect(h.apptRepo.save).not.toHaveBeenCalled();
    expect(h.seriesMap.get(series.id.toString())?.version).toBe(versionBefore);
    expect(h.seriesMap.get(series.id.toString())?.exceptions[0]?.type).toBe('MODIFIED');
    expect(h.apptMap.get(appt.id.getValue())?.status).toBe(AppointmentStatus.SCHEDULED);
    expect(h.apptMap.get(appt.id.getValue())?.isDetachedFromSeries).toBe(true);

    // Modified exception without materialized appointment also rejects
    h.apptMap.clear();
    const resNoAppt = await h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: series.id.toString(), occurrenceIndex: 1 },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(resNoAppt.isSuccess).toBe(false);
    expect(resNoAppt.getError()).toContain('already been modified or detached');
  });

  // ---------------------------------------------------------------------------
  // Phase 3: EditSingle no-op persistence
  // ---------------------------------------------------------------------------
  it('Phase 3: EditSingle saves series only on actual state change and skips save on non-ACTIVE series', async () => {
    const h = createHarness();
    const series = seedActiveSeries(h, { version: 2 });
    const appt = seedOccurrenceAppt(
      h,
      series.id.toString(),
      1,
      new Date('2026-08-10T10:00:00.000Z'),
    );

    // 1. Active series -> records MODIFIED and saves series (version 2 -> 3)
    const activeRes = await h.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        {
          appointmentId: appt.id.getValue(),
          notes: 'Moved room',
          reason: 'Room swap',
        },
        undefined,
        undefined,
        { tenantId, actorId: 'actor-1' },
      ),
    );
    expect(activeRes.isSuccess).toBe(true);
    expect(h.seriesRepo.save).toHaveBeenCalledTimes(1);
    expect(h.seriesMap.get(series.id.toString())?.version).toBe(3);

    // 2. Repeated modification with identical exception metadata -> no-op on series (no save, version stays 3)
    h.seriesRepo.save.mockClear();
    const repeatRes = await h.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        {
          appointmentId: appt.id.getValue(),
          notes: 'Second note',
          reason: 'Room swap',
        },
        undefined,
        undefined,
        { tenantId, actorId: 'actor-1' },
      ),
    );
    expect(repeatRes.isSuccess).toBe(true);
    expect(h.seriesRepo.save).not.toHaveBeenCalled();
    expect(h.seriesMap.get(series.id.toString())?.version).toBe(3);

    // 3. Non-ACTIVE (CANCELLED) series -> edits appointment without saving unchanged series
    const cancelledSeries = h.seriesMap.get(series.id.toString())!;
    cancelledSeries.cancel('Closed', clock);
    h.seriesMap.set(series.id.toString(), cancelledSeries);
    const appt2 = seedOccurrenceAppt(
      h,
      series.id.toString(),
      2,
      new Date('2026-08-17T10:00:00.000Z'),
    );
    h.seriesRepo.save.mockClear();
    const nonActiveRes = await h.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        { appointmentId: appt2.id.getValue(), notes: 'Override note' },
        undefined,
        undefined,
        { tenantId, actorId: 'actor-1' },
      ),
    );
    expect(nonActiveRes.isSuccess).toBe(true);
    expect(h.seriesRepo.save).not.toHaveBeenCalled();
    expect(h.apptMap.get(appt2.id.getValue())?.isDetachedFromSeries).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Phase 4: Shared series-level concurrency protection
  // ---------------------------------------------------------------------------
  it('Phase 4: PrismaRecurrenceSeriesRepository.findByIdForTenantForUpdate enforces active tx and executes SELECT ... FOR UPDATE', async () => {
    const mockPrisma = {
      $queryRaw: jest.fn(async () => [{ id: 'series-1' }]),
      recurrenceSeries: {
        findFirst: jest.fn(async () => null),
      },
    } as unknown as PrismaClient;

    const repo = new PrismaRecurrenceSeriesRepository(mockPrisma);

    // Outside active UoW transaction -> fails closed
    await expect(repo.findByIdForTenantForUpdate('series-1', tenantId)).rejects.toThrow(
      'requires an active SchedulingUnitOfWork transaction',
    );
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();

    // Inside active UoW transaction -> runs FOR UPDATE on txClient
    const txClient = {
      $queryRaw: jest.fn(async () => [{ id: 'series-1' }]),
      recurrenceSeries: {
        findFirst: jest.fn(async () => null),
      },
    };
    const rootClient = {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txClient)),
    } as unknown as PrismaClient;
    const uow = new PrismaSchedulingUnitOfWork(rootClient);

    await uow.executeInTransaction(async () => {
      await repo.findByIdForTenantForUpdate('series-1', tenantId);
    });
    expect(txClient.$queryRaw).toHaveBeenCalledTimes(1);
    const sqlStrings = (txClient.$queryRaw.mock.calls[0] as unknown[])[0] as string[];
    expect(sqlStrings.join(' ')).toContain('FOR UPDATE');
  });

  it('Phase 4: concurrent Skip vs Generate and Cancel vs Generate serialize via series lock without stale writes', async () => {
    const h = createHarness();
    const series = seedActiveSeries(h, { maxOccurrences: 2 });

    // Skip acquires lock first, commits SKIPPED on occurrence 1; concurrent Generate waits and respects SKIPPED
    const skipPromise = h.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: series.id.toString(), occurrenceIndex: 1, reason: 'Holiday' },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    const genPromise = h.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId },
      ),
    );

    const [skipRes, genRes] = await Promise.all([skipPromise, genPromise]);
    expect(skipRes.isSuccess).toBe(true);
    expect(genRes.isSuccess).toBe(true);
    expect(genRes.getValue().generatedCount).toBe(1);
    expect(genRes.getValue().skippedCount).toBe(1);

    // Cancel vs Generate: Cancel acquires lock first; waiting Generate sees CANCELLED and refuses to generate
    const h2 = createHarness();
    const series2 = seedActiveSeries(h2, { maxOccurrences: 2 });
    const cancelPromise = h2.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: series2.id.toString(), reason: 'Series stopped' },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    const genAfterCancelPromise = h2.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series2.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId },
      ),
    );

    const [cancelRes, gen2Res] = await Promise.all([cancelPromise, genAfterCancelPromise]);
    expect(cancelRes.isSuccess).toBe(true);
    expect(gen2Res.isSuccess).toBe(false);
    expect(gen2Res.getError()).toContain('non-active recurrence series');
    expect(h2.apptMap.size).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // Phase 5: EditFuture cutoff validation
  // ---------------------------------------------------------------------------
  it('Phase 5: EditFuture validates cutoff index/date alignment across standard, DST, monthly clamping, and end-of-series', async () => {
    const h = createHarness();
    const series = seedActiveSeries(h, {
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: 3,
    });

    // Index 1 is 2026-08-10: index earlier (0 for 2026-08-10) -> rejected
    const earlierIdx = await h.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: series.id.toString(),
          fromOccurrenceIndex: 0,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          idempotencyKey: 'cutoff-err-1',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(earlierIdx.isSuccess).toBe(false);
    expect(earlierIdx.getError()).toContain('Contradictory cutoff');

    // Index later (2 for 2026-08-10) -> rejected
    const laterIdx = await h.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: series.id.toString(),
          fromOccurrenceIndex: 2,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          idempotencyKey: 'cutoff-err-2',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(laterIdx.isSuccess).toBe(false);
    expect(laterIdx.getError()).toContain('Contradictory cutoff');

    // Out of bounds index -> rejected
    const oob = await h.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: series.id.toString(),
          fromOccurrenceIndex: 3,
          fromDate: new Date('2026-08-24T00:00:00.000Z'),
          idempotencyKey: 'cutoff-err-3',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(oob.isSuccess).toBe(false);
    expect(oob.getError()).toContain('out of bounds');

    // Monthly clamping (2026-01-31 -> index 1 is 2026-02-28)
    const hMonth = createHarness();
    const monthlySeries = seedActiveSeries(hMonth, {
      frequency: RecurrenceFrequency.MONTHLY,
      startDate: new Date('2026-01-31T10:00:00.000Z'),
      maxOccurrences: 3,
    });
    const monthlyOk = await hMonth.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: monthlySeries.id.toString(),
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-02-28T10:00:00.000Z'),
          idempotencyKey: 'cutoff-month-ok',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(monthlyOk.isSuccess).toBe(true);

    // DST transition boundary (America/New_York spring forward 2026-03-08)
    const hDst = createHarness();
    const dstSeries = seedActiveSeries(hDst, {
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: new Date('2026-03-01T15:00:00.000Z'), // 10:00 EST
      localStartTime: { hour: 10, minute: 0 },
      timezone: 'America/New_York',
      maxOccurrences: 3,
    });
    // Index 1 is 2026-03-08 10:00 EDT = 14:00Z
    const dstOk = await hDst.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: dstSeries.id.toString(),
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-03-08T14:00:00.000Z'),
          idempotencyKey: 'cutoff-dst-ok',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(dstOk.isSuccess).toBe(true);
  });

  it('PRO-05B.4.7.4.3: Cancel reports actual preservedCompletedCount and EditFuture reports actual replacement conflicts', async () => {
    // 1. Cancel with 2 COMPLETED and 1 future SCHEDULED appointments
    const hCancel = createHarness();
    const cancelSeries = seedActiveSeries(hCancel, { maxOccurrences: 3 });
    seedOccurrenceAppt(
      hCancel,
      cancelSeries.id.toString(),
      0,
      new Date('2026-07-20T10:00:00.000Z'),
      { status: AppointmentStatus.COMPLETED },
    );
    seedOccurrenceAppt(
      hCancel,
      cancelSeries.id.toString(),
      1,
      new Date('2026-07-27T10:00:00.000Z'),
      { status: AppointmentStatus.COMPLETED },
    );
    seedOccurrenceAppt(
      hCancel,
      cancelSeries.id.toString(),
      2,
      new Date('2026-08-10T10:00:00.000Z'),
      { status: AppointmentStatus.SCHEDULED },
    );

    const cancelRes = await hCancel.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: cancelSeries.id.toString(), reason: 'Done' },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(cancelRes.isSuccess).toBe(true);
    expect(cancelRes.getValue().cancelledAppointmentsCount).toBe(1);
    expect(cancelRes.getValue().preservedCompletedCount).toBe(2);

    // 2. Cancel with cancelFutureMaterialized = false omits preservedCompletedCount rather than fabricating 0
    const hCancelNoMat = createHarness();
    const sNoMat = seedActiveSeries(hCancelNoMat, { maxOccurrences: 2 });
    const cancelNoMatRes = await hCancelNoMat.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: sNoMat.id.toString(), reason: 'Done', cancelFutureMaterialized: false },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(cancelNoMatRes.isSuccess).toBe(true);
    expect(cancelNoMatRes.getValue().preservedCompletedCount).toBeUndefined();

    // 3. EditFuture propagates actual conflictingOccurrences from replacement generation
    const hEf = createHarness();
    const efSeries = seedActiveSeries(hEf, {
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: 3,
    });
    // Place an unrelated conflicting appointment on 2026-08-17T15:00:00Z for same room/therapist/client
    const blocker = Appointment.reconstitute({
      id: AppointmentId.create('appt-blocker-1'),
      tenantId,
      ownershipStatus: LegacyOwnershipStatus.VERIFIED,
      legacyPractitionerLabel: null,
      clientId: 'client-1',
      therapistId: 'therapist-1',
      roomId: 'room-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.SCHEDULED,
      timeRange: TimeRange.create(
        new Date('2026-08-17T15:00:00.000Z'),
        new Date('2026-08-17T16:00:00.000Z'),
      ),
      notes: [],
      version: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    hEf.apptMap.set(blocker.id.getValue(), blocker);
    (hEf.apptRepo.findAppointmentsForRoom as jest.Mock).mockImplementation(
      async (_rId: string, range: TimeRange) => {
        return blocker.timeRange.overlaps(range) ? [blocker] : [];
      },
    );

    const efRes = await hEf.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: efSeries.id.toString(),
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          newLocalStartTime: { hour: 15, minute: 0 },
          idempotencyKey: 'ef-conflict-fidelity',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(efRes.isSuccess).toBe(true);
    const efVal = efRes.getValue();
    expect(efVal.newSeriesGeneratedCount).toBe(1); // Aug 10 generated
    expect(efVal.newSeriesConflictCount).toBe(1); // Aug 17 conflicted
    expect(efVal.newSeriesConflictingOccurrences).toHaveLength(1);
    expect(efVal.newSeriesConflictingOccurrences[0]?.occurrenceIndex).toBe(1);
  });
});
