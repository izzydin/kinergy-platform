import { z } from 'zod';
import {
  SchedulingToolBoundaryService,
  SearchClientsToolHandler,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
} from '../index';

describe('Scheduling Tool Security & Execution Governance (AI-13.4.4)', () => {
  const validCtx: TrustedGraphExecutionContext = {
    actorId: 'staff-gov-1',
    tenantId: 'tenant-gov-1',
    facilityId: null,
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read'],
    conversationId: 'conv-gov-1',
    executionId: 'exec-gov-1',
    correlationId: 'corr-gov-1',
  };

  const createBoundary = () => {
    const trustedCtx = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });
    return new SchedulingToolBoundaryService(trustedCtx);
  };

  it('rejects missing trusted context and blocks MUTATING tool registration in read-only mode', async () => {
    const boundary = createBoundary();

    expect(() =>
      boundary.registerTool({
        definition: {
          name: 'custom_mutation',
          description: 'Mutates domain state',
          accessMode: 'MUTATING',
          requiredPermissions: ['appointments.create'],
          requiresConfirmation: true,
          inputSchema: z.object({}).strict(),
          outputSchema: z.object({}).strict(),
        },
        execute: async () => ({}),
      }),
    ).toThrow(/read-only governance/i);

    const badCtx = { ...validCtx, tenantId: '' };
    const res = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: badCtx,
    });
    expect(res).toMatchObject({ ok: false, errorCode: 'TOOL_UNAUTHORIZED' });
  });

  it('rejects oversized search strings and unexpected extra fields', async () => {
    const boundary = createBoundary();
    const searchMock = jest.fn(async () => ({ items: [], total: 0 }));
    boundary.registerTool(
      new SearchClientsToolHandler({
        searchClients: searchMock,
        getClientById: jest.fn(),
      }),
    );

    const oversized = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'A'.repeat(121) },
      trustedContext: validCtx,
    });
    expect(oversized).toMatchObject({ ok: false, errorCode: 'TOOL_INPUT_INVALID' });

    const extraField = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos', bypassScope: true },
      trustedContext: validCtx,
    });
    expect(extraField).toMatchObject({ ok: false, errorCode: 'TOOL_INPUT_INVALID' });
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('enforces per-tool timeout, bounded transient retries, and non-disclosing error normalization', async () => {
    const boundary = createBoundary();

    // 1. Transient failure succeeds on retry (attempt 2)
    const transientMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('ECONNRESET socket hang up'))
      .mockResolvedValueOnce({
        items: [{ id: 'cli-1', fullName: 'Carlos', status: 'ACTIVE' }],
        total: 1,
      });
    boundary.registerTool(
      new SearchClientsToolHandler({
        searchClients: transientMock,
        getClientById: jest.fn(),
      }),
    );

    const retriedOk = await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: validCtx,
      governance: { maxTransientRetries: 1 },
    });
    expect(retriedOk).toMatchObject({ ok: true });
    expect(transientMock).toHaveBeenCalledTimes(2);

    // 2. Permanent SQL/internal error NEVER leaks internal message/SQL to caller
    const sqlLeakBoundary = createBoundary();
    const sqlFailMock = jest
      .fn()
      .mockRejectedValue(new Error('SELECT * FROM users WHERE password_hash = $1 failed'));
    sqlLeakBoundary.registerTool(
      new SearchClientsToolHandler({
        searchClients: sqlFailMock,
        getClientById: jest.fn(),
      }),
    );

    const sanitizedFail = await sqlLeakBoundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: validCtx,
      governance: { maxTransientRetries: 1 },
    });
    expect(sanitizedFail).toMatchObject({
      ok: false,
      errorCode: 'TOOL_EXECUTION_FAILED',
    });
    if (!sanitizedFail.ok) {
      expect(sanitizedFail.message).not.toContain('SELECT');
      expect(sanitizedFail.message).not.toContain('password_hash');
    }
    // Non-transient error is NOT retried
    expect(sqlFailMock).toHaveBeenCalledTimes(1);

    // 3. Per-tool timeout returns TOOL_TIMEOUT
    const slowBoundary = createBoundary();
    slowBoundary.registerTool(
      new SearchClientsToolHandler({
        searchClients: () =>
          new Promise((resolve) => setTimeout(() => resolve({ items: [], total: 0 }), 300)),
        getClientById: jest.fn(),
      }),
    );

    const timedOut = await slowBoundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: validCtx,
      governance: { timeoutMs: 50 },
    });
    expect(timedOut).toMatchObject({
      ok: false,
      errorCode: 'TOOL_TIMEOUT',
    });
  });
});
