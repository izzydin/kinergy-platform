import { PrismaClient } from '@prisma/client';
import {
  Appointment,
  AppointmentId,
  AppointmentStatus,
  AppointmentType,
  AppointmentTypeEnum,
  ConflictDetectionService,
  DuplicateOccurrenceException,
  LegacyOwnershipStatus,
  OptimisticLockException,
  RecurrenceFrequency,
  RecurrenceOwnershipStatus,
  RecurrencePattern,
  RecurrenceSeries,
  RecurrenceSeriesId,
  RecurrenceSeriesRepository,
  SeriesScopedAppointmentRepository,
  SeriesStatus,
  TestClock,
  TimeRange,
} from '../../domain';
import { PrismaAppointmentRepository } from '../../infrastructure/persistence/prisma/repositories/prisma-appointment.repository';
import { PrismaRecurrenceSeriesRepository } from '../../infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository';
import { PrismaRoomRepository } from '../../infrastructure/persistence/prisma/repositories/prisma-room.repository';
import { PrismaSchedulingUnitOfWork } from '../../infrastructure/persistence/prisma/services/prisma-scheduling-unit-of-work';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../shared/scheduling-unit-of-work.port';
import {
  IdempotencyRecordConflictError,
  RecurrenceCommandIdempotencyStatus,
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  RecurrenceIdempotencyRecord,
} from '../shared/recurrence-idempotency.port';
import { CancelRecurrenceSeriesCommand } from './commands/cancel-recurrence-series.command';
import { CreateRecurrenceSeriesCommand } from './commands/create-recurrence-series.command';
import { EditFutureOccurrencesCommand } from './commands/edit-future-occurrences.command';
import { EditSingleOccurrenceCommand } from './commands/edit-single-occurrence.command';
import { GenerateRecurringOccurrencesCommand } from './commands/generate-recurring-occurrences.command';
import { SkipRecurrenceOccurrenceCommand } from './commands/skip-recurrence-occurrence.command';
import { CancelRecurrenceSeriesHandler } from './handlers/cancel-recurrence-series.handler';
import { CreateRecurrenceSeriesHandler } from './handlers/create-recurrence-series.handler';
import { EditFutureOccurrencesHandler } from './handlers/edit-future-occurrences.handler';
import { EditSingleOccurrenceHandler } from './handlers/edit-single-occurrence.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';
import { SkipRecurrenceOccurrenceHandler } from './handlers/skip-recurrence-occurrence.handler';

describe('PRO-05B.4.3 Transactional Recurrence & Unit of Work Suite', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));

  const createInMemoryStore = () => {
    const seriesMap = new Map<string, RecurrenceSeries>();
    const apptMap = new Map<string, Appointment>();
    const idempotencyMap = new Map<string, RecurrenceIdempotencyRecord>();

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
        exceptions: [...s.exceptions],
        version: s.version,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      });

    const uow: SchedulingUnitOfWork = {
      executeInTransaction: async <T>(work: () => Promise<T>): Promise<T> => {
        const seriesSnapshot = new Map(
          Array.from(seriesMap.entries()).map(([k, v]) => [k, cloneSeries(v)]),
        );
        const apptSnapshot = new Map(apptMap);
        const idemSnapshot = new Map(idempotencyMap);
        try {
          return await work();
        } catch (err) {
          seriesMap.clear();
          seriesSnapshot.forEach((v, k) => seriesMap.set(k, v));
          apptMap.clear();
          apptSnapshot.forEach((v, k) => apptMap.set(k, v));
          idempotencyMap.clear();
          idemSnapshot.forEach((v, k) => idempotencyMap.set(k, v));
          throw err;
        }
      },
    };

    const scopeKey = (
      tenantId: string,
      operationType: RecurrenceCommandOperationType,
      idempotencyKey: string,
    ) => `${tenantId}::${operationType}::${idempotencyKey}`;

    const idempotencyPort: RecurrenceIdempotencyPort = {
      findByScope: jest.fn(async (tenantId, operationType, idempotencyKey) => {
        return (
          (idempotencyMap.get(scopeKey(tenantId, operationType, idempotencyKey)) as
            RecurrenceIdempotencyRecord<never> | undefined) ?? null
        );
      }),
      createInProgress: jest.fn(async (params) => {
        const k = scopeKey(params.tenantId, params.operationType, params.idempotencyKey);
        if (idempotencyMap.has(k)) {
          throw new IdempotencyRecordConflictError(
            params.tenantId,
            params.operationType,
            params.idempotencyKey,
          );
        }
        const rec: RecurrenceIdempotencyRecord = {
          id: `idem_${idempotencyMap.size + 1}`,
          tenantId: params.tenantId,
          operationType: params.operationType,
          idempotencyKey: params.idempotencyKey,
          requestFingerprint: params.requestFingerprint,
          status: RecurrenceCommandIdempotencyStatus.IN_PROGRESS,
          resultJson: null,
          errorCode: null,
          errorMessage: null,
        };
        idempotencyMap.set(k, rec);
        return rec;
      }),
      retryFromFailed: jest.fn(async (params) => {
        const k = scopeKey(params.tenantId, params.operationType, params.idempotencyKey);
        const existing = idempotencyMap.get(k);
        if (
          !existing ||
          existing.status !== RecurrenceCommandIdempotencyStatus.FAILED ||
          existing.requestFingerprint !== params.requestFingerprint
        ) {
          return false;
        }
        idempotencyMap.set(k, {
          ...existing,
          status: RecurrenceCommandIdempotencyStatus.IN_PROGRESS,
          errorCode: null,
          errorMessage: null,
        });
        return true;
      }),
      markCompleted: jest.fn(async (params) => {
        const k = scopeKey(params.tenantId, params.operationType, params.idempotencyKey);
        const existing = idempotencyMap.get(k);
        if (!existing) {
          throw new Error('Missing idempotency record');
        }
        idempotencyMap.set(k, {
          ...existing,
          status: RecurrenceCommandIdempotencyStatus.COMPLETED,
          resultJson: params.resultJson,
          errorCode: null,
          errorMessage: null,
        });
      }),
    };

    const findByIdUnscoped = jest.fn(async (id: RecurrenceSeriesId | string) => {
      const key = typeof id === 'string' ? id : id.toString();
      return seriesMap.get(key) ?? null;
    });

    const seriesRepo: RecurrenceSeriesRepository = {
      findById: findByIdUnscoped,
      findByIdForTenant: jest.fn(async (id: RecurrenceSeriesId | string, tenantId: string) => {
        const key = typeof id === 'string' ? id : id.toString();
        const found = seriesMap.get(key);
        if (
          !found ||
          found.tenantId !== tenantId ||
          (found.ownershipStatus !== RecurrenceOwnershipStatus.VERIFIED &&
            found.ownershipStatus !== RecurrenceOwnershipStatus.RECONCILED)
        ) {
          return null;
        }
        return found;
      }),
      findByIdForTenantForUpdate: jest.fn(
        async (id: RecurrenceSeriesId | string, tenantId: string) =>
          seriesRepo.findByIdForTenant!(id, tenantId),
      ),
      findByClientId: jest.fn(async () => []),
      findByClientIdForTenant: jest.fn(async (clientId: string, tenantId: string) =>
        Array.from(seriesMap.values()).filter(
          (s) =>
            s.clientId === clientId &&
            s.tenantId === tenantId &&
            (s.ownershipStatus === RecurrenceOwnershipStatus.VERIFIED ||
              s.ownershipStatus === RecurrenceOwnershipStatus.RECONCILED),
        ),
      ),
      save: jest.fn(async (series: RecurrenceSeries) => {
        seriesMap.set(series.id.toString(), series);
      }),
    };

    const apptRepo: SeriesScopedAppointmentRepository = {
      findById: jest.fn(async (id: AppointmentId | string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return apptMap.get(key) ?? null;
      }),
      findByIdForTenant: jest.fn(async (id: AppointmentId | string, tenantId: string) => {
        const key = typeof id === 'string' ? id : id.getValue();
        const found = apptMap.get(key);
        if (
          !found ||
          found.tenantId !== tenantId ||
          found.ownershipStatus === LegacyOwnershipStatus.UNRESOLVED
        ) {
          return null;
        }
        return found;
      }),
      findBySeriesId: jest.fn(async (seriesId: string) =>
        Array.from(apptMap.values()).filter((a) => a.seriesId === seriesId),
      ),
      findConflictingAppointments: jest.fn(async () => []),
      findAppointmentsForTherapist: jest.fn(async () => []),
      findAppointmentsForRoom: jest.fn(async () => []),
      findAppointmentsForClient: jest.fn(async () => []),
      findAppointmentsByRange: jest.fn(async () => Array.from(apptMap.values())),
      findAppointmentsByRangeForTenant: jest.fn(async (_range, tenantId) =>
        Array.from(apptMap.values()).filter(
          (a) => a.tenantId === tenantId && a.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
        ),
      ),
      save: jest.fn(async (appt: Appointment) => {
        apptMap.set(appt.id.getValue(), appt);
      }),
    };

    const conflictService = {
      detectConflicts: jest.fn(async () => []),
    } as unknown as ConflictDetectionService;

    return {
      seriesMap,
      apptMap,
      idempotencyMap,
      uow,
      idempotencyPort,
      seriesRepo,
      apptRepo,
      conflictService,
      findByIdUnscoped,
    };
  };

  it('PrismaSchedulingUnitOfWork shares one transaction client across repositories without nested transactions', async () => {
    const txClient = {
      appointment: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      recurrenceSeries: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const rootPrisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txClient)),
    } as unknown as PrismaClient;

    const uow = new PrismaSchedulingUnitOfWork(rootPrisma);
    const apptRepo = new PrismaAppointmentRepository(rootPrisma);
    const seriesRepo = new PrismaRecurrenceSeriesRepository(rootPrisma);

    await uow.executeInTransaction(async () => {
      // Nested executeInTransaction must reuse active tx instead of calling rootPrisma.$transaction again
      await uow.executeInTransaction(async () => {
        await apptRepo.findByIdForTenant('appt_1', 'tenant-1');
        await seriesRepo.findByIdForTenant('series_1', 'tenant-1');
      });
    });

    expect(rootPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(txClient.appointment.findFirst).toHaveBeenCalledTimes(1);
    expect(txClient.recurrenceSeries.findFirst).toHaveBeenCalledTimes(1);
  });

  it('enforces trusted tenant context, never calls unscoped findById, and keeps public execute() disabled', async () => {
    const {
      seriesMap,
      uow,
      idempotencyPort,
      seriesRepo,
      apptRepo,
      conflictService,
      findByIdUnscoped,
    } = createInMemoryStore();

    const crossTenantSeries = RecurrenceSeries.create(
      {
        tenantId: 'tenant-b',
        createdBy: 'usr_b',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 3,
        }),
        clientId: 'client_1',
        therapistId: 'therapist_1',
        roomId: 'room_1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(crossTenantSeries.id.toString(), crossTenantSeries);

    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
    );
    const createHandler = new CreateRecurrenceSeriesHandler(
      seriesRepo,
      genHandler,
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
      genHandler,
      clock,
      uow,
      idempotencyPort,
    );
    const cancelHandler = new CancelRecurrenceSeriesHandler(seriesRepo, apptRepo, clock, uow);

    // Public execute() remains disabled on all 6 handlers
    expect(
      (
        await genHandler.execute(
          new GenerateRecurringOccurrencesCommand(
            { seriesId: crossTenantSeries.id.toString() },
            undefined,
            undefined,
            { tenantId: 'tenant-b' },
          ),
        )
      ).isSuccess,
    ).toBe(false);

    // Missing tenantId fails closed on executeTransactional
    expect(
      (
        await createHandler.executeTransactional(
          new CreateRecurrenceSeriesCommand({
            clientId: 'c1',
            therapistId: 't1',
            roomId: 'r1',
            serviceType: 'TREATMENT',
            frequency: RecurrenceFrequency.WEEKLY,
            startDate: '2026-08-03T10:00:00.000Z',
            localStartTime: { hour: 10, minute: 0 },
            durationMinutes: 60,
          }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await genHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand({ seriesId: crossTenantSeries.id.toString() }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await skipHandler.executeTransactional(
          new SkipRecurrenceOccurrenceCommand({
            seriesId: crossTenantSeries.id.toString(),
            occurrenceIndex: 0,
          }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await editSingleHandler.executeTransactional(
          new EditSingleOccurrenceCommand({ appointmentId: 'appt_1' }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await editFutureHandler.executeTransactional(
          new EditFutureOccurrencesCommand({
            seriesId: crossTenantSeries.id.toString(),
            fromOccurrenceIndex: 1,
            fromDate: '2026-08-10T00:00:00.000Z',
          }),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await cancelHandler.executeTransactional(
          new CancelRecurrenceSeriesCommand({
            seriesId: crossTenantSeries.id.toString(),
            reason: 'Stop',
          }),
        )
      ).isSuccess,
    ).toBe(false);

    // Cross-tenant series access rejected opaquely without calling deprecated unscoped findById
    expect(
      (
        await genHandler.executeTransactional(
          new GenerateRecurringOccurrencesCommand(
            { seriesId: crossTenantSeries.id.toString() },
            undefined,
            undefined,
            { tenantId: 'tenant-a' },
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(findByIdUnscoped).not.toHaveBeenCalled();
  });

  it('commits atomic Create+Generate, Skip, EditSingle, EditFuture, and Cancel, and rolls back on partial failure', async () => {
    const { seriesMap, apptMap, uow, idempotencyPort, seriesRepo, apptRepo, conflictService } =
      createInMemoryStore();

    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
    );
    const createHandler = new CreateRecurrenceSeriesHandler(
      seriesRepo,
      genHandler,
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
      genHandler,
      clock,
      uow,
      idempotencyPort,
    );
    const cancelHandler = new CancelRecurrenceSeriesHandler(seriesRepo, apptRepo, clock, uow);

    const ctx = { tenantId: 'tenant-a', actorId: 'usr_admin_a' };

    // 1. Create + Generate atomically
    const createRes = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'client_1',
          therapistId: 'therapist_1',
          roomId: 'room_1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 3,
          horizonDays: 30,
          idempotencyKey: 'idem-uow-create-1',
        },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(createRes.isSuccess).toBe(true);
    const createdSeriesId = createRes.getValue().series.id;
    expect(seriesMap.get(createdSeriesId)?.ownershipStatus).toBe(
      RecurrenceOwnershipStatus.VERIFIED,
    );
    expect(seriesMap.get(createdSeriesId)?.createdBy).toBe('usr_admin_a');
    expect(apptMap.size).toBe(3);
    for (const appt of apptMap.values()) {
      expect(appt.tenantId).toBe('tenant-a');
      expect(appt.ownershipStatus).toBe(LegacyOwnershipStatus.VERIFIED);
    }

    // 2. Partial failure during Skip rolls back series exception when appointment save fails
    (apptRepo.save as jest.Mock).mockRejectedValueOnce(
      new OptimisticLockException('Appointment', 'appt_stale', 1),
    );
    const skipFail = await skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: createdSeriesId, occurrenceIndex: 0, reason: 'Rollback check' },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(skipFail.isSuccess).toBe(false);
    expect(seriesMap.get(createdSeriesId)?.exceptions).toHaveLength(0);

    // 3. Skip succeeds atomically
    const skipOk = await skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: createdSeriesId, occurrenceIndex: 0, reason: 'Valid skip' },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(skipOk.isSuccess).toBe(true);
    expect(seriesMap.get(createdSeriesId)?.exceptions).toHaveLength(1);

    // 4. EditSingle detaches occurrence and records MODIFIED exception atomically
    const occ1 = Array.from(apptMap.values()).find((a) => a.occurrenceIndex === 1)!;
    const editSingleRes = await editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        {
          appointmentId: occ1.id.getValue(),
          startTime: '2026-08-10T14:00:00.000Z',
          endTime: '2026-08-10T15:00:00.000Z',
          reason: 'Moved',
        },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(editSingleRes.isSuccess).toBe(true);
    expect(editSingleRes.getValue().isDetachedFromSeries).toBe(true);
    expect(seriesMap.get(createdSeriesId)?.exceptions).toHaveLength(2);

    // 5. EditFuture forks series and generates replacement occurrences atomically
    const editFutureRes = await editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: createdSeriesId,
          fromOccurrenceIndex: 2,
          fromDate: new Date('2026-08-17T00:00:00.000Z'),
          newLocalStartTime: { hour: 15, minute: 0 },
          idempotencyKey: 'idem-uow-edit-future-1',
        },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(editFutureRes.isSuccess).toBe(true);
    const newSeriesId = editFutureRes.getValue().newSeriesId;
    expect(seriesMap.get(newSeriesId)?.tenantId).toBe('tenant-a');
    expect(seriesMap.get(newSeriesId)?.ownershipStatus).toBe(RecurrenceOwnershipStatus.VERIFIED);

    // 6. Cancel series cancels non-detached future appointments atomically
    const cancelRes = await cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: newSeriesId, reason: 'Plan finished' },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(cancelRes.isSuccess).toBe(true);
    expect(seriesMap.get(newSeriesId)?.status).toBe(SeriesStatus.CANCELLED);
  });

  it('blocks occurrence generation when a non-detached child appointment is UNRESOLVED', async () => {
    const { seriesMap, apptMap, uow, seriesRepo, apptRepo, conflictService } =
      createInMemoryStore();

    const series = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 3,
        }),
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(series.id.toString(), series);

    const unresolvedChild = Appointment.reconstitute({
      id: AppointmentId.create('appt_unresolved_child'),
      tenantId: null,
      ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
      legacyPractitionerLabel: 'Gio',
      clientId: 'c1',
      therapistId: 'Gio',
      roomId: 'r1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.SCHEDULED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T10:00:00.000Z'),
        new Date('2026-08-03T11:00:00.000Z'),
      ),
      seriesId: series.id.toString(),
      occurrenceIndex: 0,
      isDetachedFromSeries: false,
      notes: [],
      version: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    apptMap.set(unresolvedChild.id.getValue(), unresolvedChild);

    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
    );

    const res = await genHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toContain('unresolved or cross-tenant child appointments');
  });

  it('PrismaSchedulingUnitOfWork fails closed when $transaction or AsyncLocalStorage is unavailable and cleans up on success/failure', async () => {
    const work = jest.fn(async () => 'should-not-run');
    const rootWithoutTx = {
      appointment: { findFirst: jest.fn() },
    } as unknown as PrismaClient;

    const uowNoTx = new PrismaSchedulingUnitOfWork(rootWithoutTx);
    await expect(uowNoTx.executeInTransaction(work)).rejects.toThrow(
      'Prisma $transaction is required',
    );
    expect(work).not.toHaveBeenCalled();
    expect(rootWithoutTx.appointment.findFirst).not.toHaveBeenCalled();

    const validPrisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({ id: 'tx_1' })),
    } as unknown as PrismaClient;
    const uowNoAls = new PrismaSchedulingUnitOfWork(validPrisma, null);
    await expect(uowNoAls.executeInTransaction(work)).rejects.toThrow(
      'AsyncLocalStorage is required',
    );
    expect(work).not.toHaveBeenCalled();
    expect(validPrisma.$transaction).not.toHaveBeenCalled();

    // Context cleanup after success and rejection
    const uow = new PrismaSchedulingUnitOfWork(validPrisma);
    expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toBeNull();
    await uow.executeInTransaction(async () => {
      expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toEqual({ id: 'tx_1' });
    });
    expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toBeNull();

    await expect(
      uow.executeInTransaction(async () => {
        expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toEqual({ id: 'tx_1' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toBeNull();
  });

  it('isolates concurrent transactions and propagates ambient tx to PrismaRoomRepository without root fallback', async () => {
    let txCounter = 0;
    const rootRoomFindUnique = jest.fn().mockResolvedValue(null);
    const tx1RoomFindUnique = jest.fn().mockResolvedValue(null);
    const tx2RoomFindUnique = jest.fn().mockResolvedValue(null);

    const prisma = {
      room: { findUnique: rootRoomFindUnique },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        txCounter++;
        const current = txCounter;
        return cb({
          room: {
            findUnique: current === 1 ? tx1RoomFindUnique : tx2RoomFindUnique,
          },
        });
      }),
    } as unknown as PrismaClient;

    const uow = new PrismaSchedulingUnitOfWork(prisma);
    const roomRepo = new PrismaRoomRepository(prisma);

    // Outside transaction -> uses root prisma
    await roomRepo.findById('room_root');
    expect(rootRoomFindUnique).toHaveBeenCalledTimes(1);

    // Concurrent transactions -> isolated AsyncLocalStorage per async chain
    await Promise.all([
      uow.executeInTransaction(async () => {
        await new Promise((r) => setTimeout(r, 15));
        await roomRepo.findById('room_tx1');
      }),
      uow.executeInTransaction(async () => {
        await new Promise((r) => setTimeout(r, 5));
        await roomRepo.findById('room_tx2');
      }),
    ]);

    expect(tx1RoomFindUnique).toHaveBeenCalledTimes(1);
    expect(tx2RoomFindUnique).toHaveBeenCalledTimes(1);
    expect(rootRoomFindUnique).toHaveBeenCalledTimes(1);
    expect(PrismaSchedulingUnitOfWork.getCurrentTransactionClient()).toBeNull();
  });

  it('requires explicit UoW construction, rejects NOOP_SCHEDULING_UNIT_OF_WORK in executeTransactional, and fails closed if findBySeriesId is missing', async () => {
    const { seriesMap, seriesRepo, apptRepo, conflictService, idempotencyPort } =
      createInMemoryStore();

    const genNoop = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const createNoop = new CreateRecurrenceSeriesHandler(
      seriesRepo,
      genNoop,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
      idempotencyPort,
    );
    const skipNoop = new SkipRecurrenceOccurrenceHandler(
      seriesRepo,
      apptRepo,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const editSingleNoop = new EditSingleOccurrenceHandler(
      apptRepo,
      seriesRepo,
      conflictService,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const editFutureNoop = new EditFutureOccurrencesHandler(
      seriesRepo,
      apptRepo,
      genNoop,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
      idempotencyPort,
    );
    const cancelNoop = new CancelRecurrenceSeriesHandler(
      seriesRepo,
      apptRepo,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );

    const ctx = { tenantId: 'tenant-a' };
    expect(
      (
        await createNoop.executeTransactional(
          new CreateRecurrenceSeriesCommand(
            {
              clientId: 'c1',
              therapistId: 't1',
              roomId: 'r1',
              serviceType: 'TREATMENT',
              frequency: RecurrenceFrequency.WEEKLY,
              startDate: '2026-08-03T10:00:00.000Z',
              localStartTime: { hour: 10, minute: 0 },
              durationMinutes: 60,
            },
            undefined,
            undefined,
            ctx,
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await genNoop.executeTransactional(
          new GenerateRecurringOccurrencesCommand({ seriesId: 's1' }, undefined, undefined, ctx),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await skipNoop.executeTransactional(
          new SkipRecurrenceOccurrenceCommand(
            { seriesId: 's1', occurrenceIndex: 0 },
            undefined,
            undefined,
            ctx,
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await editSingleNoop.executeTransactional(
          new EditSingleOccurrenceCommand({ appointmentId: 'a1' }, undefined, undefined, ctx),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await editFutureNoop.executeTransactional(
          new EditFutureOccurrencesCommand(
            { seriesId: 's1', fromOccurrenceIndex: 0, fromDate: '2026-08-03T00:00:00.000Z' },
            undefined,
            undefined,
            ctx,
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(
      (
        await cancelNoop.executeTransactional(
          new CancelRecurrenceSeriesCommand(
            { seriesId: 's1', reason: 'Stop' },
            undefined,
            undefined,
            ctx,
          ),
        )
      ).isSuccess,
    ).toBe(false);
    expect(seriesRepo.save).not.toHaveBeenCalled();

    // Missing UoW throws at construction
    expect(
      () =>
        new CancelRecurrenceSeriesHandler(
          seriesRepo,
          apptRepo,
          clock,
          undefined as unknown as SchedulingUnitOfWork,
        ),
    ).toThrow('SchedulingUnitOfWork is required');

    // Missing findBySeriesId fails closed before writes
    const series = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
        }),
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(series.id.toString(), series);

    const incompleteApptRepo = {
      ...apptRepo,
      findBySeriesId: undefined,
    } as unknown as SeriesScopedAppointmentRepository;
    const { uow } = createInMemoryStore();
    const cancelIncomplete = new CancelRecurrenceSeriesHandler(
      seriesRepo,
      incompleteApptRepo,
      clock,
      uow,
    );
    const missingCapRes = await cancelIncomplete.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: series.id.toString(), reason: 'Test' },
        undefined,
        undefined,
        ctx,
      ),
    );
    expect(missingCapRes.isSuccess).toBe(false);
    expect(missingCapRes.getError()).toContain('findBySeriesId is required');
    expect(seriesRepo.save).not.toHaveBeenCalled();
  });

  it('preserves occurrence identity across active, cancelled, detached, cancelled-detached, skipped, modified, new, and multi-series slots', async () => {
    const { seriesMap, apptMap, uow, seriesRepo, apptRepo, conflictService } =
      createInMemoryStore();

    // Series 1: 7 weekly occurrences (0..6)
    const series1 = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 7,
        }),
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    // Index 4: explicitly SKIPPED
    series1.skipOccurrence(4, new Date('2026-08-31T10:00:00.000Z'), 'Holiday skip', clock);
    // Index 5: MODIFIED exception (represented by detached appointment below)
    series1.recordModifiedException(
      5,
      new Date('2026-09-07T10:00:00.000Z'),
      'Moved occurrence 5',
      clock,
    );
    seriesMap.set(series1.id.toString(), series1);

    const makeAppt = (
      id: string,
      seriesId: string,
      occurrenceIndex: number,
      status: AppointmentStatus,
      isDetachedFromSeries: boolean,
    ): Appointment =>
      Appointment.reconstitute({
        id: AppointmentId.create(id),
        tenantId: 'tenant-a',
        ownershipStatus: LegacyOwnershipStatus.VERIFIED,
        legacyPractitionerLabel: null,
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
        status,
        timeRange: TimeRange.create(
          new Date(Date.UTC(2026, 7, 3 + occurrenceIndex * 7, 10, 0)),
          new Date(Date.UTC(2026, 7, 3 + occurrenceIndex * 7, 11, 0)),
        ),
        seriesId,
        occurrenceIndex,
        isDetachedFromSeries,
        notes: [],
        version: 1,
        createdAt: clock.now(),
        updatedAt: clock.now(),
      });

    // 0: Active
    apptMap.set(
      'occ_0_active',
      makeAppt('occ_0_active', series1.id.toString(), 0, AppointmentStatus.SCHEDULED, false),
    );
    // 1: Cancelled (non-detached)
    apptMap.set(
      'occ_1_cancelled',
      makeAppt('occ_1_cancelled', series1.id.toString(), 1, AppointmentStatus.CANCELLED, false),
    );
    // 2: Detached (active)
    apptMap.set(
      'occ_2_detached',
      makeAppt('occ_2_detached', series1.id.toString(), 2, AppointmentStatus.SCHEDULED, true),
    );
    // 3: Cancelled + Detached
    apptMap.set(
      'occ_3_cancelled_detached',
      makeAppt(
        'occ_3_cancelled_detached',
        series1.id.toString(),
        3,
        AppointmentStatus.CANCELLED,
        true,
      ),
    );
    // 5: Modified + Detached
    apptMap.set(
      'occ_5_modified_detached',
      makeAppt(
        'occ_5_modified_detached',
        series1.id.toString(),
        5,
        AppointmentStatus.SCHEDULED,
        true,
      ),
    );
    // 6: Genuinely new (not yet persisted)

    // Series 2: independent series with occurrenceIndex 0..1
    const series2 = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T12:00:00.000Z'),
          localStartTime: { hour: 12, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
        }),
        clientId: 'c2',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(series2.id.toString(), series2);

    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
    );

    const res1 = await genHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series1.id.toString(), horizonDays: 60 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(res1.isSuccess).toBe(true);
    const val1 = res1.getValue();
    // Only index 6 should be generated; 4 is skipped; 0,1,2,3,5 already exist
    expect(val1.generatedCount).toBe(1);
    expect(val1.skippedCount).toBe(1);
    expect(val1.existingCount).toBe(5);
    expect(val1.generatedAppointments).toHaveLength(1);
    expect(val1.generatedAppointments[0]!.occurrenceIndex).toBe(6);

    // Existing cancelled/detached rows remain untouched
    expect(apptMap.get('occ_1_cancelled')?.status).toBe(AppointmentStatus.CANCELLED);
    expect(apptMap.get('occ_3_cancelled_detached')?.status).toBe(AppointmentStatus.CANCELLED);
    expect(apptMap.get('occ_2_detached')?.isDetachedFromSeries).toBe(true);

    // Series 2 generates its own occurrenceIndex 0 and 1 independently
    const res2 = await genHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series2.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(res2.isSuccess).toBe(true);
    expect(res2.getValue().generatedCount).toBe(2);
    expect(res2.getValue().generatedAppointments.map((a) => a.occurrenceIndex)).toEqual([0, 1]);

    // Cancelled non-detached UNRESOLVED child still blocks generation
    const series3 = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T14:00:00.000Z'),
          localStartTime: { hour: 14, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
        }),
        clientId: 'c3',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(series3.id.toString(), series3);
    apptMap.set(
      'occ_unresolved_cancelled',
      Appointment.reconstitute({
        id: AppointmentId.create('occ_unresolved_cancelled'),
        tenantId: null,
        ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
        legacyPractitionerLabel: 'Gio',
        clientId: 'c3',
        therapistId: 'Gio',
        roomId: 'r1',
        type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
        status: AppointmentStatus.CANCELLED,
        timeRange: TimeRange.create(
          new Date('2026-08-03T14:00:00.000Z'),
          new Date('2026-08-03T15:00:00.000Z'),
        ),
        seriesId: series3.id.toString(),
        occurrenceIndex: 0,
        isDetachedFromSeries: false,
        notes: [],
        version: 1,
        createdAt: clock.now(),
        updatedAt: clock.now(),
      }),
    );

    const res3 = await genHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series3.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(res3.isSuccess).toBe(false);
    expect(res3.getError()).toContain('unresolved or cross-tenant child appointments');
  });

  it('rolls back enclosing UoW transaction when DuplicateOccurrenceException is thrown mid-generation', async () => {
    const { seriesMap, apptMap, uow, seriesRepo, apptRepo, conflictService } =
      createInMemoryStore();

    const series = RecurrenceSeries.create(
      {
        tenantId: 'tenant-a',
        pattern: RecurrencePattern.create({
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 3,
        }),
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
      },
      clock,
    );
    seriesMap.set(series.id.toString(), series);

    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
    );

    // 1st occurrence saves, 2nd throws DuplicateOccurrenceException -> entire batch rolls back
    let saveCalls = 0;
    (apptRepo.save as jest.Mock).mockImplementation(async (appt: Appointment) => {
      saveCalls++;
      if (saveCalls === 1) {
        apptMap.set(appt.id.getValue(), appt);
        return;
      }
      throw new DuplicateOccurrenceException(appt.seriesId, appt.occurrenceIndex);
    });

    const res = await genHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: series.id.toString(), horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );

    expect(saveCalls).toBe(2);
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toContain(
      `Duplicate recurrence occurrence '1' for series '${series.id.toString()}'`,
    );
    expect(apptMap.size).toBe(0);
  });
});
