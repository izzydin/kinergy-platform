import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../../observability/langsmith-run-tracer.adapter';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  AvailabilityCheckResult,
  CheckAppointmentAvailabilityToolHandler,
  CreateAppointmentToolHandler,
  ISchedulingAvailabilityPort,
  ISchedulingBookingPort,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingAgentState,
  SchedulingClarificationGraph,
  SchedulingConversationContinuityService,
  SchedulingEntityNormalizerService,
  SchedulingExtractionOutcome,
  SchedulingExtractionResult,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  createEmptySchedulingExtractionResult,
} from '../index';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';

interface CapturedRunEvent {
  id?: string;
  name?: string;
  parent_run_id?: string | null;
  trace_id?: string;
  run_type?: string;
  extra?: { metadata?: Record<string, unknown> };
  inputs?: unknown;
  outputs?: unknown;
  error?: unknown;
  end_time?: unknown;
}

describe('AI-15.5.7 LangGraph Scheduling-Agent End-to-End Trace Validation', () => {
  const makeFetchCapture = (options?: { failTransport?: boolean }) => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (options?.failTransport) {
        throw new Error('ECONNREFUSED LangSmith collector unreachable');
      }
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body
        ? typeof init.body === 'string'
          ? init.body
          : await new Response(init.body).text()
        : '';
      requests.push({ url, body });
      return new Response('{}', { status: 202 });
    };
    return { fetchImpl, requests };
  };

  const extractExportedRuns = (
    requests: Array<{ url: string; body: string }>,
  ): CapturedRunEvent[] => {
    const byId = new Map<string, CapturedRunEvent>();
    for (const req of requests) {
      if (!req.body) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(req.body) as Record<string, unknown>;
      } catch {
        continue;
      }
      const collections = [
        ...(Array.isArray(parsed['post']) ? parsed['post'] : []),
        ...(Array.isArray(parsed['patch']) ? parsed['patch'] : []),
        ...(parsed['id'] ? [parsed] : []),
      ] as CapturedRunEvent[];

      for (const item of collections) {
        if (!item.id) continue;
        const prev = byId.get(item.id) ?? {};
        byId.set(item.id, {
          ...prev,
          ...item,
          extra: item.extra ?? prev.extra,
          outputs: item.outputs ?? prev.outputs,
          end_time: item.end_time ?? prev.end_time,
        });
      }
    }
    return Array.from(byId.values());
  };

  const buildSchedulingHarness = (
    tracer: LangSmithRunTracerAdapter,
    options?: { failAvailability?: boolean },
  ) => {
    const extractQueue: SchedulingExtractionResult[] = [];
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn(async (): Promise<SchedulingExtractionOutcome> => {
        const next = extractQueue.shift();
        if (!next) {
          throw new Error('No queued extraction');
        }
        return {
          extraction: next,
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 10,
        };
      }),
    };

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async () => ({
        items: [{ id: 'client-carlos-secret-1', fullName: 'Carlos Fernández', status: 'ACTIVE' }],
        total: 1,
      })),
      getClientById: jest.fn(async () => ({
        id: 'client-carlos-secret-1',
        fullName: 'Carlos Fernández',
        status: 'ACTIVE',
      })),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async () => ({
        items: [{ id: 'prof-maria-secret-1', displayName: 'María López', role: 'Kinesiologist' }],
        total: 1,
      })),
      getProfessionalById: jest.fn(async () => ({
        id: 'prof-maria-secret-1',
        displayName: 'María López',
        role: 'Kinesiologist',
      })),
    };

    const availabilityPort: ISchedulingAvailabilityPort = {
      checkAvailability: jest.fn(async ({ input }): Promise<AvailabilityCheckResult> => {
        if (options?.failAvailability) {
          throw new Error('ECONNREFUSED availability database');
        }
        return {
          status: 'AVAILABLE' as const,
          slots: [
            {
              startTimeIso: `${input.requestedDateIso}T14:00:00.000Z`,
              endTimeIso: `${input.requestedDateIso}T15:00:00.000Z`,
              timeZone: input.facilityTimeZone,
              localStartTime: `${input.requestedDateIso}T10:00`,
              therapistId: input.therapistId,
              roomId: 'room-kine-1',
              serviceType: input.serviceType,
            },
          ],
          totalFound: 1,
          truncated: false,
          staleNotice: 'Informational only.',
          message: 'Available.',
        };
      }),
    };

    let createdAppointments = 0;
    const bookingPort: ISchedulingBookingPort = {
      executeConfirmedBooking: jest.fn(async ({ operation, trustedContext }) => {
        createdAppointments += 1;
        return {
          status: 'CREATED' as const,
          operationId: operation.operationId,
          appointmentId: 'appt-secret-999',
          appointmentStatus: 'SCHEDULED',
          startTimeIso: operation.snapshot.startTimeIso,
          endTimeIso: operation.snapshot.endTimeIso,
          roomId: operation.snapshot.roomId,
          serviceType: operation.snapshot.serviceType,
          actorId: trustedContext.actorId,
          message: 'Cita creada.',
        };
      }),
    };

    const aiConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
    };
    const metricsService = new AiMetricsService();
    const tracingService = new AiTracingService();
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer);
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracingService,
      metricsService,
      tracer,
    );
    const conversationRepo = {
      findById: jest.fn(async (tenantId: string, id: string) => ({
        id,
        tenantId,
        userId: 'staff-secret-1',
        isArchived: () => false,
      })),
    };
    const trustedCtxService = new TrustedExecutionContextService(
      executionService,
      conversationRepo as unknown as import('@kinergy-platform/core').IAiConversationRepositoryPort,
    );
    const boundary = new SchedulingToolBoundaryService(
      trustedCtxService,
      tracingService,
      metricsService,
      tracer,
    );

    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new CheckAppointmentAvailabilityToolHandler(availabilityPort));
    boundary.registerTool(new CreateAppointmentToolHandler(bookingPort));

    const identityResolver = new SchedulingIdentityResolverService(boundary);
    const normalizer = new SchedulingEntityNormalizerService();
    const graph = new SchedulingClarificationGraph(
      extractor,
      normalizer,
      identityResolver,
      boundary,
      tracer,
    );
    registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

    const continuityService = new SchedulingConversationContinuityService(
      executionService,
      trustedCtxService,
      tracingService,
      undefined,
      metricsService,
      tracer,
    );

    const trustedAuth: TrustedAiContext = {
      actorId: 'staff-secret-1',
      tenantId: 'tenant-secret-1',
      facilityId: 'facility-main',
      roles: ['Receptionist'],
      permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
      authorizedFacilityIds: ['facility-main'],
    };

    return {
      continuityService,
      metricsService,
      trustedAuth,
      extractQueue,
      getCreatedAppointments: () => createdAppointments,
    };
  };

  const makeCreateExtraction = (): SchedulingExtractionResult => {
    const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
    return {
      ...base,
      intentClassification: {
        ...base.intentClassification,
        intent: 'CREATE_APPOINTMENT',
      },
      entities: {
        ...base.entities,
        beneficiary: {
          rawMention: 'Carlos Fernández',
          normalizedName: 'Carlos Fernández',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        assignedProfessional: {
          rawMention: 'María López',
          normalizedName: 'María López',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        requestedDate: {
          rawMention: '2026-06-15',
          normalizedIsoDate: '2026-06-15',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        requestedTime: {
          rawMention: '10:00',
          normalizedTime24h: '10:00',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        serviceType: {
          rawMention: 'evaluación',
          normalizedType: AppointmentTypeEnum.ASSESSMENT,
          status: 'PRESENT',
          ambiguityNote: null,
        },
      },
    };
  };

  it('produces coherent multi-turn scheduling traces with zero PII/clinical/appointment leakage at the LangSmith transport boundary', async () => {
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-dev-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-dev-scheduling-validation',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const { continuityService, trustedAuth, extractQueue, getCreatedAppointments } =
      buildSchedulingHarness(tracer);

    // Turn 1: Create proposal -> reaches AWAITING_CONFIRMATION
    extractQueue.push(makeCreateExtraction());
    const turn1 = await continuityService.continueOrStartWorkflow<SchedulingAgentState>({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-e2e-secret-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-e2e-1',
      requiredPermissions: ['appointments.read', 'appointments.create'],
      correlationId: 'corr-e2e-1',
      turnInput: {
        currentMessage:
          'Agenda evaluación para Carlos Fernández con María López el 2026-06-15 a las 10:00',
        referenceInstantIso: '2026-06-10T09:00:00.000Z',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    expect(turn1.executionResult.status).toBe('COMPLETED');
    expect(turn1.executionResult.output?.phase).toBe('AWAITING_CONFIRMATION');
    expect(getCreatedAppointments()).toBe(0);

    const pendingOp = turn1.executionResult.output?.validatedState.bookingOperation;
    expect(pendingOp).toBeDefined();

    // Turn 2: Confirm proposal via structured action -> executes create_appointment -> COMPLETED
    const turn2 = await continuityService.continueOrStartWorkflow<SchedulingAgentState>({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-e2e-secret-1',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-e2e-2',
      requiredPermissions: ['appointments.read', 'appointments.create'],
      correlationId: 'corr-e2e-2',
      turnInput: {
        currentMessage: 'Confirmar',
        referenceInstantIso: '2026-06-10T09:01:00.000Z',
        facilityTimeZone: 'America/La_Paz',
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: pendingOp!.operationId,
          proposalHash: pendingOp!.proposalHash,
        },
      },
    });

    expect(turn2.executionResult.status).toBe('COMPLETED');
    expect(turn2.executionResult.output?.phase).toBe('COMPLETED');
    expect(getCreatedAppointments()).toBe(1);

    await tracer.flush(2000);
    await tracer.shutdown();

    const runs = extractExportedRuns(requests);
    expect(runs.length).toBeGreaterThanOrEqual(8);

    const names = runs.map((r) => r.name);
    expect(names).toContain('scheduling.continuity');
    expect(names).toContain('scheduling.graph.invoke');
    expect(names).toContain('scheduling.node.extract');
    expect(names).toContain('scheduling.node.normalize');
    expect(names).toContain('scheduling.node.resolve_entities');
    expect(names).toContain('scheduling.node.prepare_booking');
    expect(names).toContain('scheduling.tool.check_appointment_availability');
    expect(names).toContain('scheduling.node.handle_confirmation');
    expect(names).toContain('scheduling.node.execute_booking');
    expect(names).toContain('scheduling.tool.create_appointment');

    // Every exported run must be finalized and belong to one of the two turn trace IDs
    const continuityRuns = runs.filter((r) => r.name === 'scheduling.continuity');
    expect(continuityRuns).toHaveLength(2);
    expect(continuityRuns[0]!.trace_id).not.toBe(continuityRuns[1]!.trace_id);

    // Verify parent-child hierarchy on Turn 1 & Turn 2
    const turn1TraceId = continuityRuns[0]!.trace_id;
    const turn2TraceId = continuityRuns[1]!.trace_id;
    const graphRuns = runs.filter((r) => r.name === 'scheduling.graph.invoke');
    expect(graphRuns).toHaveLength(2);
    expect(graphRuns[0]!.parent_run_id).toBe(continuityRuns[0]!.id);
    expect(graphRuns[1]!.parent_run_id).toBe(continuityRuns[1]!.id);
    expect(graphRuns[0]!.trace_id).toBe(turn1TraceId);
    expect(graphRuns[1]!.trace_id).toBe(turn2TraceId);

    for (const run of runs) {
      expect(run.inputs).toBeUndefined();
      expect(run.outputs).toBeUndefined();
    }

    // Mandatory privacy gate across ALL serialized HTTP bodies
    const allBodies = requests.map((r) => r.body).join('\n');
    expect(allBodies).not.toContain('Carlos Fernández');
    expect(allBodies).not.toContain('client-carlos-secret-1');
    expect(allBodies).not.toContain('María López');
    expect(allBodies).not.toContain('prof-maria-secret-1');
    expect(allBodies).not.toContain('appt-secret-999');
    expect(allBodies).not.toContain('2026-06-15');
    expect(allBodies).not.toContain('10:00');
    expect(allBodies).not.toContain('conv-e2e-secret-1');
    expect(allBodies).not.toContain('tenant-secret-1');
    expect(allBodies).not.toContain('staff-secret-1');
  });

  it('works normally in disabled mode with zero LangSmith HTTP requests', async () => {
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: false,
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    expect(tracer.isEnabled()).toBe(false);
    const { continuityService, trustedAuth, extractQueue } = buildSchedulingHarness(tracer);
    extractQueue.push(makeCreateExtraction());

    const turn1 = await continuityService.continueOrStartWorkflow<SchedulingAgentState>({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-disabled-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-disabled-1',
      requiredPermissions: ['appointments.read', 'appointments.create'],
      turnInput: {
        currentMessage:
          'Agenda evaluación para Carlos Fernández con María López el 2026-06-15 a las 10:00',
        referenceInstantIso: '2026-06-10T09:00:00.000Z',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    expect(turn1.executionResult.status).toBe('COMPLETED');
    expect(turn1.executionResult.output?.phase).toBe('AWAITING_CONFIRMATION');
    expect(requests).toHaveLength(0);
  });

  it('isolates LangSmith exporter outages so scheduling and mutations succeed once', async () => {
    const { fetchImpl } = makeFetchCapture({ failTransport: true });
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-dev-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-dev-outage',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
        langsmithTimeoutMs: 200,
      },
      { fetchImplementation: fetchImpl },
    );

    const { continuityService, trustedAuth, extractQueue, getCreatedAppointments } =
      buildSchedulingHarness(tracer);

    extractQueue.push(makeCreateExtraction());
    const turn1 = await continuityService.continueOrStartWorkflow<SchedulingAgentState>({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-outage-1',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-outage-1',
      requiredPermissions: ['appointments.read', 'appointments.create'],
      turnInput: {
        currentMessage:
          'Agenda evaluación para Carlos Fernández con María López el 2026-06-15 a las 10:00',
        referenceInstantIso: '2026-06-10T09:00:00.000Z',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    const pendingOp = turn1.executionResult.output?.validatedState.bookingOperation;
    const turn2 = await continuityService.continueOrStartWorkflow<SchedulingAgentState>({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-outage-1',
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-outage-2',
      requiredPermissions: ['appointments.read', 'appointments.create'],
      turnInput: {
        currentMessage: 'Confirmar',
        referenceInstantIso: '2026-06-10T09:01:00.000Z',
        facilityTimeZone: 'America/La_Paz',
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: pendingOp!.operationId,
          proposalHash: pendingOp!.proposalHash,
        },
      },
    });

    expect(turn2.executionResult.output?.phase).toBe('COMPLETED');
    expect(getCreatedAppointments()).toBe(1);
    await tracer.flush(300);
    await tracer.shutdown();
  }, 15000);
});
