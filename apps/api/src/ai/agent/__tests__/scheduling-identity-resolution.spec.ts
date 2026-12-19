import { IClientFacade } from '@kinergy-platform/client-domain';
import { SearchUsersUseCase } from '../../../platform/identity/use-cases';
import {
  ClientModuleLookupAdapter,
  GetClientByIdToolHandler,
  GetProfessionalByIdToolHandler,
  IdentityProfessionalLookupAdapter,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
} from '../index';

describe('Client & Professional Identity Resolution Tools (AI-13.4.2)', () => {
  const receptionistCtx: TrustedGraphExecutionContext = {
    actorId: 'staff-1',
    tenantId: 'tenant-a',
    facilityId: null,
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
    conversationId: 'conv-1',
    executionId: 'exec-1',
  };

  const trainerCtx: TrustedGraphExecutionContext = {
    ...receptionistCtx,
    actorId: 'trainer-1',
    roles: ['Trainer'],
  };

  const setup = (params: {
    clients?: Array<{ id: string; fullName: string; status: string }>;
    users?: Array<{
      id: string;
      email: string;
      status: string;
      roles: string[];
      tenantId: string | null;
    }>;
    clientError?: Error;
    userError?: Error;
  }) => {
    const clientFacade: Partial<IClientFacade> = {
      searchClientsSummary: jest.fn(async (query: string) => {
        if (params.clientError) {
          throw params.clientError;
        }
        const q = query.trim().toLowerCase();
        return (params.clients ?? [])
          .filter((c) => c.fullName.toLowerCase().includes(q))
          .map((c) => ({
            id: c.id,
            referenceNumber: `CLI-${c.id}`,
            fullName: c.fullName,
            email: `${c.id}@secret.test`,
            phone: '+59170000000',
            status: c.status,
          }));
      }),
      getClientSummary: jest.fn(async (id: string) => {
        if (params.clientError) {
          throw params.clientError;
        }
        const found = (params.clients ?? []).find((c) => c.id === id);
        if (!found) {
          return null;
        }
        return {
          id: found.id,
          referenceNumber: `CLI-${found.id}`,
          fullName: found.fullName,
          email: `${found.id}@secret.test`,
          phone: '+59170000000',
          status: found.status,
        };
      }),
    };

    const searchUsersUseCase: Partial<SearchUsersUseCase> = {
      execute: jest.fn(async (dto) => {
        if (params.userError) {
          throw params.userError;
        }
        const filtered = (params.users ?? []).filter(
          (u) =>
            (!dto.role || u.roles.includes(dto.role)) && (!dto.status || u.status === dto.status),
        );
        return {
          items: filtered.map((u) => ({
            id: u.id,
            email: u.email,
            status: u.status as never,
            roles: u.roles,
            permissions: [],
            tenantId: u.tenantId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          })),
          total: filtered.length,
          page: 1,
          limit: 50,
        };
      }),
    };

    const clientAdapter = new ClientModuleLookupAdapter(clientFacade as IClientFacade);
    const profAdapter = new IdentityProfessionalLookupAdapter(
      searchUsersUseCase as SearchUsersUseCase,
    );

    const trustedCtxService = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });

    const boundary = new SchedulingToolBoundaryService(trustedCtxService);
    boundary.registerTool(new SearchClientsToolHandler(clientAdapter));
    boundary.registerTool(new GetClientByIdToolHandler(clientAdapter));
    boundary.registerTool(new SearchProfessionalsToolHandler(profAdapter));
    boundary.registerTool(new GetProfessionalByIdToolHandler(profAdapter));

    return {
      boundary,
      resolver: new SchedulingIdentityResolverService(boundary),
    };
  };

  it('resolves unique active client, strips PII, and handles multiple/no-match outcomes', async () => {
    const { resolver } = setup({
      clients: [
        { id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' },
        { id: 'cli-2', fullName: 'Carlos Gómez', status: 'ACTIVE' },
        { id: 'cli-3', fullName: 'AnaArchived', status: 'ARCHIVED' },
      ],
    });

    const unique = await resolver.resolveClient({
      clientName: 'Carlos Pérez',
      trustedContext: receptionistCtx,
      nowIso: '2026-12-18T12:00:00.000Z',
    });
    expect(unique.status).toBe('UNIQUE_MATCH');
    expect(unique.resolvedRef).toEqual({
      id: 'cli-1',
      displayLabel: 'Carlos Pérez',
      validatedAtIso: '2026-12-18T12:00:00.000Z',
    });
    expect(JSON.stringify(unique)).not.toContain('@secret.test');
    expect(JSON.stringify(unique)).not.toContain('+591');

    // Multiple matches -> never auto-selects first candidate
    const multiple = await resolver.resolveClient({
      clientName: 'Carlos',
      trustedContext: trainerCtx,
    });
    expect(multiple.status).toBe('MULTIPLE_MATCHES');
    expect(multiple.resolvedRef).toBeNull();
    expect(multiple.candidates).toHaveLength(2);

    // Archived or non-existent client -> NO_MATCH
    const noMatch = await resolver.resolveClient({
      clientName: 'AnaArchived',
      trustedContext: receptionistCtx,
    });
    expect(noMatch.status).toBe('NO_MATCH');
    expect(noMatch.resolvedRef).toBeNull();
  });

  it('resolves professionals strictly within current tenantId and enforces RBAC', async () => {
    const { resolver, boundary } = setup({
      users: [
        {
          id: 'prof-a1',
          email: 'maria.lopez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: 'tenant-a',
        },
        {
          id: 'prof-b1',
          email: 'maria.lopez@other.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: 'tenant-b',
        },
        {
          id: 'prof-a2',
          email: 'juan.perez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['TRAINER'],
          tenantId: 'tenant-a',
        },
        {
          id: 'prof-a3',
          email: 'juan.gomez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: 'tenant-a',
        },
      ],
    });

    // Unique match in tenant-a (cross-tenant tenant-b user excluded)
    const uniqueProf = await resolver.resolveProfessional({
      professionalName: 'maria',
      trustedContext: receptionistCtx,
      nowIso: '2026-12-18T12:00:00.000Z',
    });
    expect(uniqueProf.status).toBe('UNIQUE_MATCH');
    expect(uniqueProf.resolvedRef?.id).toBe('prof-a1');
    expect(uniqueProf.resolvedRef?.displayLabel).toBe('Maria Lopez');
    expect(JSON.stringify(uniqueProf)).not.toContain('@kinergy.bo');

    // Multiple matches in tenant-a -> MULTIPLE_MATCHES
    const multiProf = await resolver.resolveProfessional({
      professionalName: 'juan',
      trustedContext: trainerCtx,
    });
    expect(multiProf.status).toBe('MULTIPLE_MATCHES');
    expect(multiProf.resolvedRef).toBeNull();
    expect(multiProf.candidates).toHaveLength(2);

    // Cross-tenant direct ID lookup -> fails scope check without disclosing existence
    const crossTenantGet = await boundary.invoke({
      toolName: 'get_professional_by_id',
      rawArguments: { professionalId: 'prof-b1' },
      trustedContext: receptionistCtx,
    });
    expect(crossTenantGet).toMatchObject({ ok: false, errorCode: 'TOOL_ENTITY_NOT_FOUND' });

    // Missing permission -> ACCESS_DENIED
    const denied = await resolver.resolveClient({
      clientName: 'Carlos',
      trustedContext: { ...receptionistCtx, permissions: ['appointments.read'] },
    });
    expect(denied.status).toBe('ACCESS_DENIED');
  });

  it('distinguishes LOOKUP_FAILED from NO_MATCH and invalidates stale resolutions on name correction', async () => {
    const { resolver } = setup({
      clientError: new Error('Database timeout'),
      userError: new Error('Identity service unavailable'),
    });

    const clientFail = await resolver.resolveClient({
      clientName: 'Carlos',
      trustedContext: receptionistCtx,
    });
    expect(clientFail.status).toBe('LOOKUP_FAILED');
    expect(clientFail.resolvedRef).toBeNull();

    const profFail = await resolver.resolveProfessional({
      professionalName: 'María',
      trustedContext: receptionistCtx,
    });
    expect(profFail.status).toBe('LOOKUP_FAILED');

    const priorRef = {
      id: 'cli-1',
      displayLabel: 'Carlos Pérez',
      validatedAtIso: '2026-12-18T12:00:00.000Z',
    };
    expect(resolver.invalidateIfNameChanged(priorRef, 'Carlos Pérez')).toEqual(priorRef);
    expect(resolver.invalidateIfNameChanged(priorRef, 'Ana')).toBeNull();
    expect(resolver.invalidateIfNameChanged(priorRef, null)).toBeNull();
  });
});
