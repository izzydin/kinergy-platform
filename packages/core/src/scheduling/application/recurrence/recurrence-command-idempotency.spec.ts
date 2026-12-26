import * as fs from 'fs';
import * as path from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  Appointment,
  AppointmentId,
  ConflictDetectionService,
  LegacyOwnershipStatus,
  RecurrenceFrequency,
  RecurrenceOwnershipStatus,
  RecurrenceSeries,
  RecurrenceSeriesId,
  RecurrenceSeriesRepository,
  SeriesScopedAppointmentRepository,
  TestClock,
} from '../../domain';
import { PrismaRecurrenceIdempotencyAdapter } from '../../infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter';
import { PrismaSchedulingUnitOfWork } from '../../infrastructure/persistence/prisma/services/prisma-scheduling-unit-of-work';
import {
  IdempotencyRecordConflictError,
  RecurrenceCommandIdempotencyStatus,
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  RecurrenceIdempotencyRecord,
} from '../shared/recurrence-idempotency.port';
import { SchedulingUnitOfWork } from '../shared/scheduling-unit-of-work.port';
import { CreateRecurrenceSeriesCommand } from './commands/create-recurrence-series.command';
import { EditFutureOccurrencesCommand } from './commands/edit-future-occurrences.command';
import { CreateRecurrenceSeriesHandler } from './handlers/create-recurrence-series.handler';
import { EditFutureOccurrencesHandler } from './handlers/edit-future-occurrences.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';

describe('PRO-05B.4.5.3 Recurrence Command Idempotency Suite', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));

  const createHarness = () => {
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
        const sSnap = new Map(Array.from(seriesMap.entries()).map(([k, v]) => [k, cloneSeries(v)]));
        const aSnap = new Map(apptMap);
        const iSnap = new Map(idempotencyMap);
        try {
          return await work();
        } catch (err) {
          seriesMap.clear();
          sSnap.forEach((v, k) => seriesMap.set(k, v));
          apptMap.clear();
          aSnap.forEach((v, k) => apptMap.set(k, v));
          idempotencyMap.clear();
          iSnap.forEach((v, k) => idempotencyMap.set(k, v));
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
        });
        return true;
      }),
      markCompleted: jest.fn(async (params) => {
        const k = scopeKey(params.tenantId, params.operationType, params.idempotencyKey);
        const existing = idempotencyMap.get(k);
        if (!existing) throw new Error('Missing idempotency record');
        idempotencyMap.set(k, {
          ...existing,
          status: RecurrenceCommandIdempotencyStatus.COMPLETED,
          resultJson: params.resultJson,
        });
      }),
    };

    const seriesRepo: RecurrenceSeriesRepository = {
      findById: jest.fn(async () => null),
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
        return cloneSeries(found);
      }),
      findByIdForTenantForUpdate: jest.fn(
        async (id: RecurrenceSeriesId | string, tenantId: string) =>
          seriesRepo.findByIdForTenant!(id, tenantId),
      ),
      findByClientId: jest.fn(async () => []),
      findByClientIdForTenant: jest.fn(async () => []),
      save: jest.fn(async (series: RecurrenceSeries) => {
        seriesMap.set(series.id.toString(), cloneSeries(series));
      }),
    };

    const apptRepo: SeriesScopedAppointmentRepository = {
      findById: jest.fn(async () => null),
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
      findAppointmentsByRange: jest.fn(async () => []),
      findAppointmentsByRangeForTenant: jest.fn(async () => []),
      save: jest.fn(async (appt: Appointment) => {
        apptMap.set(appt.id.getValue(), appt);
      }),
    };

    const conflictService = {
      detectConflicts: jest.fn(async () => []),
    } as unknown as ConflictDetectionService;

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
    const editFutureHandler = new EditFutureOccurrencesHandler(
      seriesRepo,
      apptRepo,
      genHandler,
      clock,
      uow,
      idempotencyPort,
    );

    return {
      seriesMap,
      apptMap,
      idempotencyMap,
      idempotencyPort,
      seriesRepo,
      apptRepo,
      createHandler,
      editFutureHandler,
      scopeKey,
    };
  };

  it('covers CreateRecurrenceSeries idempotency: first run, replay, key-reuse conflict, different keys, tenant & op isolation, rollback & retry', async () => {
    const {
      seriesMap,
      apptMap,
      idempotencyMap,
      apptRepo,
      createHandler,
      editFutureHandler,
      scopeKey,
    } = createHarness();

    const baseInput = {
      clientId: 'c1',
      therapistId: 't1',
      roomId: 'r1',
      serviceType: 'TREATMENT',
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      localStartTime: { hour: 10, minute: 0 },
      durationMinutes: 60,
      maxOccurrences: 2,
      horizonDays: 30,
      idempotencyKey: 'create-key-1',
    };

    // Missing idempotencyKey fails before business mutation
    const missingKey = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseInput, idempotencyKey: '   ' },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(missingKey.isSuccess).toBe(false);
    expect(missingKey.getError()).toContain('idempotencyKey is required');
    expect(seriesMap.size).toBe(0);

    // 1. First execution with new key
    const first = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(baseInput, 'cmd-1', new Date('2026-08-01T08:00:00Z'), {
        tenantId: 'tenant-a',
        actorId: 'usr_a',
      }),
    );
    expect(first.isSuccess).toBe(true);
    expect(seriesMap.size).toBe(1);
    expect(apptMap.size).toBe(2);

    // 2. Replay after successful completion (different volatile commandId/timestamp, same key & semantic input)
    const replay = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(baseInput, 'cmd-2', new Date('2026-08-01T09:00:00Z'), {
        tenantId: 'tenant-a',
        actorId: 'usr_a',
      }),
    );
    expect(replay.isSuccess).toBe(true);
    expect(replay.getValue()).toEqual(first.getValue());
    expect(seriesMap.size).toBe(1);
    expect(apptMap.size).toBe(2);

    // 3. Same key with different fingerprint rejected
    const reuseConflict = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseInput, durationMinutes: 45 },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(reuseConflict.isSuccess).toBe(false);
    expect(reuseConflict.getError()).toContain('different parameters');
    expect(seriesMap.size).toBe(1);

    // 4. Tenant isolation: identical key in tenant-b executes independently
    const tenantB = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(baseInput, undefined, undefined, {
        tenantId: 'tenant-b',
      }),
    );
    expect(tenantB.isSuccess).toBe(true);
    expect(tenantB.getValue().series.id).not.toBe(first.getValue().series.id);
    expect(seriesMap.size).toBe(2);
    expect(apptMap.size).toBe(4);

    // 5. Different key in tenant-a executes independently
    const secondKey = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseInput, idempotencyKey: 'create-key-2' },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(secondKey.isSuccess).toBe(true);
    expect(seriesMap.size).toBe(3);

    // 6. Failure during generation rolls back both business mutation and idempotency record, then retry succeeds
    (apptRepo.save as jest.Mock).mockRejectedValueOnce(new Error('Simulated DB failure'));
    const failedRun = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseInput, idempotencyKey: 'create-key-rollback' },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(failedRun.isSuccess).toBe(false);
    expect(seriesMap.size).toBe(3);
    expect(
      idempotencyMap.has(
        scopeKey(
          'tenant-a',
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'create-key-rollback',
        ),
      ),
    ).toBe(false);

    const retryAfterRollback = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        { ...baseInput, idempotencyKey: 'create-key-rollback' },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(retryAfterRollback.isSuccess).toBe(true);
    expect(seriesMap.size).toBe(4);

    // 7. Operation-type isolation: EditFuture using 'create-key-1' does not collide with CreateRecurrenceSeries
    const editWithSameKey = await editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: first.getValue().series.id,
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          newLocalStartTime: { hour: 15, minute: 0 },
          idempotencyKey: 'create-key-1',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(editWithSameKey.isSuccess).toBe(true);

    // 8. EditFuture replay returns exact original result without forking again
    const editReplay = await editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: first.getValue().series.id,
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          newLocalStartTime: { hour: 15, minute: 0 },
          idempotencyKey: 'create-key-1',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(editReplay.isSuccess).toBe(true);
    expect(editReplay.getValue()).toEqual(editWithSameKey.getValue());
    expect(seriesMap.size).toBe(5);
  });

  it('handles OUTCOME_UNKNOWN reconciliation requirement, IN_PROGRESS lock, and concurrent P2002 race safely', async () => {
    const {
      seriesMap,
      idempotencyMap,
      idempotencyPort,
      createHandler,
      editFutureHandler,
      scopeKey,
    } = createHarness();

    // OUTCOME_UNKNOWN never blindly retries
    const first = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
          horizonDays: 30,
          idempotencyKey: 'k-ambig',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(first.isSuccess).toBe(true);

    const k = scopeKey(
      'tenant-a',
      RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
      'k-ambig',
    );
    const existing = idempotencyMap.get(k)!;
    idempotencyMap.set(k, {
      ...existing,
      status: RecurrenceCommandIdempotencyStatus.OUTCOME_UNKNOWN,
    });

    const ambigRes = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
          horizonDays: 30,
          idempotencyKey: 'k-ambig',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(ambigRes.isSuccess).toBe(false);
    expect(ambigRes.getError()).toContain('requires reconciliation');

    // IN_PROGRESS rejects duplicate execution
    idempotencyMap.set(k, {
      ...existing,
      status: RecurrenceCommandIdempotencyStatus.IN_PROGRESS,
    });
    const inProgRes = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
          horizonDays: 30,
          idempotencyKey: 'k-ambig',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(inProgRes.isSuccess).toBe(false);
    expect(inProgRes.getError()).toContain('currently in progress');

    // Concurrent race simulation: 2nd request hits IdempotencyRecordConflictError and replays 1st result
    idempotencyMap.set(k, {
      ...existing,
      status: RecurrenceCommandIdempotencyStatus.COMPLETED,
    });
    (idempotencyPort.findByScope as jest.Mock).mockResolvedValueOnce(null);
    (idempotencyPort.createInProgress as jest.Mock).mockRejectedValueOnce(
      new IdempotencyRecordConflictError(
        'tenant-a',
        RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
        'k-ambig',
      ),
    );
    const raceReplay = await createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          maxOccurrences: 2,
          horizonDays: 30,
          idempotencyKey: 'k-ambig',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(raceReplay.isSuccess).toBe(true);
    expect(raceReplay.getValue()).toEqual(first.getValue());
    expect(seriesMap.size).toBe(1);

    // EditFuture rollback on missing series leaves no idempotency record
    const editMissing = await editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: 'missing_series',
          fromOccurrenceIndex: 0,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          idempotencyKey: 'edit-missing-1',
        },
        undefined,
        undefined,
        { tenantId: 'tenant-a' },
      ),
    );
    expect(editMissing.isSuccess).toBe(false);
    expect(
      idempotencyMap.has(
        scopeKey(
          'tenant-a',
          RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          'edit-missing-1',
        ),
      ),
    ).toBe(false);
  });

  it('PrismaRecurrenceIdempotencyAdapter propagates ambient tx and translates P2002 to IdempotencyRecordConflictError', async () => {
    const txClient = {
      recurrenceCommandIdempotency: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '6.19.3',
            meta: { target: ['tenant_id', 'operation_type', 'idempotency_key'] },
          }),
        ),
      },
    };
    const rootPrisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txClient)),
    } as unknown as PrismaClient;

    const uow = new PrismaSchedulingUnitOfWork(rootPrisma);
    const adapter = new PrismaRecurrenceIdempotencyAdapter(rootPrisma);

    await uow.executeInTransaction(async () => {
      const found = await adapter.findByScope(
        'tenant-a',
        RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
        'k1',
      );
      expect(found).toBeNull();

      await expect(
        adapter.createInProgress({
          tenantId: 'tenant-a',
          operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          idempotencyKey: 'k1',
          requestFingerprint: 'fp1',
        }),
      ).rejects.toBeInstanceOf(IdempotencyRecordConflictError);
    });

    expect(txClient.recurrenceCommandIdempotency.findUnique).toHaveBeenCalledTimes(1);
    expect(txClient.recurrenceCommandIdempotency.create).toHaveBeenCalledTimes(1);
  });

  it('validates 20261224000003_add_recurrence_command_idempotency migration SQL statically', () => {
    const sqlPath = path.resolve(
      __dirname,
      '../../../../../../prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql',
    );
    expect(fs.existsSync(sqlPath)).toBe(true);
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).toContain('CREATE TABLE "recurrence_command_idempotency"');
    expect(sql).toContain(
      'ON "recurrence_command_idempotency"("tenant_id", "operation_type", "idempotency_key")',
    );
  });
});
