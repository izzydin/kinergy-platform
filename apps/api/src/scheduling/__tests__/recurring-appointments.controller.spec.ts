import { ForbiddenException } from '@nestjs/common';
import { RecurringAppointmentsController } from '../controllers/recurring-appointments.controller';
import {
  CreateRecurrenceSeriesHandler,
  SkipRecurrenceOccurrenceHandler,
  EditSingleOccurrenceHandler,
  EditFutureOccurrencesHandler,
  CancelRecurrenceSeriesHandler,
  RecurrenceFrequency,
} from '@kinergy-platform/core';

describe('RecurringAppointmentsController Unit & Flow Tests', () => {
  let controller: RecurringAppointmentsController;
  let mockCreateHandler: jest.Mocked<CreateRecurrenceSeriesHandler>;
  let mockSkipHandler: jest.Mocked<SkipRecurrenceOccurrenceHandler>;
  let mockEditSingleHandler: jest.Mocked<EditSingleOccurrenceHandler>;
  let mockEditFutureHandler: jest.Mocked<EditFutureOccurrencesHandler>;
  let mockCancelHandler: jest.Mocked<CancelRecurrenceSeriesHandler>;

  beforeEach(() => {
    mockCreateHandler = {
      execute: jest.fn(),
    } as unknown as jest.Mocked<CreateRecurrenceSeriesHandler>;

    mockSkipHandler = {
      execute: jest.fn(),
    } as unknown as jest.Mocked<SkipRecurrenceOccurrenceHandler>;

    mockEditSingleHandler = {
      execute: jest.fn(),
    } as unknown as jest.Mocked<EditSingleOccurrenceHandler>;

    mockEditFutureHandler = {
      execute: jest.fn(),
    } as unknown as jest.Mocked<EditFutureOccurrencesHandler>;

    mockCancelHandler = {
      execute: jest.fn(),
    } as unknown as jest.Mocked<CancelRecurrenceSeriesHandler>;

    controller = new RecurringAppointmentsController(
      mockCreateHandler,
      mockSkipHandler,
      mockEditSingleHandler,
      mockEditFutureHandler,
      mockCancelHandler,
    );
  });

  it('fails closed with ForbiddenException on createSeries until RecurrenceSeries has tenant ownership', async () => {
    await expect(
      controller.createSeries({
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: '2026-08-01T10:00:00.000Z',
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockCreateHandler.execute).not.toHaveBeenCalled();
  });

  it('fails closed with ForbiddenException on skipOccurrence until RecurrenceSeries has tenant ownership', async () => {
    await expect(
      controller.skipOccurrence('series_1', { occurrenceIndex: 2, reason: 'Vacation' }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockSkipHandler.execute).not.toHaveBeenCalled();
  });

  it('fails closed with ForbiddenException on editSingleOccurrence until RecurrenceSeries has tenant ownership', async () => {
    await expect(
      controller.editSingleOccurrence('appt_999', {
        newStartTime: '2026-08-08T15:00:00.000Z',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockEditSingleHandler.execute).not.toHaveBeenCalled();
  });

  it('fails closed with ForbiddenException on editFutureOccurrences until RecurrenceSeries has tenant ownership', async () => {
    await expect(
      controller.editFutureOccurrences('series_1', {
        fromOccurrenceIndex: 0,
        fromDate: '2026-09-01T00:00:00.000Z',
        newLocalStartTime: { hour: 14, minute: 0 },
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockEditFutureHandler.execute).not.toHaveBeenCalled();
  });

  it('fails closed with ForbiddenException on cancelSeries until RecurrenceSeries has tenant ownership', async () => {
    await expect(
      controller.cancelSeries('series_1', { reason: 'Client requested stop' }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockCancelHandler.execute).not.toHaveBeenCalled();
  });
});
