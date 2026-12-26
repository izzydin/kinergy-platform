import {
  Appointment,
  BusinessCalendarService,
  ConflictDetectionService,
  DuplicateOccurrenceException,
  RecurrenceFrequency,
  RecurrenceSeries,
  RecurrenceSeriesRepository,
  Room,
  RoomId,
  SeriesScopedAppointmentRepository,
  TestClock,
  TherapistSchedule,
  WorkingHours,
} from '../../domain';
import {
  RecurrenceCommandIdempotencyStatus,
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  RecurrenceIdempotencyRecord,
} from '../shared/recurrence-idempotency.port';
import { SchedulingUnitOfWork } from '../shared/scheduling-unit-of-work.port';
import { CreateRecurrenceSeriesCommand } from './commands/create-recurrence-series.command';
import { EditFutureOccurrencesCommand } from './commands/edit-future-occurrences.command';
import { EditSingleOccurrenceCommand } from './commands/edit-single-occurrence.command';
import { GenerateRecurringOccurrencesCommand } from './commands/generate-recurring-occurrences.command';
import { SkipRecurrenceOccurrenceCommand } from './commands/skip-recurrence-occurrence.command';
import { CancelRecurrenceSeriesCommand } from './commands/cancel-recurrence-series.command';
import { CancelRecurrenceSeriesHandler } from './handlers/cancel-recurrence-series.handler';
import { CreateRecurrenceSeriesHandler } from './handlers/create-recurrence-series.handler';
import { EditFutureOccurrencesHandler } from './handlers/edit-future-occurrences.handler';
import { EditSingleOccurrenceHandler } from './handlers/edit-single-occurrence.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';
import { SkipRecurrenceOccurrenceHandler } from './handlers/skip-recurrence-occurrence.handler';
import {
  RecurrenceObservabilityEvent,
  RecurrenceObservabilityPort,
  sanitizeRecurrenceObservabilityEvent,
} from './recurrence-observability.port';

describe('PRO-05B.4.7.3 Recurrence Observability & Audit Instrumentation', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));
  const tenantId = 'tenant-obs-1';
  const actorId = 'actor-obs-1';
  const correlationId = 'corr-obs-123';

  function setup(customPort?: RecurrenceObservabilityPort) {
    const events: RecurrenceObservabilityEvent[] = [];
    const port: RecurrenceObservabilityPort = customPort ?? {
      emit: (e) => events.push(e),
    };

    const seriesMap = new Map<string, RecurrenceSeries>();
    const apptMap = new Map<string, Appointment>();
    const idemMap = new Map<string, RecurrenceIdempotencyRecord>();

    const uow: SchedulingUnitOfWork = {
      executeInTransaction: async <T>(work: () => Promise<T>): Promise<T> => {
        const sSnap = new Map(seriesMap);
        const aSnap = new Map(apptMap);
        const iSnap = new Map(idemMap);
        try {
          return await work();
        } catch (err) {
          seriesMap.clear();
          sSnap.forEach((v, k) => seriesMap.set(k, v));
          apptMap.clear();
          aSnap.forEach((v, k) => apptMap.set(k, v));
          idemMap.clear();
          iSnap.forEach((v, k) => idemMap.set(k, v));
          throw err;
        }
      },
    };

    const seriesRepo: RecurrenceSeriesRepository = {
      findById: async (id) => seriesMap.get(String(id)) ?? null,
      findByIdForTenant: async (id, tId) => {
        const s = seriesMap.get(String(id));
        return s && s.tenantId === tId ? s : null;
      },
      findByIdForTenantForUpdate: async (id, tId) => {
        const s = seriesMap.get(String(id));
        return s && s.tenantId === tId ? s : null;
      },
      findByClientId: async () => [],
      findByClientIdForTenant: async () => [],
      save: async (s) => {
        seriesMap.set(s.id.toString(), s);
      },
    };

    const apptRepo: SeriesScopedAppointmentRepository = {
      findById: async (id) => apptMap.get(String(id)) ?? null,
      findByIdForTenant: async (id, tId) => {
        const a = apptMap.get(String(id));
        return a && a.tenantId === tId ? a : null;
      },
      findBySeriesId: async (sId) => Array.from(apptMap.values()).filter((a) => a.seriesId === sId),
      findConflictingAppointments: async () => [],
      findAppointmentsByRange: async () => [],
      findAppointmentsForTherapist: async () => [],
      findAppointmentsForRoom: async () => [],
      findAppointmentsForClient: async () => [],
      save: jest.fn(async (a) => {
        apptMap.set(a.id.getValue(), a);
      }),
    };

    const idemPort: RecurrenceIdempotencyPort = {
      findByScope: async <TResult = unknown>(
        tId: string,
        op: RecurrenceCommandOperationType,
        key: string,
      ) => (idemMap.get(`${tId}:${op}:${key}`) as RecurrenceIdempotencyRecord<TResult>) ?? null,
      createInProgress: async (p) => {
        const rec: RecurrenceIdempotencyRecord = {
          id: `idem-op-${idemMap.size + 1}`,
          tenantId: p.tenantId,
          operationType: p.operationType,
          idempotencyKey: p.idempotencyKey,
          requestFingerprint: p.requestFingerprint,
          status: RecurrenceCommandIdempotencyStatus.IN_PROGRESS,
          resultJson: null,
          errorCode: null,
          errorMessage: null,
        };
        idemMap.set(`${p.tenantId}:${p.operationType}:${p.idempotencyKey}`, rec);
        return rec;
      },
      retryFromFailed: async () => false,
      markCompleted: async (p) => {
        const k = `${p.tenantId}:${p.operationType}:${p.idempotencyKey}`;
        const cur = idemMap.get(k)!;
        idemMap.set(k, {
          ...cur,
          status: RecurrenceCommandIdempotencyStatus.COMPLETED,
          resultJson: p.resultJson,
        });
      },
    };

    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      apptRepo,
      {
        findByTherapistId: async (therapistId) =>
          TherapistSchedule.create({
            therapistId,
            workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
            timezone: 'UTC',
          }),
        save: async () => undefined,
      },
      {
        findById: async (id) =>
          Room.create({
            id: RoomId.create(typeof id === 'string' ? id : id.getValue()),
            name: 'Room',
            capacity: 2,
          }),
        findAvailableRooms: async () => [],
        findAll: async () => [],
        save: async () => undefined,
      },
    );

    const generateHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      uow,
      port,
    );
    const createHandler = new CreateRecurrenceSeriesHandler(
      seriesRepo,
      generateHandler,
      clock,
      uow,
      idemPort,
      port,
    );
    const skipHandler = new SkipRecurrenceOccurrenceHandler(seriesRepo, apptRepo, clock, uow, port);
    const editSingleHandler = new EditSingleOccurrenceHandler(
      apptRepo,
      seriesRepo,
      conflictService,
      clock,
      uow,
      port,
    );
    const editFutureHandler = new EditFutureOccurrencesHandler(
      seriesRepo,
      apptRepo,
      generateHandler,
      clock,
      uow,
      idemPort,
      port,
    );
    const cancelHandler = new CancelRecurrenceSeriesHandler(seriesRepo, apptRepo, clock, uow, port);

    return {
      events,
      seriesMap,
      apptMap,
      apptRepo,
      generateHandler,
      createHandler,
      skipHandler,
      editSingleHandler,
      editFutureHandler,
      cancelHandler,
    };
  }

  it('instruments Create -> nested Generate, Replay, KeyReuse, and never logs PII, keys, or fingerprints', async () => {
    const ctx = setup();
    const secretKey = 'SECRET_RAW_IDEM_KEY_DO_NOT_LOG';
    const cmd = new CreateRecurrenceSeriesCommand(
      {
        clientId: 'client-pii-check',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: new Date('2026-08-03T10:00:00.000Z'),
        maxOccurrences: 2,
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
        idempotencyKey: secretKey,
      },
      undefined,
      undefined,
      { tenantId, actorId, correlationId },
    );

    const first = await ctx.createHandler.executeTransactional(cmd);
    expect(first.isSuccess).toBe(true);

    // Nested Generate emits nested_generation.completed (NOT independent operation.succeeded)
    const nestedSuccess = ctx.events.filter(
      (e) => e.eventName === 'recurrence.nested_generation.completed',
    );
    expect(nestedSuccess).toHaveLength(1);
    expect(nestedSuccess[0]?.parentOperationType).toBe('CREATE_RECURRENCE_SERIES');
    expect(nestedSuccess[0]?.correlationId).toBe(correlationId);

    const opSucceeded = ctx.events.filter((e) => e.eventName === 'recurrence.operation.succeeded');
    expect(opSucceeded).toHaveLength(1);
    expect(opSucceeded[0]?.operationType).toBe('CREATE_RECURRENCE_SERIES');
    expect(opSucceeded[0]?.idempotencyOperationId).toBe('idem-op-1');
    expect(ctx.events.some((e) => e.eventName === 'recurrence.series_lock.acquired')).toBe(true);

    // Replay
    ctx.events.length = 0;
    const replay = await ctx.createHandler.executeTransactional(cmd);
    expect(replay.isSuccess).toBe(true);
    expect(ctx.events.some((e) => e.eventName === 'recurrence.operation.replayed')).toBe(true);

    // Key reuse conflict
    ctx.events.length = 0;
    const conflict = await ctx.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          ...cmd.input,
          durationMinutes: 45,
        },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(conflict.isSuccess).toBe(false);
    expect(
      ctx.events.some(
        (e) =>
          e.eventName === 'recurrence.operation.failed' &&
          e.outcome === 'CONFLICT' &&
          e.errorCode === 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
      ),
    ).toBe(true);

    // Zero raw idempotency key in all serialized events
    expect(JSON.stringify(ctx.events)).not.toContain(secretKey);
  });

  it('never emits committed-success on transaction rollback and never leaks raw exception messages', async () => {
    const ctx = setup();
    (ctx.apptRepo.save as jest.Mock).mockRejectedValueOnce(
      new Error('RAW_SQL_SENSITIVE_CONNECTION_STRING'),
    );

    const fail = await ctx.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          maxOccurrences: 2,
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          idempotencyKey: 'key-rb-1',
        },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );

    expect(fail.isSuccess).toBe(false);
    expect(ctx.events.some((e) => e.eventName === 'recurrence.operation.succeeded')).toBe(false);
    expect(ctx.events.some((e) => e.eventName === 'recurrence.nested_generation.completed')).toBe(
      false,
    );
    expect(
      ctx.events.some(
        (e) =>
          e.eventName === 'recurrence.operation.failed' &&
          e.outcome === 'INFRASTRUCTURE_FAILED' &&
          e.errorCode === 'RECURRENCE_INFRASTRUCTURE_ERROR',
      ),
    ).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain('RAW_SQL_SENSITIVE_CONNECTION_STRING');
  });

  it('instruments Skip, EditSingle, EditFuture, Cancel, DuplicateOccurrence, and swallows telemetry failures', async () => {
    const ctx = setup();
    const seeded = await ctx.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          maxOccurrences: 3,
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          idempotencyKey: 'key-all-ops',
        },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    const seriesId = seeded.getValue().series.id;
    const appts = Array.from(ctx.apptMap.values());

    // Skip (with free-text reason that must NOT appear in logs)
    ctx.events.length = 0;
    const skipRes = await ctx.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId, occurrenceIndex: 0, reason: 'PATIENT_PRIVATE_REASON' },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(skipRes.isSuccess).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain('PATIENT_PRIVATE_REASON');

    // EditSingle (with free-text note that must NOT appear in logs)
    ctx.events.length = 0;
    const esRes = await ctx.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand(
        { appointmentId: appts[1]!.id.getValue(), notes: 'PATIENT_PRIVATE_NOTE' },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(esRes.isSuccess).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain('PATIENT_PRIVATE_NOTE');

    // EditFuture & Cancel
    const efRes = await ctx.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId,
          fromOccurrenceIndex: 2,
          fromDate: new Date('2026-08-17T00:00:00.000Z'),
          idempotencyKey: 'key-ef-ops',
        },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(efRes.isSuccess).toBe(true);

    const cancelRes = await ctx.cancelHandler.executeTransactional(
      new CancelRecurrenceSeriesCommand(
        { seriesId: efRes.getValue().newSeriesId, reason: 'PRIVATE_CANCEL_REASON' },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(cancelRes.isSuccess).toBe(true);
    expect(JSON.stringify(ctx.events)).not.toContain('PRIVATE_CANCEL_REASON');

    // Telemetry throwing never breaks business execution
    const throwingCtx = setup({
      emit: () => {
        throw new Error('Telemetry sink down');
      },
    });
    const okDespiteTelemetryFailure = await throwingCtx.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c2',
          therapistId: 't2',
          roomId: 'r2',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          maxOccurrences: 1,
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          idempotencyKey: 'key-telemetry-fail',
        },
        undefined,
        undefined,
        { tenantId, actorId, correlationId },
      ),
    );
    expect(okDespiteTelemetryFailure.isSuccess).toBe(true);

    // Sanitizer strips arbitrary extra fields
    const dirty = {
      eventName: 'recurrence.operation.succeeded',
      operationType: 'SKIP_RECURRENCE_OCCURRENCE',
      outcome: 'SUCCEEDED',
      durationMs: -5,
      timestamp: '2026-08-01T08:00:00.000Z',
      idempotencyKey: 'RAW_KEY',
      notes: 'PRIVATE_NOTE',
    } as unknown as RecurrenceObservabilityEvent;
    const clean = sanitizeRecurrenceObservabilityEvent(dirty);
    expect(clean.durationMs).toBe(0);
    expect((clean as unknown as Record<string, unknown>).idempotencyKey).toBeUndefined();
    expect((clean as unknown as Record<string, unknown>).notes).toBeUndefined();

    // Missing context fails closed & public execute remains disabled
    const noTenant = await ctx.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand({ seriesId }),
    );
    expect(noTenant.isSuccess).toBe(false);
    const disabledExec = await ctx.skipHandler.execute(
      new SkipRecurrenceOccurrenceCommand({ seriesId, occurrenceIndex: 0 }),
    );
    expect(disabledExec.getErrorDetails()?.code).toBe('RECURRENCE_DISABLED');

    // DuplicateOccurrenceException logged with errorCode
    ctx.events.length = 0;
    const origFindBySeries = ctx.apptRepo.findBySeriesId;
    ctx.apptRepo.findBySeriesId = async () => [];
    (ctx.apptRepo.save as jest.Mock).mockRejectedValueOnce(
      new DuplicateOccurrenceException('s1', 0),
    );
    await ctx.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        { seriesId, windowStart: new Date('2026-08-03T00:00:00.000Z'), horizonDays: 30 },
        undefined,
        undefined,
        {
          tenantId,
          correlationId,
        },
      ),
    );
    ctx.apptRepo.findBySeriesId = origFindBySeries;
    expect(
      ctx.events.some(
        (e) =>
          e.eventName === 'recurrence.operation.failed' &&
          e.errorCode === 'DUPLICATE_RECURRENCE_OCCURRENCE',
      ),
    ).toBe(true);
  });
});
