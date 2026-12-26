import {
  Appointment,
  BusinessCalendarService,
  ConflictDetectionService,
  DuplicateOccurrenceException,
  IdempotencyKeyRequiredException,
  IdempotencyKeyReuseException,
  IdempotencyOperationInProgressException,
  IdempotencyReconciliationRequiredException,
  OccurrenceAlreadyModifiedException,
  OptimisticLockException,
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
  WorkingHours,
} from '../../domain';
import { ApplicationResult } from '../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../shared/scheduling-unit-of-work.port';
import {
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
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
import {
  GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
  toRecurrenceApplicationFailure,
} from './recurrence-application-error';

describe('PRO-05B.4.7.1 Typed Recurrence Application Error Propagation', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));
  const tenantId = 'tenant-err-1';

  const makeMockDeps = () => {
    const seriesMap = new Map<string, RecurrenceSeries>();
    const apptMap = new Map<string, Appointment>();

    const uow: SchedulingUnitOfWork = {
      executeInTransaction: async <T>(work: () => Promise<T>): Promise<T> => work(),
    };

    const seriesRepo: RecurrenceSeriesRepository = {
      findById: jest.fn(async (id) => seriesMap.get(String(id)) ?? null),
      findByIdForTenant: jest.fn(async (id, tId) => {
        const s = seriesMap.get(String(id));
        return s && s.tenantId === tId ? s : null;
      }),
      findByIdForTenantForUpdate: jest.fn(async (id, tId) => {
        const s = seriesMap.get(String(id));
        return s && s.tenantId === tId ? s : null;
      }),
      findByClientId: jest.fn(async () => []),
      findByClientIdForTenant: jest.fn(async () => []),
      save: jest.fn(async (s) => {
        seriesMap.set(s.id.toString(), s);
      }),
    };

    const apptRepo: SeriesScopedAppointmentRepository = {
      findById: jest.fn(async (id) => apptMap.get(String(id)) ?? null),
      findByIdForTenant: jest.fn(async (id, tId) => {
        const a = apptMap.get(String(id));
        return a && a.tenantId === tId ? a : null;
      }),
      findBySeriesId: jest.fn(async (sId) =>
        Array.from(apptMap.values()).filter((a) => a.seriesId === sId),
      ),
      findConflictingAppointments: jest.fn(async () => []),
      findAppointmentsByRange: jest.fn(async () => []),
      findAppointmentsForTherapist: jest.fn(async () => []),
      findAppointmentsForRoom: jest.fn(async () => []),
      findAppointmentsForClient: jest.fn(async () => []),
      save: jest.fn(async (a) => {
        apptMap.set(a.id.getValue(), a);
      }),
    };

    const idempotencyPort: RecurrenceIdempotencyPort = {
      findByScope: jest.fn(async () => null),
      createInProgress: jest.fn(async (p) => ({
        id: 'idem-1',
        tenantId: p.tenantId,
        operationType: p.operationType,
        idempotencyKey: p.idempotencyKey,
        requestFingerprint: p.requestFingerprint,
        status: 'IN_PROGRESS' as never,
        resultJson: null,
        errorCode: null,
        errorMessage: null,
      })),
      retryFromFailed: jest.fn(async () => false),
      markCompleted: jest.fn(async () => undefined),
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
      seriesMap,
      apptMap,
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
  };

  it('preserves backward compatibility on ApplicationResult and sanitizes raw infrastructure errors', () => {
    const legacyFail = ApplicationResult.fail('Plain error message');
    expect(legacyFail.isSuccess).toBe(false);
    expect(legacyFail.getError()).toBe('Plain error message');
    expect(legacyFail.getErrorDetails()).toBeUndefined();

    const sqlLeak = new Error('PrismaClientKnownRequestError: relation "appointments" failed');
    const converted = toRecurrenceApplicationFailure(sqlLeak);
    expect(converted.getErrorDetails()?.code).toBe('RECURRENCE_INFRASTRUCTURE_ERROR');
    expect(converted.getErrorDetails()?.category).toBe('INFRASTRUCTURE');
    expect(converted.getErrorDetails()?.message).toBe(GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE);
    expect(converted.getErrorDetails()?.message).not.toContain('Prisma');
    expect(converted.getErrorDetails()?.cause).toBe(sqlLeak);
  });

  it('preserves typed error codes across all six handlers on execute(), missing context, NOOP UoW, and not-found', async () => {
    const deps = makeMockDeps();

    // Public execute() gates remain fail-closed with RECURRENCE_DISABLED
    const execResults = await Promise.all([
      deps.createHandler.execute(
        new CreateRecurrenceSeriesCommand({
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
        }),
      ),
      deps.generateHandler.execute(new GenerateRecurringOccurrencesCommand({ seriesId: 's1' })),
      deps.skipHandler.execute(
        new SkipRecurrenceOccurrenceCommand({ seriesId: 's1', occurrenceIndex: 0 }),
      ),
      deps.editSingleHandler.execute(new EditSingleOccurrenceCommand({ appointmentId: 'a1' })),
      deps.editFutureHandler.execute(
        new EditFutureOccurrencesCommand({
          seriesId: 's1',
          fromOccurrenceIndex: 0,
          fromDate: new Date('2026-08-03T10:00:00.000Z'),
        }),
      ),
      deps.cancelHandler.execute(
        new CancelRecurrenceSeriesCommand({ seriesId: 's1', reason: 'Stop' }),
      ),
    ]);

    for (const r of execResults) {
      expect(r.isSuccess).toBe(false);
      expect(r.getErrorDetails()?.code).toBe('RECURRENCE_DISABLED');
      expect(r.getErrorDetails()?.category).toBe('AUTHORIZATION');
    }

    // Missing trusted tenant context -> TRUSTED_CONTEXT_REQUIRED
    const missingTenant = await deps.skipHandler.executeTransactional(
      new SkipRecurrenceOccurrenceCommand({ seriesId: 's1', occurrenceIndex: 0 }),
    );
    expect(missingTenant.getErrorDetails()?.code).toBe('TRUSTED_CONTEXT_REQUIRED');
    expect(missingTenant.getErrorDetails()?.category).toBe('AUTHENTICATION');

    // NOOP UoW -> RECURRENCE_INFRASTRUCTURE_ERROR
    const noopSkip = new SkipRecurrenceOccurrenceHandler(
      deps.seriesRepo,
      deps.apptRepo,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const noopRes = await noopSkip.executeTransactional(
      new SkipRecurrenceOccurrenceCommand(
        { seriesId: 's1', occurrenceIndex: 0 },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(noopRes.getErrorDetails()?.code).toBe('RECURRENCE_INFRASTRUCTURE_ERROR');

    // Not found series & appointment
    const missingSeries = await deps.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand({ seriesId: 'missing-s' }, undefined, undefined, {
        tenantId,
      }),
    );
    expect(missingSeries.getErrorDetails()?.code).toBe('RECURRENCE_SERIES_NOT_FOUND');
    expect(missingSeries.getErrorDetails()?.category).toBe('NOT_FOUND');

    const missingAppt = await deps.editSingleHandler.executeTransactional(
      new EditSingleOccurrenceCommand({ appointmentId: 'missing-a' }, undefined, undefined, {
        tenantId,
      }),
    );
    expect(missingAppt.getErrorDetails()?.code).toBe('APPOINTMENT_NOT_FOUND');
    expect(missingAppt.getErrorDetails()?.category).toBe('NOT_FOUND');
  });

  it('propagates domain, idempotency, and nested Generate typed failures through Create and EditFuture', async () => {
    const deps = makeMockDeps();

    // Missing idempotency key -> IDEMPOTENCY_KEY_REQUIRED
    const missingKey = await deps.createHandler.executeTransactional(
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
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(missingKey.getErrorDetails()?.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(missingKey.getErrorDetails()?.category).toBe('VALIDATION');

    // Nested DuplicateOccurrenceException inside Generate propagates through Create with metadata
    (deps.apptRepo.save as jest.Mock).mockRejectedValueOnce(
      new DuplicateOccurrenceException('series-x', 0),
    );
    const dupRes = await deps.createHandler.executeTransactional(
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
          idempotencyKey: 'key-dup-1',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(dupRes.getErrorDetails()?.code).toBe('DUPLICATE_RECURRENCE_OCCURRENCE');
    expect(dupRes.getErrorDetails()?.category).toBe('CONFLICT');
    expect(dupRes.getErrorDetails()?.metadata).toEqual({
      seriesId: 'series-x',
      occurrenceIndex: 0,
    });

    // Idempotency domain exceptions preserve codes
    for (const [ex, expectedCode, expectedCat] of [
      [
        new IdempotencyKeyRequiredException(RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES),
        'IDEMPOTENCY_KEY_REQUIRED',
        'VALIDATION',
      ],
      [
        new IdempotencyKeyReuseException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'k',
        ),
        'IDEMPOTENCY_KEY_REUSE_CONFLICT',
        'CONFLICT',
      ],
      [
        new IdempotencyOperationInProgressException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'k',
        ),
        'IDEMPOTENCY_OPERATION_IN_PROGRESS',
        'CONFLICT',
      ],
      [
        new IdempotencyReconciliationRequiredException(
          RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          'k',
        ),
        'IDEMPOTENCY_RECONCILIATION_REQUIRED',
        'RECONCILIATION_REQUIRED',
      ],
      [
        new OccurrenceAlreadyModifiedException('s1', 2),
        'RECURRENCE_OCCURRENCE_ALREADY_MODIFIED',
        'CONFLICT',
      ],
      [
        new OptimisticLockException('RecurrenceSeries', 's1', 1),
        'OPTIMISTIC_LOCK_CONFLICT',
        'CONFLICT',
      ],
    ] as const) {
      const converted = toRecurrenceApplicationFailure(ex);
      expect(converted.getErrorDetails()?.code).toBe(expectedCode);
      expect(converted.getErrorDetails()?.category).toBe(expectedCat);
    }

    // EditFuture cutoff validation -> RECURRENCE_INVALID_INPUT
    const pattern = RecurrencePattern.create({
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: 3,
      localStartTime: { hour: 10, minute: 0 },
      durationMinutes: 60,
      timezone: 'UTC',
    });
    const series = RecurrenceSeries.reconstitute({
      id: RecurrenceSeriesId.create('s-ef-1'),
      tenantId,
      ownershipStatus: RecurrenceOwnershipStatus.VERIFIED,
      pattern,
      clientId: 'c1',
      therapistId: 't1',
      roomId: 'r1',
      serviceType: 'TREATMENT',
      exceptions: [],
      status: SeriesStatus.ACTIVE,
      version: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    deps.seriesMap.set('s-ef-1', series);

    const badCutoff = await deps.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: 's-ef-1',
          fromOccurrenceIndex: 99,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          idempotencyKey: 'k-cutoff',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(badCutoff.getErrorDetails()?.code).toBe('RECURRENCE_INVALID_INPUT');
    expect(badCutoff.getErrorDetails()?.category).toBe('VALIDATION');
  });

  it('classifies invalid AppointmentType, RecurrencePattern, and TimeRange VO inputs accurately without misclassifying unexpected errors', async () => {
    const deps = makeMockDeps();

    // 1. Invalid serviceType -> RECURRENCE_INVALID_INPUT (VALIDATION)
    const badServiceType = await deps.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'UNKNOWN_SERVICE',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-03T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          idempotencyKey: 'k-bad-svc',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(badServiceType.getErrorDetails()?.code).toBe('RECURRENCE_INVALID_INPUT');
    expect(badServiceType.getErrorDetails()?.category).toBe('VALIDATION');

    // 2. RecurrencePattern endDate <= startDate -> RECURRENCE_INVALID_INPUT (VALIDATION)
    const badEndDate = await deps.createHandler.executeTransactional(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-10T10:00:00.000Z'),
          endDate: new Date('2026-08-10T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
          idempotencyKey: 'k-bad-end',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(badEndDate.getErrorDetails()?.code).toBe('RECURRENCE_INVALID_INPUT');
    expect(badEndDate.getErrorDetails()?.category).toBe('VALIDATION');

    // 3. EditFuture invalid newServiceType -> RECURRENCE_INVALID_INPUT (VALIDATION)
    const pattern = RecurrencePattern.create({
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: new Date('2026-08-03T10:00:00.000Z'),
      maxOccurrences: 3,
      localStartTime: { hour: 10, minute: 0 },
      durationMinutes: 60,
      timezone: 'UTC',
    });
    deps.seriesMap.set(
      's-vo-1',
      RecurrenceSeries.reconstitute({
        id: RecurrenceSeriesId.create('s-vo-1'),
        tenantId,
        ownershipStatus: RecurrenceOwnershipStatus.VERIFIED,
        pattern,
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
        exceptions: [],
        status: SeriesStatus.ACTIVE,
        version: 1,
        createdAt: clock.now(),
        updatedAt: clock.now(),
      }),
    );

    const badEditFutureSvc = await deps.editFutureHandler.executeTransactional(
      new EditFutureOccurrencesCommand(
        {
          seriesId: 's-vo-1',
          fromOccurrenceIndex: 1,
          fromDate: new Date('2026-08-10T00:00:00.000Z'),
          newServiceType: 'INVALID_SERVICE',
          idempotencyKey: 'k-ef-bad-svc',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(badEditFutureSvc.getErrorDetails()?.code).toBe('RECURRENCE_INVALID_INPUT');
    expect(badEditFutureSvc.getErrorDetails()?.category).toBe('VALIDATION');

    // 4. TimeRange windowEnd <= windowStart -> INVALID_TIME_RANGE (UNPROCESSABLE)
    const badWindow = await deps.generateHandler.executeTransactional(
      new GenerateRecurringOccurrencesCommand(
        {
          seriesId: 's-vo-1',
          windowStart: new Date('2026-08-10T10:00:00.000Z'),
          windowEnd: new Date('2026-08-10T10:00:00.000Z'),
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(badWindow.getErrorDetails()?.code).toBe('INVALID_TIME_RANGE');
    expect(badWindow.getErrorDetails()?.category).toBe('UNPROCESSABLE');

    // 5. Unexpected untyped error from repository still maps to RECURRENCE_INFRASTRUCTURE_ERROR (500)
    (deps.seriesRepo.save as jest.Mock).mockRejectedValueOnce(new Error('DB connection lost'));
    const infraFail = await deps.createHandler.executeTransactional(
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
          idempotencyKey: 'k-infra-err',
        },
        undefined,
        undefined,
        { tenantId },
      ),
    );
    expect(infraFail.getErrorDetails()?.code).toBe('RECURRENCE_INFRASTRUCTURE_ERROR');
    expect(infraFail.getErrorDetails()?.category).toBe('INFRASTRUCTURE');
  });
});
