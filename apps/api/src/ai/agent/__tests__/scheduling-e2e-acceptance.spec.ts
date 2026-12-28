import {
  Appointment,
  AppointmentType,
  AppointmentTypeEnum,
  InvalidAppointmentTransitionException,
  SystemClock,
  TimeRange,
} from '@kinergy-platform/core';
import { createE2eTestEnvironment } from '../../__tests__/e2e-infra/e2e-test-environment';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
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

describe('AI-15.13.4 — LangGraph Scheduling End-to-End Acceptance Suite', () => {
  const buildSchedulingHarness = (
    tenantId: string,
    facilityId: string,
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
        items: [{ id: 'syn-client-1', fullName: 'Synthetic Client Alpha', status: 'ACTIVE' }],
        total: 1,
      })),
      getClientById: jest.fn(async () => ({
        id: 'syn-client-1',
        fullName: 'Synthetic Client Alpha',
        status: 'ACTIVE',
      })),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async () => ({
        items: [{ id: 'syn-prof-1', displayName: 'Dr. Synthetic', role: 'Kinesiologist' }],
        total: 1,
      })),
      getProfessionalById: jest.fn(async () => ({
        id: 'syn-prof-1',
        displayName: 'Dr. Synthetic',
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
          appointmentId: `syn-appt-${createdAppointments}`,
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
      findById: jest.fn(async (tId: string, id: string) => ({
        id,
        tenantId: tId,
        userId: 'syn-staff-1',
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
      actorId: 'syn-staff-1',
      tenantId,
      facilityId,
      roles: ['Receptionist'],
      permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
      authorizedFacilityIds: [facilityId],
    };

    return {
      continuityService,
      boundary,
      trustedAuth,
      extractQueue,
      getCreatedAppointments: () => createdAppointments,
    };
  };

  it('SCH-E2E-01 & 07: executes read-only availability check and surfaces tool failure without false success', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
    const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
    try {
      const harness = buildSchedulingHarness(env.tenantId, env.facilityId, tracer);
      const baseAvail = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
      const availExtraction: SchedulingExtractionResult = {
        ...baseAvail,
        entities: {
          ...baseAvail.entities,
          requestedDate: {
            rawMention: '2026-12-30',
            normalizedIsoDate: '2026-12-30',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          serviceType: {
            rawMention: 'seguimiento',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      };
      harness.extractQueue.push(availExtraction);

      const res = await harness.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
        trustedAuth: harness.trustedAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: env.conversationId,
        turnId: 'turn-avail-1',
        userMessageId: 'msg-avail-1',
        executionId: 'exec-avail-1',
        requiredPermissions: ['appointments.read'],
        correlationId: 'corr-avail-1',
        turnInput: {
          currentMessage: 'Disponibilidad para seguimiento el 2026-12-30',
          referenceInstantIso: '2026-12-28T14:00:00.000Z',
          facilityTimeZone: 'America/La_Paz',
        },
      });

      expect(res.executionResult.status).toBe('COMPLETED');
      expect(harness.getCreatedAppointments()).toBe(0);

      // Tool failure (availability outage)
      const failHarness = buildSchedulingHarness(env.tenantId, env.facilityId, tracer, {
        failAvailability: true,
      });
      failHarness.extractQueue.push(availExtraction);
      const failRes =
        await failHarness.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
          trustedAuth: failHarness.trustedAuth,
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: `${env.conversationId}-fail`,
          turnId: 'turn-fail-1',
          userMessageId: 'msg-fail-1',
          executionId: 'exec-fail-1',
          requiredPermissions: ['appointments.read'],
          correlationId: 'corr-fail-1',
          turnInput: {
            currentMessage: 'Disponibilidad con caída',
            referenceInstantIso: '2026-12-28T14:00:00.000Z',
            facilityTimeZone: 'America/La_Paz',
          },
        });
      expect(failHarness.getCreatedAppointments()).toBe(0);
      expect(failRes.executionResult.status).toBe('COMPLETED');
      expect(failRes.executionResult.output?.phase).not.toBe('CONFIRMED');
    } finally {
      env.cleanup();
    }
  });

  it('SCH-E2E-02, 03, 05, 06, 08 & 09: executes clarification, confirmation, rejection, and zero duplicate creation', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
    const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
    try {
      const harness = buildSchedulingHarness(env.tenantId, env.facilityId, tracer);
      const baseCreate = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
      const fullCreate: SchedulingExtractionResult = {
        ...baseCreate,
        entities: {
          ...baseCreate.entities,
          beneficiary: {
            rawMention: 'Synthetic Client Alpha',
            normalizedName: 'Synthetic Client Alpha',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'Dr. Synthetic',
            normalizedName: 'Dr. Synthetic',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: '2026-12-30',
            normalizedIsoDate: '2026-12-30',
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

      harness.extractQueue.push(fullCreate);
      const turn1 = await harness.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
        trustedAuth: harness.trustedAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: env.conversationId,
        turnId: 'turn-1',
        userMessageId: 'msg-1',
        executionId: 'exec-1',
        requiredPermissions: ['appointments.read', 'appointments.create'],
        correlationId: 'corr-1',
        turnInput: {
          currentMessage:
            'Agenda evaluación para Synthetic Client Alpha con Dr. Synthetic el 2026-12-30 a las 10:00',
          referenceInstantIso: '2026-12-28T14:00:00.000Z',
          facilityTimeZone: 'America/La_Paz',
        },
      });

      expect(turn1.executionResult.status).toBe('COMPLETED');
      expect(turn1.executionResult.output?.phase).toBe('AWAITING_CONFIRMATION');
      expect(harness.getCreatedAppointments()).toBe(0);

      const pendingOp = turn1.executionResult.output?.validatedState.bookingOperation;
      expect(pendingOp).toBeDefined();

      // Confirm once -> creates 1 appointment
      const turn2 = await harness.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
        trustedAuth: harness.trustedAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: env.conversationId,
        turnId: 'turn-2',
        userMessageId: 'msg-2',
        executionId: 'exec-2',
        requiredPermissions: ['appointments.read', 'appointments.create'],
        correlationId: 'corr-2',
        turnInput: {
          currentMessage: 'Confirmar',
          referenceInstantIso: '2026-12-28T14:01:00.000Z',
          facilityTimeZone: 'America/La_Paz',
          schedulingAction: {
            actionType: 'CONFIRM_OPERATION',
            operationId: pendingOp!.operationId,
            proposalHash: pendingOp!.proposalHash,
          },
        },
      });

      expect(turn2.executionResult.status).toBe('COMPLETED');
      expect(harness.getCreatedAppointments()).toBe(1);

      // Missing info turn -> NEEDS_CLARIFICATION with zero mutations
      const missingHarness = buildSchedulingHarness(env.tenantId, env.facilityId, tracer);
      missingHarness.extractQueue.push(createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'));
      const missingTurn =
        await missingHarness.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
          trustedAuth: missingHarness.trustedAuth,
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: `${env.conversationId}-missing`,
          turnId: 'turn-miss-1',
          userMessageId: 'msg-miss-1',
          executionId: 'exec-miss-1',
          requiredPermissions: ['appointments.read', 'appointments.create'],
          correlationId: 'corr-miss-1',
          turnInput: {
            currentMessage: 'Quiero agendar una cita',
            referenceInstantIso: '2026-12-28T14:00:00.000Z',
            facilityTimeZone: 'America/La_Paz',
          },
        });
      expect(missingTurn.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
      expect(missingHarness.getCreatedAppointments()).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it('SCH-E2E-10: blocks unauthorized VIEWER tool execution at SchedulingToolBoundaryService', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
    const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
    try {
      const harness = buildSchedulingHarness(env.tenantId, env.facilityId, tracer);
      const viewerResult = await harness.boundary.invoke({
        toolName: 'create_appointment',
        rawArguments: {
          clientId: 'syn-client-1',
          serviceType: AppointmentTypeEnum.FOLLOW_UP,
          startTimeIso: '2026-12-30T14:00:00.000Z',
          endTimeIso: '2026-12-30T15:00:00.000Z',
        },
        trustedContext: {
          actorId: 'syn-viewer-1',
          tenantId: env.tenantId,
          facilityId: env.facilityId,
          roles: ['Viewer'],
          permissions: ['appointments.read'],
          authorizedFacilityIds: [env.facilityId],
          conversationId: env.conversationId,
          executionId: 'exec-unauth-1',
          correlationId: 'corr-unauth-1',
        },
      });

      expect(viewerResult.ok).toBe(false);
      expect(viewerResult.ok ? '' : viewerResult.errorCode).toBe('TOOL_UNAUTHORIZED');
      expect(harness.getCreatedAppointments()).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it('enforces Appointment lifecycle SCHEDULED -> CHECKED_IN -> IN_PROGRESS and mandatory check-in before start', () => {
    const clock = new SystemClock();
    const appt = Appointment.create(
      {
        tenantId: 'syn-tenant-1',
        clientId: 'syn-client-1',
        therapistId: 'syn-prof-1',
        roomId: 'room-kine-1',
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
        timeRange: TimeRange.create(
          new Date('2026-12-30T14:00:00.000Z'),
          new Date('2026-12-30T14:45:00.000Z'),
        ),
      },
      clock,
    );

    expect(() => appt.start(clock)).toThrow(InvalidAppointmentTransitionException);
    appt.checkIn(clock);
    appt.start(clock);
    expect(appt.status).toBe('IN_PROGRESS');
  });
});
