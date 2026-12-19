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
import {
  AI_TRACE_EXPORTER,
  AI_TRACING_SERVICE,
  AiTracingService,
} from '../../observability/ai-tracing.service';
import type { AiSpanRecord, AiTraceExporterPort } from '../../observability/ai-tracing.types';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { AgentRuntimeModule } from '../agent-runtime.module';
import {
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
} from '../graphs/infrastructure-verification.graph';
import type { ILangGraphDefinition } from '../ports/langgraph-definition.port';
import { LANGGRAPH_RUNTIME_PORT } from '../ports/langgraph-runtime.port';
import { SCHEDULING_BOOKING_OPERATION_STORE_PORT } from '../ports/scheduling-booking-operation-store.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';

describe('AI-13.9.2 End-to-End Distributed Tracing and Correlation', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'user-rec-trace-1',
    tenantId: 'tenant-trace-a',
    facilityId: 'facility-trace-1',
    authorizedFacilityIds: ['facility-trace-1'],
    roles: ['RECEPTIONIST'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.CLIENTS.READ,
    ],
  };

  function makeConv(id: string): AiConversation {
    return AiConversation.reconstitute({
      id,
      tenantId: 'tenant-trace-a',
      userId: 'user-rec-trace-1',
      title: 'Trace Continuity Test',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 1,
      lastActivityAt: new Date('2026-12-18T10:00:00.000Z'),
      createdAt: new Date('2026-12-18T10:00:00.000Z'),
      updatedAt: new Date('2026-12-18T10:00:00.000Z'),
      deletedAt: null,
    });
  }

  it('propagates traceId, parentSpanId, executionId, correlationId, and requestId across continuity, graph, tool, and operation spans', async () => {
    const exportedSpans: AiSpanRecord[] = [];
    const exporter: AiTraceExporterPort = {
      exportSpan: (span) => {
        exportedSpans.push(span);
      },
    };
    const tracingService = new AiTracingService(exporter, {
      enabled: true,
      sampleRate: 1.0,
    });

    const repoMock: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) =>
        tenantId === 'tenant-trace-a' && id === 'conv-trace-1' ? makeConv(id) : null,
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
      providers: [
        { provide: AI_TRACE_EXPORTER, useValue: exporter },
        { provide: AI_TRACING_SERVICE, useValue: tracingService },
      ],
    })
      .overrideProvider(AI_TRACING_SERVICE)
      .useValue(tracingService)
      .compile();

    const runtime = moduleRef.get(LANGGRAPH_RUNTIME_PORT);
    const registry = moduleRef.get(LangGraphRegistryService);
    const trustedService = moduleRef.get(TrustedExecutionContextService);
    const executionService = new LangGraphExecutionService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
        langgraphCheckpointerProvider: 'memory',
      },
      runtime,
      registry,
      tracingService,
    );
    const continuity = new SchedulingConversationContinuityService(
      executionService,
      new TrustedExecutionContextService(
        executionService,
        repoMock as IAiConversationRepositoryPort,
      ),
      tracingService,
    );

    await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      conversationId: 'conv-trace-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-trace-1',
      correlationId: 'corr-trace-1',
      requestId: 'req-trace-1',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'facility-trace-1',
    });

    const continuitySpan = exportedSpans.find((s) => s.name === 'scheduling.continuity');
    const graphSpan = exportedSpans.find((s) => s.name === 'langgraph.execute');
    expect(continuitySpan).toBeDefined();
    expect(graphSpan).toBeDefined();
    expect(graphSpan?.traceId).toBe(continuitySpan?.traceId);
    expect(graphSpan?.parentSpanId).toBe(continuitySpan?.spanId);
    expect(continuitySpan?.attributes['ai.execution_id']).toBe('exec-trace-1');
    expect(continuitySpan?.attributes['ai.correlation_id']).toBe('corr-trace-1');
    expect(continuitySpan?.attributes['ai.request_id']).toBe('req-trace-1');
    expect(continuitySpan?.attributes['ai.auth.revalidated']).toBe(true);
    expect(graphSpan?.attributes['ai.graph_id']).toBe(INFRASTRUCTURE_VERIFICATION_GRAPH_ID);
    expect(graphSpan?.attributes['ai.graph_status']).toBe('COMPLETED');

    // Verify no prohibited PII/tenant fields leak into span attributes
    expect(continuitySpan?.attributes['tenantId']).toBeUndefined();
    expect(continuitySpan?.attributes['conversationId']).toBeUndefined();

    // Verify tool + durable booking operation spans link under the same trace
    exportedSpans.length = 0;
    const boundary = new SchedulingToolBoundaryService(trustedService, tracingService);
    const lifecycle = new SchedulingBookingOperationLifecycle();
    const store = new InMemorySchedulingBookingOperationStoreAdapter();
    const clock = new SystemClock();
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

    const trustedCtx = trustedService.buildTrustedContext({
      trustedAuth: receptionistAuth,
      conversationId: 'conv-trace-1',
      executionId: 'exec-trace-2',
      requestedFacilityId: 'facility-trace-1',
      correlationId: 'corr-trace-2',
      requestId: 'req-trace-2',
    });

    const proposal = lifecycle.createProposal({
      operationId: 'op-trace-1',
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
          getValue: () => ({ id: 'appt-trace-1', status: 'SCHEDULED', version: 1 }),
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
      tracingService,
    );

    boundary.registerTool({
      definition: {
        name: 'create_appointment',
        description: 'Create appointment',
        accessMode: 'MUTATING',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
        requiresConfirmation: true,
        inputSchema: z.object({ operationId: z.string() }),
        outputSchema: z.object({ status: z.string(), operationId: z.string() }),
      },
      execute: async () => {
        const res = await bookingService.executeConfirmedBooking({
          operation: confirmed.operation,
          trustedContext: trustedCtx,
        });
        return { status: res.status, operationId: res.operationId };
      },
    });

    await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operationId: confirmed.operation.operationId },
      trustedContext: trustedCtx,
      governance: { readOnlyOnly: false },
    });

    const toolSpan = exportedSpans.find((s) => s.name === 'scheduling.tool.create_appointment');
    const opSpan = exportedSpans.find((s) => s.name === 'scheduling.operation.book');
    expect(toolSpan).toBeDefined();
    expect(opSpan).toBeDefined();
    expect(opSpan?.traceId).toBe(toolSpan?.traceId);
    expect(opSpan?.parentSpanId).toBe(toolSpan?.spanId);
    expect(toolSpan?.attributes['ai.tool_call_id']).toMatch(/^tc_/);
    expect(toolSpan?.attributes['ai.operation_id']).toBe('op-trace-1');
    expect(opSpan?.attributes['ai.operation_type']).toBe('BOOK');
    expect(opSpan?.attributes['ai.operation_outcome']).toBe('CREATED');

    // Keep unused token reference clear
    expect(SCHEDULING_BOOKING_OPERATION_STORE_PORT).toBeDefined();

    await moduleRef.close();
  });
});
