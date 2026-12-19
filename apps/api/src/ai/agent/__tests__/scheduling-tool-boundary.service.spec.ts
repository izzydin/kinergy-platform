import { AppointmentTypeEnum } from '@kinergy-platform/core';
import {
  APPROVED_READ_ONLY_TOOL_NAMES,
  DEFERRED_TOOL_CATALOG_SPECS,
  ISchedulingToolHandler,
  PROHIBITED_TOOL_ARG_FIELDS,
  SchedulingToolBoundaryService,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
  listKinesiologyServiceTypesOutputSchema,
  searchClientsToolInputSchema,
  searchClientsToolOutputSchema,
} from '../index';
import { z } from 'zod';

describe('SchedulingToolBoundaryService (AI-13.4.1)', () => {
  const createBoundary = () => {
    const trustedCtxService = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });
    return new SchedulingToolBoundaryService(trustedCtxService);
  };

  const receptionistCtx: TrustedGraphExecutionContext = {
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    facilityId: null,
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
    conversationId: 'conv-1',
    executionId: 'exec-1',
    correlationId: 'corr-1',
  };

  const noClientReadCtx: TrustedGraphExecutionContext = {
    ...receptionistCtx,
    permissions: ['appointments.read'],
  };

  it('registers allowlisted read-only tools and blocks deferred unimplemented tools', () => {
    const boundary = createBoundary();

    const serviceTypesHandler: ISchedulingToolHandler<
      Record<string, never>,
      { serviceTypes: readonly AppointmentTypeEnum[] }
    > = {
      definition: {
        name: 'list_kinesiology_service_types',
        description: 'List supported kinesiology AppointmentTypeEnum values.',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['appointments.read'],
        requiresConfirmation: false,
        inputSchema: z.object({}).strict(),
        outputSchema: listKinesiologyServiceTypesOutputSchema,
      },
      execute: async () => ({
        serviceTypes: Object.values(AppointmentTypeEnum),
      }),
    };

    boundary.registerTool(serviceTypesHandler);
    expect(boundary.listAllowlistedTools()).toEqual(['list_kinesiology_service_types']);

    // Deferred tools cannot be registered prematurely
    for (const deferred of DEFERRED_TOOL_CATALOG_SPECS) {
      expect(() =>
        boundary.registerTool({
          definition: {
            name: deferred.name,
            description: 'deferred',
            accessMode: deferred.accessMode,
            requiredPermissions: deferred.requiredPermissions,
            requiresConfirmation: deferred.requiresConfirmation,
            inputSchema: z.object({}),
            outputSchema: z.object({}),
          },
          execute: async () => ({}),
        }),
      ).toThrow(/deferred/i);
    }

    expect(APPROVED_READ_ONLY_TOOL_NAMES).toContain('search_clients');
    expect(APPROVED_READ_ONLY_TOOL_NAMES).toContain('search_professionals');
  });

  it('rejects prohibited identity/tenant/permission fields in tool arguments and enforces RBAC', async () => {
    const boundary = createBoundary();
    const executeSpy = jest.fn(async (_input, ctx: TrustedGraphExecutionContext) => ({
      items: [{ id: 'cli-1', fullName: `Carlos (${ctx.tenantId})`, status: 'ACTIVE' }],
      total: 1,
    }));

    boundary.registerTool({
      definition: {
        name: 'search_clients',
        description: 'Search authorized clients.',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['clients.read'],
        requiresConfirmation: false,
        inputSchema: searchClientsToolInputSchema,
        outputSchema: searchClientsToolOutputSchema,
      },
      execute: executeSpy,
    });

    // Missing clients.read permission -> TOOL_UNAUTHORIZED
    const unauthRes = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: noClientReadCtx,
    });
    expect(unauthRes).toMatchObject({
      ok: false,
      errorCode: 'TOOL_UNAUTHORIZED',
    });
    expect(executeSpy).not.toHaveBeenCalled();

    // Prohibited auth fields in rawArguments -> TOOL_INPUT_INVALID
    for (const field of PROHIBITED_TOOL_ARG_FIELDS) {
      const injectedRes = await boundary.invoke({
        toolName: 'search_clients',
        rawArguments: { query: 'Carlos', [field]: 'evil' },
        trustedContext: receptionistCtx,
      });
      expect(injectedRes).toMatchObject({
        ok: false,
        errorCode: 'TOOL_INPUT_INVALID',
      });
    }
    expect(executeSpy).not.toHaveBeenCalled();

    // Valid authorized call propagates frozen trustedContext
    const okRes = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: receptionistCtx,
    });
    expect(okRes).toEqual({
      ok: true,
      toolName: 'search_clients',
      accessMode: 'READ_ONLY',
      data: {
        items: [{ id: 'cli-1', fullName: 'Carlos (tenant-1)', status: 'ACTIVE' }],
        total: 1,
      },
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('returns TOOL_NOT_FOUND for unregistered or unknown tools', async () => {
    const boundary = createBoundary();

    const unregisteredRes = await boundary.invoke({
      toolName: 'reschedule_appointment',
      rawArguments: {},
      trustedContext: receptionistCtx,
    });
    expect(unregisteredRes).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND' });

    const missingRes = await boundary.invoke({
      toolName: 'delete_everything',
      rawArguments: {},
      trustedContext: receptionistCtx,
    });
    expect(missingRes).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND' });
  });
});
