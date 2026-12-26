import { SkipRecurrenceOccurrenceHandler } from './handlers/skip-recurrence-occurrence.handler';
import { EditSingleOccurrenceHandler } from './handlers/edit-single-occurrence.handler';
import { EditFutureOccurrencesHandler } from './handlers/edit-future-occurrences.handler';
import { CancelRecurrenceSeriesHandler } from './handlers/cancel-recurrence-series.handler';
import { GenerateRecurringOccurrencesHandler } from './handlers/generate-recurring-occurrences.handler';
import { SkipRecurrenceOccurrenceCommand } from './commands/skip-recurrence-occurrence.command';
import { EditSingleOccurrenceCommand } from './commands/edit-single-occurrence.command';
import { EditFutureOccurrencesCommand } from './commands/edit-future-occurrences.command';
import { CancelRecurrenceSeriesCommand } from './commands/cancel-recurrence-series.command';
import { RecurrenceSeriesRepository } from '../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../domain/repositories/appointment.repository';
import { ConflictDetectionService } from '../../domain/services/conflict-detection.service';
import { TestClock } from '../../domain/shared/clock';
import { NOOP_SCHEDULING_UNIT_OF_WORK } from '../shared/scheduling-unit-of-work.port';
import { RecurrenceIdempotencyPort } from '../shared/recurrence-idempotency.port';

describe('Recurring Appointment Exception Handlers (Disabled Until Tenant Ownership)', () => {
  const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));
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

  const expectedError =
    'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

  it('fails closed on SkipRecurrenceOccurrenceHandler', async () => {
    const handler = new SkipRecurrenceOccurrenceHandler(
      seriesRepo,
      apptRepo,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const res = await handler.execute(
      new SkipRecurrenceOccurrenceCommand({ seriesId: 'series_1', occurrenceIndex: 0 }),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toBe(expectedError);
  });

  it('fails closed on EditSingleOccurrenceHandler', async () => {
    const handler = new EditSingleOccurrenceHandler(
      apptRepo,
      seriesRepo,
      conflictService,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const res = await handler.execute(
      new EditSingleOccurrenceCommand({
        appointmentId: 'appt_1',
        startTime: new Date('2026-08-08T10:00:00.000Z'),
      }),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toBe(expectedError);
  });

  it('fails closed on EditFutureOccurrencesHandler', async () => {
    const genHandler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const handler = new EditFutureOccurrencesHandler(
      seriesRepo,
      apptRepo,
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
    const res = await handler.execute(
      new EditFutureOccurrencesCommand({
        seriesId: 'series_1',
        fromOccurrenceIndex: 1,
        fromDate: new Date('2026-09-01T00:00:00.000Z'),
      }),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toBe(expectedError);
  });

  it('fails closed on CancelRecurrenceSeriesHandler', async () => {
    const handler = new CancelRecurrenceSeriesHandler(
      seriesRepo,
      apptRepo,
      clock,
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );
    const res = await handler.execute(
      new CancelRecurrenceSeriesCommand({ seriesId: 'series_1', reason: 'Stopped' }),
    );
    expect(res.isSuccess).toBe(false);
    expect(res.getError()).toBe(expectedError);
  });
});
