import {
  AiConversation,
  AppointmentTypeEnum,
  CreateAppointmentHandler,
  IAiConversationRepositoryPort,
  SystemClock,
} from '@kinergy-platform/core';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../../observability/ai-metrics.types';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { AgentRuntimeModule } from '../agent-runtime.module';
import {
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
} from '../graphs/infrastructure-verification.graph';
import type { ILangGraphDefinition } from '../ports/langgraph-definition.port';
import { LANGGRAPH_RUNTIME_PORT } from '../ports/langgraph-runtime.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';

describe('AI-13.9.3 Agent Execution Metrics and Operational Telemetry', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'user-rec-met-1',
    tenantId: 'tenant-met-a',
    facilityId: 'facility-met-1',
    authorizedFacilityIds: ['facility-met-1'],
    roles: ['RECEPTIONIST'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.CLIENTS.READ,
    ],
  };

  it('records tool calls, retries, security events, and distinguishes CREATED from ALREADY_COMPLETED', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const trustedService = new TrustedExecutionContextService({} as never);
    const boundary = new SchedulingToolBoundaryService(trustedService, undefined, metrics);

    const trustedCtx = trustedService.buildTrustedContext({
      trustedAuth: receptionistAuth,
      conversationId: 'conv-met-1',
      executionId: 'exec-met-1',
      requestedFacilityId: 'facility-met-1',
    });

    const flakyRead = jest
      .fn()
      .mockRejectedValueOnce(new Error('ECONNRESET temp'))
      .mockResolvedValueOnce({ items: [] });

    boundary.registerTool({
      definition: {
        name: 'search_clients',
        description: 'Search clients',
        accessMode: 'READ_ONLY',
        requiredPermissions: [PERMISSIONS.CLIENTS.READ],
        requiresConfirmation: false,
        inputSchema: z.object({ query: z.string() }),
        outputSchema: z.object({ items: z.array(z.string()) }),
      },
      execute: flakyRead,
    });

    await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Carlos' },
      trustedContext: trustedCtx,
      governance: { maxToolCallsPerExecution: 1 },
    });
    await boundary.invoke({
      toolName: 'search_clients',
      rawArguments: { query: 'Maria' },
      trustedContext: trustedCtx,
      governance: { maxToolCallsPerExecution: 1 },
    });

    const reg = metrics.getRegistry();
    const toolCalls = reg.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_TOOL_CALLS_TOTAL);
    const toolRetries = reg.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_TOOL_RETRIES_TOTAL);
    const secEvents = reg.getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_SECURITY_EVENTS_TOTAL);

    expect(
      toolCalls?.scalarSeries?.some((s) => s.labels['outcome'] === 'SUCCESS' && s.value === 1),
    ).toBe(true);
    expect(toolRetries?.scalarSeries?.[0]?.value).toBe(1);
    expect(
      secEvents?.scalarSeries?.some((s) => s.labels['reason_code'] === 'TOOL_LIMIT_EXCEEDED'),
    ).toBe(true);

    // Business operation metrics: CREATED once, ALREADY_COMPLETED on replay, UNAUTHORIZED on bad actor
    const lifecycle = new SchedulingBookingOperationLifecycle();
    const store = new InMemorySchedulingBookingOperationStoreAdapter();
    const clock = new SystemClock();
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

    const proposal = lifecycle.createProposal({
      operationId: 'op-met-1',
      snapshot: {
        actorId: trustedCtx.actorId,
        tenantId: trustedCtx.tenantId,
        facilityId: trustedCtx.facilityId ?? null,
        clientId: 'client-1',
        clientDisplayLabel: 'Carlos Perez',
        therapistId: 'therapist-1',
        therapistDisplayLabel: 'Maria Gomez',
        serviceType: AppointmentTypeEnum.TREATMENT,
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        facilityTimeZone: 'America/La_Paz',
      },
      now: new Date('2026-12-18T10:00:00.000Z'),
    });
    const confirmed = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedCtx.actorId,
        tenantId: trustedCtx.tenantId,
        facilityId: trustedCtx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T10:01:00.000Z',
        utterance: 'Sí',
      },
      trustedContext: trustedCtx,
      now: new Date('2026-12-18T10:01:00.000Z'),
    });
    if (!confirmed.ok) throw new Error('Expected confirmation ok');

    const bookingService = new SchedulingBookingService(
      {
        execute: jest.fn(async () => ({
          isFailure: false,
          isSuccess: true,
          getValue: () => ({ id: 'appt-met-1', status: 'SCHEDULED', version: 1 }),
          getError: () => undefined,
        })),
      } as unknown as CreateAppointmentHandler,
      {
        searchClients: jest.fn(),
        getClientById: jest.fn(async () => ({
          id: 'client-1',
          fullName: 'Carlos Perez',
          status: 'ACTIVE',
        })),
      },
      {
        searchProfessionals: jest.fn(),
        getProfessionalById: jest.fn(async () => ({
          id: 'therapist-1',
          displayName: 'Maria Gomez',
          role: 'THERAPIST',
        })),
      },
      clock,
      store,
      undefined,
      undefined,
      metrics,
    );

    await bookingService.executeConfirmedBooking({
      operation: confirmed.operation,
      trustedContext: trustedCtx,
    });
    await bookingService.executeConfirmedBooking({
      operation: confirmed.operation,
      trustedContext: trustedCtx,
    });
    await bookingService.executeConfirmedBooking({
      operation: confirmed.operation,
      trustedContext: { ...trustedCtx, actorId: 'other-actor' },
    });

    const opsMetric = metrics
      .getRegistry()
      .getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_OPERATIONS_TOTAL);
    expect(opsMetric?.scalarSeries?.find((s) => s.labels['outcome'] === 'CREATED')?.value).toBe(1);
    expect(
      opsMetric?.scalarSeries?.find((s) => s.labels['outcome'] === 'ALREADY_COMPLETED')?.value,
    ).toBe(1);
    expect(
      opsMetric?.scalarSeries?.find((s) => s.labels['outcome'] === 'UNAUTHORIZED')?.value,
    ).toBe(1);
  });

  it('records scheduling graph execution metrics in continuity service', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const repoMock: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async () =>
        AiConversation.reconstitute({
          id: 'conv-met-graph-1',
          tenantId: 'tenant-met-a',
          userId: 'user-rec-met-1',
          title: 'Metrics Graph Test',
          idempotencyKey: null,
          turnCounter: 1,
          messageCounter: 1,
          lastActivityAt: new Date('2026-12-18T10:00:00.000Z'),
          createdAt: new Date('2026-12-18T10:00:00.000Z'),
          updatedAt: new Date('2026-12-18T10:00:00.000Z'),
          deletedAt: null,
        }),
      ),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          {
            ...DEFAULT_AI_CONFIG,
            enabled: true,
            langgraphEnabled: true,
            langgraphCheckpointerProvider: 'memory',
          },
          undefined,
          [
            new InfrastructureVerificationGraph() as unknown as ILangGraphDefinition<
              unknown,
              unknown
            >,
          ],
          repoMock as IAiConversationRepositoryPort,
        ),
      ],
    }).compile();

    const runtime = moduleRef.get(LANGGRAPH_RUNTIME_PORT);
    const registry = moduleRef.get(LangGraphRegistryService);
    const execution = new LangGraphExecutionService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
        langgraphCheckpointerProvider: 'memory',
      },
      runtime,
      registry,
    );
    const continuity = new SchedulingConversationContinuityService(
      execution,
      new TrustedExecutionContextService(execution, repoMock as IAiConversationRepositoryPort),
      undefined,
      undefined,
      metrics,
    );

    await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      conversationId: 'conv-met-graph-1',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'exec-met-graph-1',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'facility-met-1',
    });

    const graphCounter = metrics
      .getRegistry()
      .getMetricSnapshot(AI_METRIC_NAMES.SCHEDULING_GRAPH_EXECUTIONS_TOTAL);
    expect(graphCounter?.scalarSeries?.[0]?.labels['graph_id']).toBe(
      INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
    );
    expect(graphCounter?.scalarSeries?.[0]?.value).toBe(1);

    await moduleRef.close();
  });
});
