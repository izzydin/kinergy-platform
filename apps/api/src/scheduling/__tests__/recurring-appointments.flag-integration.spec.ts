import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import {
  ApplicationResult,
  CancelRecurrenceSeriesHandler,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesHandler,
  EditSingleOccurrenceHandler,
  RecurrenceFrequency,
  SkipRecurrenceOccurrenceHandler,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { RecurringAppointmentsController } from '../controllers/recurring-appointments.controller';

describe('PRO-05B.4.7.4.2 RecurringAppointmentsController Flag, Context & Migration Guard', () => {
  function createMocks(options?: {
    enabled?: boolean;
    schemaReady?: boolean;
    omitPrisma?: boolean;
  }) {
    const createHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<CreateRecurrenceSeriesHandler>;
    const skipHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<SkipRecurrenceOccurrenceHandler>;
    const editSingleHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<EditSingleOccurrenceHandler>;
    const editFutureHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<EditFutureOccurrencesHandler>;
    const cancelHandler = {
      execute: jest.fn(),
      executeTransactional: jest.fn(),
    } as unknown as jest.Mocked<CancelRecurrenceSeriesHandler>;

    const prisma = options?.omitPrisma
      ? undefined
      : ({
          $queryRaw: jest.fn(async () => [
            { reg: options?.schemaReady ? 'recurrence_command_idempotency' : null },
          ]),
        } as unknown as PrismaService);

    const controller = new RecurringAppointmentsController(
      createHandler,
      skipHandler,
      editSingleHandler,
      editFutureHandler,
      cancelHandler,
      options?.enabled === undefined ? undefined : { enabled: options.enabled },
      prisma,
    );

    return {
      controller,
      createHandler,
      skipHandler,
      editSingleHandler,
      editFutureHandler,
      cancelHandler,
      prisma,
    };
  }

  const makeReq = (tenantId?: string | null, userId?: string | null): Request =>
    ({
      user:
        tenantId === undefined && userId === undefined
          ? undefined
          : new AuthenticatedUserContext({
              userId: userId ?? '',
              email: 'staff@kinergy.com',
              status: 'ACTIVE',
              roles: ['THERAPIST'],
              permissions: ['appointments.create', 'appointments.update', 'appointments.delete'],
              tenantId: tenantId ?? null,
            }),
    }) as unknown as Request;

  it('defaults to disabled when RECURRENCE_API_CONFIG is unset or false, never calling transactional handlers', async () => {
    for (const flagState of [undefined, false]) {
      const m = createMocks({ enabled: flagState, schemaReady: true });
      const req = makeReq('tenant-1', 'actor-1');

      await expect(
        m.controller.createSeries(
          {
            clientId: 'c1',
            therapistId: 't1',
            roomId: 'r1',
            serviceType: 'TREATMENT',
            frequency: RecurrenceFrequency.WEEKLY,
            startDate: '2026-09-01T09:00:00.000Z',
            localStartTime: { hour: 9, minute: 0 },
            durationMinutes: 60,
          },
          'idem-1',
          req,
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(m.controller.skipOccurrence('s1', { occurrenceIndex: 0 }, req)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(m.controller.editSingleOccurrence('a1', {}, req)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        m.controller.editFutureOccurrences(
          's1',
          { fromOccurrenceIndex: 0, fromDate: '2026-09-01T00:00:00.000Z' },
          'idem-2',
          req,
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(m.controller.cancelSeries('s1', { reason: 'Stop' }, req)).rejects.toThrow(
        ForbiddenException,
      );

      expect(m.createHandler.executeTransactional).not.toHaveBeenCalled();
      expect(m.skipHandler.executeTransactional).not.toHaveBeenCalled();
      expect(m.editSingleHandler.executeTransactional).not.toHaveBeenCalled();
      expect(m.editFutureHandler.executeTransactional).not.toHaveBeenCalled();
      expect(m.cancelHandler.executeTransactional).not.toHaveBeenCalled();
    }
  });

  it('rejects missing or blank tenant/actor context with 401 and never falls back to system actor', async () => {
    const m = createMocks({ enabled: true, schemaReady: true });
    for (const badReq of [
      makeReq(undefined, undefined),
      makeReq('', 'actor-1'),
      makeReq('   ', 'actor-1'),
      makeReq('tenant-1', ''),
      makeReq('tenant-1', '   '),
    ]) {
      await expect(
        m.controller.skipOccurrence('s1', { occurrenceIndex: 0 }, badReq),
      ).rejects.toThrow(UnauthorizedException);
    }
    expect(m.skipHandler.executeTransactional).not.toHaveBeenCalled();
  });

  it('fails closed with 503 ServiceUnavailableException when 20261224000003 migration schema is missing', async () => {
    const req = makeReq('tenant-1', 'actor-1');
    for (const m of [
      createMocks({ enabled: true, schemaReady: false }),
      createMocks({ enabled: true, omitPrisma: true }),
    ]) {
      await expect(
        m.controller.createSeries(
          {
            clientId: 'c1',
            therapistId: 't1',
            roomId: 'r1',
            serviceType: 'TREATMENT',
            frequency: RecurrenceFrequency.WEEKLY,
            startDate: '2026-09-01T09:00:00.000Z',
            localStartTime: { hour: 9, minute: 0 },
            durationMinutes: 60,
          },
          'idem-1',
          req,
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      await expect(
        m.controller.editFutureOccurrences(
          's1',
          { fromOccurrenceIndex: 0, fromDate: '2026-09-01T00:00:00.000Z' },
          'idem-2',
          req,
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(m.createHandler.executeTransactional).not.toHaveBeenCalled();
      expect(m.editFutureHandler.executeTransactional).not.toHaveBeenCalled();
    }
  });

  it('wires all five public operations to executeTransactional with trusted context, correlationId, Idempotency-Key, and typed HTTP error mapping', async () => {
    const m = createMocks({ enabled: true, schemaReady: true });
    const req = makeReq('tenant-auth-1', 'actor-auth-1');

    m.createHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({
        series: { id: 's-1', exceptions: [] },
        initialGeneration: {
          seriesId: 's-1',
          generatedCount: 1,
          conflictCount: 0,
          conflictingOccurrences: [],
        },
      } as never),
    );
    m.skipHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({
        seriesId: 's-1',
        occurrenceIndex: 1,
        date: '2026-09-08T09:00:00.000Z',
        isNewlySkipped: true,
      }),
    );
    m.editSingleHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({ id: 'a-1', isDetachedFromSeries: true } as never),
    );
    m.editFutureHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({
        oldSeriesId: 's-1',
        newSeriesId: 's-2',
        cutoffDate: '2026-09-08T00:00:00.000Z',
        cancelledAppointmentsCount: 1,
        newSeriesGeneratedCount: 2,
        newSeriesConflictCount: 1,
        newSeriesConflictingOccurrences: [
          {
            occurrenceIndex: 2,
            timeRange: {
              start: '2026-09-22T09:00:00.000Z',
              end: '2026-09-22T10:00:00.000Z',
            },
            conflicts: [
              {
                conflictType: 'ROOM',
                message: 'Requested room is unavailable for the selected time range.',
              },
            ],
          },
        ],
      }),
    );
    m.cancelHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({
        seriesId: 's-1',
        reason: 'Done',
        cancelledAppointmentsCount: 2,
        preservedCompletedCount: 3,
      }),
    );

    let editFutureResp!: Awaited<ReturnType<typeof m.controller.editFutureOccurrences>>;
    let cancelResp!: Awaited<ReturnType<typeof m.controller.cancelSeries>>;

    await CorrelationContext.run(
      {
        correlationId: 'corr-flag-777',
        requestId: 'req-777',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await m.controller.createSeries(
          {
            clientId: 'c1',
            therapistId: 't1',
            roomId: 'r1',
            serviceType: 'TREATMENT',
            frequency: RecurrenceFrequency.WEEKLY,
            startDate: '2026-09-01T09:00:00.000Z',
            localStartTime: { hour: 9, minute: 0 },
            durationMinutes: 60,
          },
          'hdr-create-777',
          req,
        );
        await m.controller.skipOccurrence('s-1', { occurrenceIndex: 1 }, req);
        await m.controller.editSingleOccurrence('a-1', { notes: 'Detached' }, req);
        editFutureResp = await m.controller.editFutureOccurrences(
          's-1',
          { fromOccurrenceIndex: 1, fromDate: '2026-09-08T00:00:00.000Z' },
          'hdr-ef-777',
          req,
        );
        cancelResp = await m.controller.cancelSeries('s-1', { reason: 'Done' }, req);
      },
    );

    expect(editFutureResp.newSeriesGeneration.conflictCount).toBe(1);
    expect(editFutureResp.newSeriesGeneration.conflictingOccurrences).toEqual([
      {
        occurrenceIndex: 2,
        startTime: '2026-09-22T09:00:00.000Z',
        endTime: '2026-09-22T10:00:00.000Z',
        conflictType: 'ROOM',
        conflictingEntityId: '',
        reason: 'Requested room is unavailable for the selected time range.',
      },
    ]);
    expect(cancelResp.cancelledFutureAppointmentsCount).toBe(2);
    expect(cancelResp.preservedCompletedCount).toBe(3);

    // When preservedCompletedCount is omitted (e.g. cancelFutureMaterialized = false), controller does not fabricate 0
    m.cancelHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.ok({
        seriesId: 's-1',
        reason: 'Done',
        cancelledAppointmentsCount: 0,
      }),
    );
    const cancelNoMatResp = await m.controller.cancelSeries(
      's-1',
      { reason: 'Done', cancelFutureMaterialized: false },
      req,
    );
    expect(cancelNoMatResp.preservedCompletedCount).toBeUndefined();

    const expectedCtx = {
      tenantId: 'tenant-auth-1',
      actorId: 'actor-auth-1',
      correlationId: 'corr-flag-777',
    };
    expect(m.createHandler.executeTransactional.mock.calls[0]?.[0].trustedContext).toEqual(
      expectedCtx,
    );
    expect(m.createHandler.executeTransactional.mock.calls[0]?.[0].input.idempotencyKey).toBe(
      'hdr-create-777',
    );
    expect(m.skipHandler.executeTransactional.mock.calls[0]?.[0].trustedContext).toEqual(
      expectedCtx,
    );
    expect(m.editSingleHandler.executeTransactional.mock.calls[0]?.[0].trustedContext).toEqual(
      expectedCtx,
    );
    expect(m.editFutureHandler.executeTransactional.mock.calls[0]?.[0].trustedContext).toEqual(
      expectedCtx,
    );
    expect(m.editFutureHandler.executeTransactional.mock.calls[0]?.[0].input.idempotencyKey).toBe(
      'hdr-ef-777',
    );
    expect(m.cancelHandler.executeTransactional.mock.calls[0]?.[0].trustedContext).toEqual(
      expectedCtx,
    );

    // Typed error mapping and invalid header rejection
    m.skipHandler.executeTransactional.mockResolvedValueOnce(
      ApplicationResult.fail('Already modified', {
        code: 'RECURRENCE_OCCURRENCE_ALREADY_MODIFIED',
        message: 'Already modified',
        category: 'CONFLICT',
      }),
    );
    await expect(m.controller.skipOccurrence('s-1', { occurrenceIndex: 1 }, req)).rejects.toThrow(
      ConflictException,
    );

    await expect(
      m.controller.createSeries(
        {
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
          frequency: RecurrenceFrequency.WEEKLY,
          startDate: '2026-09-01T09:00:00.000Z',
          localStartTime: { hour: 9, minute: 0 },
          durationMinutes: 60,
        },
        undefined,
        req,
      ),
    ).rejects.toThrow(BadRequestException);

    // Confirm Generate route does not exist on controller
    expect(
      (RecurringAppointmentsController.prototype as unknown as Record<string, unknown>)
        .generateOccurrences,
    ).toBeUndefined();
  });

  it('omits whitespace-only and malformed correlationIds from CorrelationContext.run without generating a fallback', async () => {
    const { controller, createHandler } = createMocks({ enabled: true, schemaReady: true });
    createHandler.executeTransactional.mockResolvedValue(
      ApplicationResult.ok({
        series: { id: 's1', exceptions: [] },
        initialGeneration: {
          seriesId: 's1',
          generatedCount: 1,
          conflictCount: 0,
          conflictingOccurrences: [],
        },
      } as never),
    );
    const req = makeReq('tenant-1', 'actor-1');

    const body = {
      clientId: 'c1',
      therapistId: 't1',
      roomId: 'r1',
      serviceType: 'TREATMENT',
      frequency: RecurrenceFrequency.WEEKLY,
      startDate: '2026-09-01T09:00:00.000Z',
      localStartTime: { hour: 9, minute: 0 },
      durationMinutes: 60,
    };

    await CorrelationContext.run(
      {
        correlationId: '   \t\n  ',
        requestId: 'req-ws',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await controller.createSeries(body, 'idem-ws', req);
      },
    );
    const wsCmd = createHandler.executeTransactional.mock.calls[0]?.[0];
    expect(wsCmd?.trustedContext?.correlationId).toBeUndefined();
    expect('correlationId' in (wsCmd?.trustedContext ?? {})).toBe(false);

    await CorrelationContext.run(
      {
        correlationId: 'invalid correlation id!@#',
        requestId: 'req-malformed',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await controller.createSeries(body, 'idem-malformed', req);
      },
    );
    const malformedCmd = createHandler.executeTransactional.mock.calls[1]?.[0];
    expect(malformedCmd?.trustedContext?.correlationId).toBeUndefined();
    expect('correlationId' in (malformedCmd?.trustedContext ?? {})).toBe(false);

    await CorrelationContext.run(
      {
        correlationId: '  corr-valid.01:abc  ',
        requestId: 'req-valid',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      async () => {
        await controller.createSeries(body, 'idem-valid', req);
      },
    );
    const validCmd = createHandler.executeTransactional.mock.calls[2]?.[0];
    expect(validCmd?.trustedContext?.correlationId).toBe('corr-valid.01:abc');
  });
});
