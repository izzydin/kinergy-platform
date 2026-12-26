import { CreateRecurrenceSeriesHandler } from './handlers/create-recurrence-series.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';
import { CreateRecurrenceSeriesCommand } from './commands/create-recurrence-series.command';
import { GenerateRecurringOccurrencesCommand } from './commands/generate-recurring-occurrences.command';
import { RecurrenceFrequency } from '../../domain/recurrence/value-objects/recurrence-frequency.enum';
import { RecurrenceSeriesRepository } from '../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../domain/repositories/appointment.repository';
import { ConflictDetectionService } from '../../domain/services/conflict-detection.service';
import { TestClock } from '../../domain/shared/clock';
import { NOOP_SCHEDULING_UNIT_OF_WORK } from '../shared/scheduling-unit-of-work.port';
import { RecurrenceIdempotencyPort } from '../shared/recurrence-idempotency.port';

describe('Recurrence Pipeline QA Integration (Disabled Until Tenant Ownership)', () => {
  it('blocks both series creation and background occurrence generation without touching repositories', async () => {
    const seriesRepo = {
      findById: jest.fn(),
      findActiveByClientId: jest.fn(),
      save: jest.fn(),
    } as unknown as RecurrenceSeriesRepository;
    const apptRepo = {
      findById: jest.fn(),
      save: jest.fn(),
    } as unknown as SeriesScopedAppointmentRepository;
    const conflictService = {
      detectConflicts: jest.fn(),
      evaluateConflicts: jest.fn(),
    } as unknown as ConflictDetectionService;

    const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));
    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const createHandler = new CreateRecurrenceSeriesHandler(
      seriesRepo,
      genHandler,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
      {
        findByScope: jest.fn(),
        createInProgress: jest.fn(),
        retryFromFailed: jest.fn(),
        markCompleted: jest.fn(),
      } as unknown as RecurrenceIdempotencyPort,
    );

    const createRes = await createHandler.execute(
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
        },
        undefined,
        undefined,
        { tenantId: 'tenant-1' },
      ),
    );

    const genRes = await genHandler.execute(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: 'series_existing', horizonDays: 60 },
        undefined,
        undefined,
        { tenantId: 'tenant-1' },
      ),
    );

    expect(createRes.isSuccess).toBe(false);
    expect(genRes.isSuccess).toBe(false);
    expect(createRes.getError()).toContain('temporarily disabled');
    expect(genRes.getError()).toContain('temporarily disabled');
  });
});
