import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { RecurringAppointmentsController } from '../controllers/recurring-appointments.controller';
import {
  CreateRecurrenceSeriesHandler,
  SkipRecurrenceOccurrenceHandler,
  EditSingleOccurrenceHandler,
  EditFutureOccurrencesHandler,
  CancelRecurrenceSeriesHandler,
  RecurrenceFrequency,
} from '@kinergy-platform/core';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { GlobalSanitizationValidationPipe } from '../../common/pipes';
import { SchedulingExceptionFilter } from '../filters/scheduling-exception.filter';

describe('RecurringAppointments API Integration Tests (HTTP Flow)', () => {
  let app: INestApplication;
  let mockCreateHandler: jest.Mocked<CreateRecurrenceSeriesHandler>;
  let mockSkipHandler: jest.Mocked<SkipRecurrenceOccurrenceHandler>;
  let mockEditSingleHandler: jest.Mocked<EditSingleOccurrenceHandler>;
  let mockEditFutureHandler: jest.Mocked<EditFutureOccurrencesHandler>;
  let mockCancelHandler: jest.Mocked<CancelRecurrenceSeriesHandler>;

  beforeAll(async () => {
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

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [RecurringAppointmentsController],
      providers: [
        { provide: CreateRecurrenceSeriesHandler, useValue: mockCreateHandler },
        { provide: SkipRecurrenceOccurrenceHandler, useValue: mockSkipHandler },
        { provide: EditSingleOccurrenceHandler, useValue: mockEditSingleHandler },
        { provide: EditFutureOccurrencesHandler, useValue: mockEditFutureHandler },
        { provide: CancelRecurrenceSeriesHandler, useValue: mockCancelHandler },
      ],
    })
      .overrideGuard(AuthenticationGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AuthorizationGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new GlobalSanitizationValidationPipe());
    app.useGlobalFilters(new SchedulingExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('POST /api/v1/scheduling/recurring-appointments fails closed with 403 Forbidden', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments')
      .send({
        clientId: 'client_100',
        therapistId: 'therapist_200',
        roomId: 'room_300',
        serviceType: 'TREATMENT',
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: '2026-08-01T10:00:00.000Z',
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
      });

    expect(res.status).toBe(403);
    expect(mockCreateHandler.execute).not.toHaveBeenCalled();
  });

  it('POST /api/v1/scheduling/recurring-appointments/:seriesId/skip fails closed with 403 Forbidden', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments/series_1/skip')
      .send({ occurrenceIndex: 1, reason: 'Holiday' });

    expect(res.status).toBe(403);
    expect(mockSkipHandler.execute).not.toHaveBeenCalled();
  });

  it('PATCH /api/v1/scheduling/recurring-appointments/occurrences/:appointmentId fails closed with 403 Forbidden', async () => {
    const res = await request(app.getHttpServer())
      .patch('/api/v1/scheduling/recurring-appointments/occurrences/appt_1')
      .send({ newStartTime: '2026-08-08T15:00:00.000Z' });

    expect(res.status).toBe(403);
    expect(mockEditSingleHandler.execute).not.toHaveBeenCalled();
  });

  it('POST /api/v1/scheduling/recurring-appointments/:seriesId/edit-future fails closed with 403 Forbidden', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments/series_1/edit-future')
      .send({ fromOccurrenceIndex: 0, fromDate: '2026-09-01T00:00:00.000Z' });

    expect(res.status).toBe(403);
    expect(mockEditFutureHandler.execute).not.toHaveBeenCalled();
  });

  it('POST /api/v1/scheduling/recurring-appointments/:seriesId/cancel fails closed with 403 Forbidden', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments/series_1/cancel')
      .send({ reason: 'Stopped' });

    expect(res.status).toBe(403);
    expect(mockCancelHandler.execute).not.toHaveBeenCalled();
  });
});
