import { GenerateRecurringOccurrencesHandler } from './generate-recurring-occurrences.handler';
import { GenerateRecurringOccurrencesCommand } from '../commands/generate-recurring-occurrences.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { TestClock } from '../../../domain/shared/clock';
import { NOOP_SCHEDULING_UNIT_OF_WORK } from '../../shared/scheduling-unit-of-work.port';

describe('GenerateRecurringOccurrencesHandler (Disabled Until Tenant Ownership)', () => {
  it('fails closed even when called internally with a valid tenant context', async () => {
    const findById = jest.fn();
    const saveAppt = jest.fn();
    const seriesRepo = {
      findById,
      findActiveByClientId: jest.fn(),
      save: jest.fn(),
    } as unknown as RecurrenceSeriesRepository;
    const apptRepo = {
      findById: jest.fn(),
      save: saveAppt,
    } as unknown as SeriesScopedAppointmentRepository;
    const conflictService = {
      detectConflicts: jest.fn(),
      evaluateConflicts: jest.fn(),
    } as unknown as ConflictDetectionService;

    const handler = new GenerateRecurringOccurrencesHandler(
      seriesRepo,
      apptRepo,
      conflictService,
      new TestClock(new Date('2026-08-01T08:00:00.000Z')),
      NOOP_SCHEDULING_UNIT_OF_WORK,
    );

    const result = await handler.execute(
      new GenerateRecurringOccurrencesCommand(
        { seriesId: 'series_1', horizonDays: 30 },
        undefined,
        undefined,
        { tenantId: 'tenant-1' },
      ),
    );

    expect(result.isSuccess).toBe(false);
    expect(result.getError()).toBe(
      'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.',
    );
    expect(findById).not.toHaveBeenCalled();
    expect(saveAppt).not.toHaveBeenCalled();
  });
});
