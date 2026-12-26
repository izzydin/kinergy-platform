import { CreateRecurrenceSeriesHandler } from './create-recurrence-series.handler';
import { GenerateRecurringOccurrencesHandler } from './generate-recurring-occurrences.handler';
import { CreateRecurrenceSeriesCommand } from '../commands/create-recurrence-series.command';
import { RecurrenceFrequency } from '../../../domain/recurrence/value-objects/recurrence-frequency.enum';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { TestClock } from '../../../domain/shared/clock';
import { NOOP_SCHEDULING_UNIT_OF_WORK } from '../../shared/scheduling-unit-of-work.port';
import { RecurrenceIdempotencyPort } from '../../shared/recurrence-idempotency.port';

describe('CreateRecurrenceSeriesHandler (Disabled Until Tenant Ownership)', () => {
  it('fails closed and does not persist a RecurrenceSeries', async () => {
    const saveSeries = jest.fn();
    const seriesRepo = {
      findById: jest.fn(),
      findActiveByClientId: jest.fn(),
      save: saveSeries,
    } as unknown as RecurrenceSeriesRepository;

    const apptRepo = {
      findById: jest.fn(),
      save: jest.fn(),
    } as unknown as SeriesScopedAppointmentRepository;

    const conflictService = {
      detectConflicts: jest.fn().mockResolvedValue([]),
      evaluateConflicts: jest.fn().mockResolvedValue({ hasConflicts: false, conflicts: [] }),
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

    const result = await createHandler.execute(
      new CreateRecurrenceSeriesCommand(
        {
          clientId: 'client_100',
          therapistId: 'therapist_200',
          roomId: 'room_300',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: new Date('2026-08-01T10:00:00.000Z'),
          localStartTime: { hour: 10, minute: 0 },
          durationMinutes: 60,
        },
        undefined,
        undefined,
        { tenantId: 'tenant-1' },
      ),
    );

    expect(result.isSuccess).toBe(false);
    expect(result.getError()).toBe(
      'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.',
    );
    expect(saveSeries).not.toHaveBeenCalled();
  });
});
