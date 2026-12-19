import {
  ApplicationResult,
  AppointmentDTO,
  AppointmentTypeEnum,
  FindAppointmentsByRangeHandler,
  GetAppointmentByIdHandler,
} from '@kinergy-platform/core';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
} from '../ports/scheduling-identity-lookup.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { SchedulingAppointmentDiscoveryService } from '../services/scheduling-appointment-discovery.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';

function makeContext(
  overrides: Partial<TrustedGraphExecutionContext> = {},
): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-rec-1',
    tenantId: 'tenant-1',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: [PERMISSIONS.APPOINTMENTS.READ],
    conversationId: 'conv-1',
    executionId: 'exec-1',
    ...overrides,
  };
}

function makeDto(overrides: Partial<AppointmentDTO> = {}): AppointmentDTO {
  return {
    id: 'appt-1',
    status: 'SCHEDULED',
    type: AppointmentTypeEnum.FOLLOW_UP,
    clientId: 'client-1',
    therapistId: 'therapist-1',
    roomId: 'room-1',
    startTime: '2026-12-20T14:00:00.000Z',
    endTime: '2026-12-20T15:00:00.000Z',
    durationMinutes: 60,
    cancellationReason: 'private-reason-should-not-leak',
    notes: [
      {
        id: 'note-1',
        authorId: 'staff-1',
        noteText: 'Confidential clinical note',
        createdAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    treatmentSessionId: 'ts-secret-1',
    treatmentSessionStatus: 'IN_PROGRESS',
    version: 2,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}

describe('SchedulingAppointmentDiscoveryService & FindAppointmentsToolHandler (AI-13.7.2)', () => {
  const fixedClock = {
    now: () => new Date('2026-12-18T12:00:00.000Z'),
    today: () => new Date('2026-12-18T00:00:00.000Z'),
    timezone: () => 'UTC',
  };

  function buildService(opts: {
    byId?: ApplicationResult<AppointmentDTO>;
    byRange?: ApplicationResult<AppointmentDTO[]>;
    authorizedClientIds?: string[];
  }) {
    const getByIdHandler = {
      execute: jest.fn().mockResolvedValue(opts.byId ?? ApplicationResult.fail('not found')),
    } as unknown as GetAppointmentByIdHandler;

    const findByRangeHandler = {
      execute: jest.fn().mockResolvedValue(opts.byRange ?? ApplicationResult.ok([])),
    } as unknown as FindAppointmentsByRangeHandler;

    const allowedClients = new Set(opts.authorizedClientIds ?? ['client-1', 'client-2']);
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(),
      getClientById: jest.fn().mockImplementation(async ({ clientId }) => {
        if (!allowedClients.has(clientId)) return null;
        return { id: clientId, fullName: `Cliente ${clientId}`, status: 'ACTIVE' };
      }),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(),
      getProfessionalById: jest.fn().mockImplementation(async ({ professionalId }) => ({
        id: professionalId,
        displayName: `Lic. ${professionalId}`,
        role: 'Therapist',
      })),
    };

    const service = new SchedulingAppointmentDiscoveryService(
      getByIdHandler,
      findByRangeHandler,
      clientLookup,
      professionalLookup,
      fixedClock,
    );

    return { service, getByIdHandler, findByRangeHandler, clientLookup };
  }

  it('returns UNIQUE_MATCH and strips notes, cancellationReason, and treatmentSessionId', async () => {
    const { service } = buildService({
      byRange: ApplicationResult.ok([makeDto()]),
    });

    const result = await service.discoverAppointments({
      query: { clientId: 'client-1' },
      trustedContext: makeContext(),
    });

    expect(result.outcome).toBe('UNIQUE_MATCH');
    expect(result.appointments).toHaveLength(1);
    const appt = result.appointments[0]!;
    expect(appt.appointmentId).toBe('appt-1');
    expect(appt.version).toBe(2);
    expect(appt.clientDisplayLabel).toBe('Cliente client-1');
    expect(appt.therapistDisplayLabel).toBe('Lic. therapist-1');
    expect((appt as unknown as Record<string, unknown>)['notes']).toBeUndefined();
    expect((appt as unknown as Record<string, unknown>)['cancellationReason']).toBeUndefined();
    expect((appt as unknown as Record<string, unknown>)['treatmentSessionId']).toBeUndefined();
  });

  it('returns MULTIPLE_MATCHES with candidateOptions and never auto-selects', async () => {
    const { service } = buildService({
      byRange: ApplicationResult.ok([
        makeDto({
          id: 'appt-1',
          startTime: '2026-12-20T14:00:00.000Z',
          endTime: '2026-12-20T15:00:00.000Z',
        }),
        makeDto({
          id: 'appt-2',
          startTime: '2026-12-21T16:00:00.000Z',
          endTime: '2026-12-21T17:00:00.000Z',
        }),
        makeDto({
          id: 'appt-3',
          startTime: '2026-12-22T18:00:00.000Z',
          endTime: '2026-12-22T19:00:00.000Z',
        }),
      ]),
    });

    const result = await service.discoverAppointments({
      query: { clientId: 'client-1', limit: 2, offset: 0 },
      trustedContext: makeContext({ roles: ['Trainer'] }),
    });

    expect(result.outcome).toBe('MULTIPLE_MATCHES');
    expect(result.totalMatched).toBe(3);
    expect(result.appointments).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.hasMore).toBe(true);
    expect(result.candidateOptions).toHaveLength(2);
    expect(result.candidateOptions![0]!.appointmentId).toBe('appt-1');
  });

  it('returns NO_MATCH when no modifiable appointments match', async () => {
    const { service } = buildService({
      byRange: ApplicationResult.ok([makeDto({ status: 'CANCELLED' })]),
    });

    const result = await service.discoverAppointments({
      query: { clientId: 'client-1' },
      trustedContext: makeContext(),
    });

    expect(result.outcome).toBe('NO_MATCH');
    expect(result.appointments).toHaveLength(0);
  });

  it('blocks cross-tenant / cross-facility appointmentId access', async () => {
    const { service } = buildService({
      byId: ApplicationResult.ok(makeDto({ id: 'appt-other-tenant', clientId: 'client-other' })),
      authorizedClientIds: ['client-1'],
    });

    const result = await service.discoverAppointments({
      query: { appointmentId: 'appt-other-tenant' },
      trustedContext: makeContext(),
    });

    expect(result.outcome).toBe('UNAUTHORIZED');
    expect(result.appointments).toHaveLength(0);
  });

  it('rejects Guest / unauthorized roles and rejects unrestricted or overly wide queries', async () => {
    const { service } = buildService({});

    const guestRes = await service.discoverAppointments({
      query: { clientId: 'client-1' },
      trustedContext: makeContext({ roles: ['Guest'], permissions: [] }),
    });
    expect(guestRes.outcome).toBe('UNAUTHORIZED');

    const emptyRes = await service.discoverAppointments({
      query: {},
      trustedContext: makeContext(),
    });
    expect(emptyRes.outcome).toBe('INVALID_QUERY');

    const wideRes = await service.discoverAppointments({
      query: {
        startDateIso: '2026-12-01T00:00:00.000Z',
        endDateIso: '2027-04-01T00:00:00.000Z',
      },
      trustedContext: makeContext(),
    });
    expect(wideRes.outcome).toBe('INVALID_QUERY');
  });

  it('executes safely through SchedulingToolBoundaryService and rejects forged tenantId', async () => {
    const { service } = buildService({
      byRange: ApplicationResult.ok([makeDto()]),
    });

    const boundary = new SchedulingToolBoundaryService(
      new TrustedExecutionContextService({} as never),
    );
    boundary.registerTool(new FindAppointmentsToolHandler(service));

    const okResult = await boundary.invoke({
      toolName: 'find_appointments',
      rawArguments: { clientId: 'client-1' },
      trustedContext: makeContext(),
    });
    expect(okResult.ok).toBe(true);

    const forgedResult = await boundary.invoke({
      toolName: 'find_appointments',
      rawArguments: { clientId: 'client-1', tenantId: 'other-tenant' },
      trustedContext: makeContext(),
    });
    expect(forgedResult.ok).toBe(false);
    if (!forgedResult.ok) {
      expect(forgedResult.errorCode).toBe('TOOL_INPUT_INVALID');
    }
  });
});
