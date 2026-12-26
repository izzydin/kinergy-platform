import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import {
  ApplicationResult,
  CancelRecurrenceSeriesHandler,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesHandler,
  EditSingleOccurrenceHandler,
  RecurrenceFrequency,
  SkipRecurrenceOccurrenceHandler,
} from '@kinergy-platform/core';
import { GlobalSanitizationValidationPipe } from '../../common/pipes';
import { CorrelationContextMiddleware } from '../../platform/audit/correlation-context';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import {
  RECURRENCE_API_CONFIG,
  RecurringAppointmentsController,
} from '../controllers/recurring-appointments.controller';
import { SchedulingExceptionFilter } from '../filters/scheduling-exception.filter';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('PRO-05B.4.7.4.5 RecurringAppointments HTTP Correlation-ID Integration', () => {
  let app: INestApplication;
  let mockCreateHandler: jest.Mocked<CreateRecurrenceSeriesHandler>;
  let mockSkipHandler: jest.Mocked<SkipRecurrenceOccurrenceHandler>;
  let mockEditSingleHandler: jest.Mocked<EditSingleOccurrenceHandler>;
  let mockEditFutureHandler: jest.Mocked<EditFutureOccurrencesHandler>;
  let mockCancelHandler: jest.Mocked<CancelRecurrenceSeriesHandler>;
  let authState: {
    authenticated: boolean;
    authorized: boolean;
    user: AuthenticatedUserContext;
  };

  beforeAll(async () => {
    authState = {
      authenticated: true,
      authorized: true,
      user: new AuthenticatedUserContext({
        userId: 'actor-http-1',
        tenantId: 'tenant-http-1',
        roles: ['ADMIN'],
        permissions: ['appointments.create', 'appointments.update', 'appointments.delete'],
        status: 'ACTIVE',
        email: 'admin@kinergy.test',
      }),
    };

    mockCreateHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<CreateRecurrenceSeriesHandler>;
    mockSkipHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<SkipRecurrenceOccurrenceHandler>;
    mockEditSingleHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<EditSingleOccurrenceHandler>;
    mockEditFutureHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<EditFutureOccurrencesHandler>;
    mockCancelHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<CancelRecurrenceSeriesHandler>;

    const mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ reg: 'recurrence_command_idempotency' }]),
    } as unknown as PrismaService;

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [RecurringAppointmentsController],
      providers: [
        { provide: CreateRecurrenceSeriesHandler, useValue: mockCreateHandler },
        { provide: SkipRecurrenceOccurrenceHandler, useValue: mockSkipHandler },
        { provide: EditSingleOccurrenceHandler, useValue: mockEditSingleHandler },
        { provide: EditFutureOccurrencesHandler, useValue: mockEditFutureHandler },
        { provide: CancelRecurrenceSeriesHandler, useValue: mockCancelHandler },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RECURRENCE_API_CONFIG, useValue: { enabled: true } },
      ],
    })
      .overrideGuard(AuthenticationGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => { getRequest: () => { user?: AuthenticatedUserContext } };
        }) => {
          if (!authState.authenticated) {
            throw new UnauthorizedException('Authentication required');
          }
          context.switchToHttp().getRequest().user = authState.user;
          return true;
        },
      })
      .overrideGuard(AuthorizationGuard)
      .useValue({
        canActivate: () => {
          if (!authState.authorized) {
            throw new ForbiddenException('Insufficient permissions');
          }
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    const correlationMiddleware = new CorrelationContextMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) =>
      correlationMiddleware.use(req, res, next),
    );
    app.useGlobalPipes(new GlobalSanitizationValidationPipe());
    app.useGlobalFilters(new SchedulingExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    authState.authenticated = true;
    authState.authorized = true;
  });

  const validCreateBody = {
    clientId: 'client-1',
    therapistId: 'therapist-1',
    roomId: 'room-1',
    serviceType: 'TREATMENT',
    frequency: RecurrenceFrequency.WEEKLY,
    startDate: '2026-09-01T09:00:00.000Z',
    localStartTime: { hour: 9, minute: 0 },
    durationMinutes: 60,
  };

  it('normalizes and propagates a valid external x-correlation-id header to the command and response header', async () => {
    mockCreateHandler.executeTransactional.mockResolvedValue(
      ApplicationResult.ok({
        series: { id: 'series-1', exceptions: [] },
        initialGeneration: {
          seriesId: 'series-1',
          generatedCount: 2,
          conflictCount: 0,
          conflictingOccurrences: [],
        },
      } as never),
    );

    const response = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments')
      .set('x-correlation-id', '  corr-ext_01.trace:99  ')
      .set('idempotency-key', 'idem-http-1')
      .send(validCreateBody)
      .expect(201);

    expect(response.headers['x-correlation-id']).toBe('corr-ext_01.trace:99');
    expect(mockCreateHandler.executeTransactional).toHaveBeenCalledTimes(1);
    const cmd = mockCreateHandler.executeTransactional.mock.calls[0]?.[0];
    expect(cmd?.trustedContext).toEqual({
      tenantId: 'tenant-http-1',
      actorId: 'actor-http-1',
      correlationId: 'corr-ext_01.trace:99',
    });
  });

  it('generates a UUID via CorrelationContextMiddleware when x-correlation-id is absent and propagates it to the command', async () => {
    mockSkipHandler.executeTransactional.mockResolvedValue(
      ApplicationResult.ok({
        seriesId: 'series-1',
        occurrenceIndex: 1,
        date: '2026-09-08T09:00:00.000Z',
        isNewlySkipped: true,
      }),
    );

    const response = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments/series-1/skip')
      .send({ occurrenceIndex: 1 })
      .expect(200);

    const responseCorrelationId = response.headers['x-correlation-id'];
    expect(typeof responseCorrelationId).toBe('string');
    expect(responseCorrelationId).toMatch(UUID_V4_REGEX);

    expect(mockSkipHandler.executeTransactional).toHaveBeenCalledTimes(1);
    const cmd = mockSkipHandler.executeTransactional.mock.calls[0]?.[0];
    expect(cmd?.trustedContext?.correlationId).toBe(responseCorrelationId);
  });

  it('replaces a malformed x-correlation-id header with a generated UUID and propagates the UUID to the command', async () => {
    mockCancelHandler.executeTransactional.mockResolvedValue(
      ApplicationResult.ok({
        seriesId: 'series-1',
        reason: 'Series ended',
        cancelledAppointmentsCount: 3,
        preservedCompletedCount: 1,
      }),
    );

    const response = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments/series-1/cancel')
      .set('x-correlation-id', 'invalid correlation id with spaces!')
      .send({ reason: 'Series ended' })
      .expect(200);

    const responseCorrelationId = response.headers['x-correlation-id'];
    expect(typeof responseCorrelationId).toBe('string');
    expect(responseCorrelationId).toMatch(UUID_V4_REGEX);
    expect(responseCorrelationId).not.toContain('invalid');

    expect(mockCancelHandler.executeTransactional).toHaveBeenCalledTimes(1);
    const cmd = mockCancelHandler.executeTransactional.mock.calls[0]?.[0];
    expect(cmd?.trustedContext?.correlationId).toBe(responseCorrelationId);
  });

  it('rejects body correlationId via validation pipe and ignores query correlationId in favor of trusted middleware context', async () => {
    mockCreateHandler.executeTransactional.mockResolvedValue(
      ApplicationResult.ok({
        series: { id: 'series-2', exceptions: [] },
        initialGeneration: {
          seriesId: 'series-2',
          generatedCount: 1,
          conflictCount: 0,
          conflictingOccurrences: [],
        },
      } as never),
    );

    await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments')
      .set('x-correlation-id', 'trusted-corr-1')
      .set('idempotency-key', 'idem-http-2')
      .send({ ...validCreateBody, correlationId: 'spoofed-body-corr' })
      .expect(400);

    expect(mockCreateHandler.executeTransactional).not.toHaveBeenCalled();

    const querySpoofRes = await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments?correlationId=spoofed-query-corr')
      .set('x-correlation-id', 'trusted-corr-2')
      .set('idempotency-key', 'idem-http-3')
      .send(validCreateBody)
      .expect(201);

    expect(querySpoofRes.headers['x-correlation-id']).toBe('trusted-corr-2');
    expect(mockCreateHandler.executeTransactional).toHaveBeenCalledTimes(1);
    const cmd = mockCreateHandler.executeTransactional.mock.calls[0]?.[0];
    expect(cmd?.trustedContext?.correlationId).toBe('trusted-corr-2');
  });

  it('enforces authentication and authorization guards before reaching the controller or handler', async () => {
    authState.authenticated = false;
    await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments')
      .set('x-correlation-id', 'corr-unauth')
      .set('idempotency-key', 'idem-unauth')
      .send(validCreateBody)
      .expect(401);
    expect(mockCreateHandler.executeTransactional).not.toHaveBeenCalled();

    authState.authenticated = true;
    authState.authorized = false;
    await request(app.getHttpServer())
      .post('/api/v1/scheduling/recurring-appointments')
      .set('x-correlation-id', 'corr-unauthz')
      .set('idempotency-key', 'idem-unauthz')
      .send(validCreateBody)
      .expect(403);
    expect(mockCreateHandler.executeTransactional).not.toHaveBeenCalled();
  });
});
