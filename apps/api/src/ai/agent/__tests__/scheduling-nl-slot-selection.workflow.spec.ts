import { AppointmentTypeEnum, Clock } from '@kinergy-platform/core';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import { SchedulingClarificationGraph } from '../graphs/scheduling-clarification.graph';
import type { ISchedulingAvailabilityPort } from '../ports/scheduling-availability.port';
import type {
  ISchedulingIntentExtractorPort,
  SchedulingExtractionOutcome,
} from '../ports/scheduling-extraction.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { CreateAppointmentToolHandler } from '../tools/create-appointment.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';

describe('DEMO-05.3 — Natural-Language Slot Selection Workflow (Mocked Graph + Services)', () => {
  const tz = 'America/La_Paz';
  const FIXED_NOW = new Date('2026-12-29T12:00:00.000Z');
  const fixedClock: Clock = {
    now: () => new Date(FIXED_NOW.getTime()),
    today: () => new Date(FIXED_NOW.getTime()),
    timezone: () => tz,
  };

  beforeEach(() => {
    jest.useFakeTimers({ advanceTimers: true });
    jest.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const trustedAuth: TrustedAiContext = {
    actorId: 'usr-reception-1',
    tenantId: 'tenant-1',
    roles: ['Receptionist'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.CLIENTS.READ,
      PERMISSIONS.USERS.READ,
    ],
    facilityId: null,
    authorizedFacilityIds: [],
  };

  function buildTestStack() {
    const checkAvailabilityMock = jest.fn(async ({ input }) => ({
      status: 'AVAILABLE' as const,
      totalFound: input.preferredTime24h ? 1 : 3,
      truncated: false,
      staleNotice: 'Point-in-time.',
      message: 'Slots available.',
      slots: input.preferredTime24h
        ? [
            {
              startTimeIso: '2026-12-29T14:00:00.000Z', // 10:00 America/La_Paz
              endTimeIso: '2026-12-29T15:00:00.000Z',
              timeZone: tz,
              localStartTime: '2026-12-29T10:00',
              therapistId: 'therapist-1',
              roomId: 'room-1',
              serviceType: AppointmentTypeEnum.TREATMENT,
            },
          ]
        : [
            {
              startTimeIso: '2026-12-29T13:00:00.000Z', // 09:00
              endTimeIso: '2026-12-29T14:00:00.000Z',
              timeZone: tz,
              localStartTime: '2026-12-29T09:00',
              therapistId: 'therapist-1',
              roomId: 'room-1',
              serviceType: AppointmentTypeEnum.TREATMENT,
            },
            {
              startTimeIso: '2026-12-29T14:00:00.000Z', // 10:00
              endTimeIso: '2026-12-29T15:00:00.000Z',
              timeZone: tz,
              localStartTime: '2026-12-29T10:00',
              therapistId: 'therapist-1',
              roomId: 'room-1',
              serviceType: AppointmentTypeEnum.TREATMENT,
            },
            {
              startTimeIso: '2026-12-29T19:00:00.000Z', // 15:00
              endTimeIso: '2026-12-29T20:00:00.000Z',
              timeZone: tz,
              localStartTime: '2026-12-29T15:00',
              therapistId: 'therapist-1',
              roomId: 'room-1',
              serviceType: AppointmentTypeEnum.TREATMENT,
            },
          ],
    }));

    const availabilityPort: ISchedulingAvailabilityPort = {
      checkAvailability: checkAvailabilityMock,
    };

    const createAppointmentMock = jest.fn(async () => ({
      isSuccess: true,
      getValue: () => ({
        id: 'appt-created-053',
        status: 'SCHEDULED',
        startTime: '2026-12-29T14:00:00.000Z',
        endTime: '2026-12-29T15:00:00.000Z',
        roomId: 'room-1',
      }),
      getError: () => '',
    }));

    const clientLookup = {
      searchClients: jest.fn(async () => ({
        items: [{ id: 'client-joan', fullName: 'Joan Peterson', status: 'ACTIVE' as const }],
        total: 1,
      })),
      getClientById: jest.fn(async () => ({
        id: 'client-joan',
        fullName: 'Joan Peterson',
        status: 'ACTIVE' as const,
      })),
    };

    const professionalLookup = {
      searchProfessionals: jest.fn(async () => ({
        items: [{ id: 'therapist-1', displayName: 'Therapist Demo', role: 'THERAPIST' }],
        total: 1,
      })),
      getProfessionalById: jest.fn(async () => ({
        id: 'therapist-1',
        displayName: 'Therapist Demo',
        role: 'THERAPIST',
      })),
    };

    const operationStore = new InMemorySchedulingBookingOperationStoreAdapter();
    const bookingService = new SchedulingBookingService(
      { execute: createAppointmentMock } as never,
      clientLookup,
      professionalLookup,
      fixedClock,
      operationStore,
    );

    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn(async ({ currentMessage }): Promise<SchedulingExtractionOutcome> => {
        if (/horarios|disponibilidad|viernes/i.test(currentMessage)) {
          const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
          return {
            extraction: {
              ...base,
              intentClassification: {
                intent: 'CHECK_AVAILABILITY',
                isClear: true,
                ambiguityReason: null,
              },
              entities: {
                ...base.entities,
                beneficiary: {
                  rawMention: 'Joan Peterson',
                  normalizedName: 'Joan Peterson',
                  status: 'PRESENT',
                  ambiguityNote: null,
                },
                assignedProfessional: {
                  rawMention: 'Therapist Demo',
                  normalizedName: 'Therapist Demo',
                  status: 'PRESENT',
                  ambiguityNote: null,
                },
                requestedDate: {
                  rawMention: '2026-12-29',
                  normalizedIsoDate: '2026-12-29',
                  status: 'PRESENT',
                  ambiguityNote: null,
                },
                serviceType: {
                  rawMention: 'tratamiento',
                  normalizedType: AppointmentTypeEnum.TREATMENT,
                  status: 'PRESENT',
                  ambiguityNote: null,
                },
              },
              metadata: {
                ...base.metadata,
                status: 'COMPLETE',
                missingFields: [],
              },
            },
            modelIdentifier: 'mock-extractor',
            promptVersion: '1',
            attempts: 1,
            durationMs: 5,
          };
        }

        const empty = createEmptySchedulingExtractionResult('UNKNOWN');
        return {
          extraction: empty,
          modelIdentifier: 'mock-extractor',
          promptVersion: '1',
          attempts: 1,
          durationMs: 5,
        };
      }),
    };

    const conversationRepo = {
      findById: async (tenantId: string, conversationId: string) => ({
        id: { value: conversationId },
        tenantId,
        userId: 'usr-reception-1',
        isArchived: () => false,
      }),
    } as never;

    const executionServiceRef: { current?: LangGraphExecutionService } = {};
    const executionPortProxy = {
      isEnabled: () => executionServiceRef.current!.isEnabled(),
      listRegisteredGraphIds: () => executionServiceRef.current!.listRegisteredGraphIds(),
      execute: (req: Parameters<LangGraphExecutionService['execute']>[0]) =>
        executionServiceRef.current!.execute(req),
      getState: (p: Parameters<LangGraphExecutionService['getState']>[0]) =>
        executionServiceRef.current!.getState(p),
    };
    const trustedContextService = new TrustedExecutionContextService(
      executionPortProxy as unknown as LangGraphExecutionService,
      conversationRepo,
    );

    const toolBoundary = new SchedulingToolBoundaryService(trustedContextService);
    const identityResolver = new SchedulingIdentityResolverService(toolBoundary);
    new SchedulingToolRegistryService(
      toolBoundary,
      new SearchClientsToolHandler(clientLookup),
      undefined,
      new SearchProfessionalsToolHandler(professionalLookup),
      undefined,
      undefined,
      new CheckAppointmentAvailabilityToolHandler(availabilityPort),
      new CreateAppointmentToolHandler(bookingService),
    );

    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      identityResolver,
      toolBoundary,
    );
    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphDefaultRecursionLimit: 25,
    } as never;
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const registry = new LangGraphRegistryService(checkpointer, [graph]);
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const tracing = new AiTracingService();
    const metrics = new AiMetricsService();
    executionServiceRef.current = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracing,
      metrics,
    );
    const continuityService = new SchedulingConversationContinuityService(
      executionServiceRef.current,
      trustedContextService,
      tracing,
      operationStore,
      metrics,
    );
    const turnRouter = new SchedulingTurnRouterService(continuityService);
    const classifier = new SchedulingRoutingClassifierService(extractor);

    return {
      turnRouter,
      classifier,
      checkAvailabilityMock,
      createAppointmentMock,
      extractor,
    };
  }

  function makeTurnCmd(prompt: string, turnId: string, schedulingAction?: unknown) {
    return {
      tenantId: trustedAuth.tenantId,
      conversationId: 'conv-nl-1',
      turnId,
      attemptId: `att-${turnId}`,
      attemptNumber: 1,
      userMessageId: `msg-${turnId}`,
      userPrompt: prompt,
      referenceInstantIso: FIXED_NOW.toISOString(),
      ...(schedulingAction ? { userMessageMetadata: { schedulingAction } } : {}),
      canonicalHistory: [],
      actorContext: {
        userId: trustedAuth.actorId,
        roles: trustedAuth.roles,
        permissions: trustedAuth.permissions,
      },
    };
  }

  it('completes NL availability -> invalid slot rejection -> NL ordinal selection -> proposal -> explicit confirmation without creating before confirmation', async () => {
    const { turnRouter, classifier, checkAvailabilityMock, createAppointmentMock } =
      buildTestStack();

    // 1. User requests availability
    const t1 = await turnRouter.executeSchedulingTurn(
      makeTurnCmd(
        '¿Qué horarios hay disponibles para Joan Peterson con Therapist Demo el 2026-12-29 para tratamiento?',
        't1',
      ),
    );
    expect(t1.outcome).toBe('SUCCESS');
    expect((t1.metadata['schedulingInteraction'] as { kind?: string })?.kind).toBe(
      'AVAILABILITY_SLOTS',
    );
    expect(checkAvailabilityMock).toHaveBeenCalledTimes(1);
    expect(createAppointmentMock).not.toHaveBeenCalled();

    // 2. Routing classifier routes NL slot selection to SCHEDULING, informational to NON_SCHEDULING, new availability to CHECK_AVAILABILITY
    const activeInfo = await turnRouter.inspectActiveWorkflow(makeTurnCmd('check', 't-inspect'));
    expect(activeInfo).toEqual({ hasActiveWorkflow: true, activePhase: 'COMPLETED' });

    const routeOrdinal = await classifier.classifyTurn({
      currentMessage: 'Me sirve el segundo horario.',
      hasActiveWorkflow: activeInfo.hasActiveWorkflow,
      activePhase: activeInfo.activePhase,
    });
    expect(routeOrdinal.category).toBe('SCHEDULING');
    expect(routeOrdinal.source).toBe('ACTIVE_WORKFLOW');

    const routeInformational = await classifier.classifyTurn({
      currentMessage: '¿Qué debo llevar a mi primera sesión?',
      hasActiveWorkflow: activeInfo.hasActiveWorkflow,
      activePhase: activeInfo.activePhase,
    });
    expect(routeInformational.category).toBe('NON_SCHEDULING');

    const routeNewAvail = await classifier.classifyTurn({
      currentMessage: '¿Qué horarios hay disponibles el viernes?',
      hasActiveWorkflow: activeInfo.hasActiveWorkflow,
      activePhase: activeInfo.activePhase,
    });
    expect(routeNewAvail.category).toBe('SCHEDULING');
    expect(routeNewAvail.intent).toBe('CHECK_AVAILABILITY');

    // 3. Invalid out-of-range ordinal does NOT re-run availability and does NOT create appointment
    const t2 = await turnRouter.executeSchedulingTurn(
      makeTurnCmd('Quiero el quinto horario.', 't2'),
    );
    expect(t2.outcome).toBe('SUCCESS');
    expect(t2.content).toContain('Solo hay 3 horario(s)');
    expect(checkAvailabilityMock).toHaveBeenCalledTimes(1);
    expect(createAppointmentMock).not.toHaveBeenCalled();

    // 4. Valid NL ordinal selection ("Me sirve el segundo horario.") advances to PROPOSAL_CONFIRMATION (10:00)
    const t3 = await turnRouter.executeSchedulingTurn(
      makeTurnCmd('Me sirve el segundo horario.', 't3'),
    );
    expect(t3.outcome).toBe('SUCCESS');
    const t3Int = t3.metadata['schedulingInteraction'] as {
      kind?: string;
      status?: string;
      details?: { slotLabel?: string };
    };
    expect(t3Int?.kind).toBe('PROPOSAL_CONFIRMATION');
    expect(t3Int?.status).toBe('AWAITING_CONFIRMATION');
    expect(t3Int?.details?.slotLabel).toContain('2026-12-29T14:00:00.000Z');
    // Booking MUST NOT execute on slot selection
    expect(createAppointmentMock).not.toHaveBeenCalled();

    // 5. Explicit confirmation creates the appointment
    const t4 = await turnRouter.executeSchedulingTurn(
      makeTurnCmd('Sí, confirmo la reserva.', 't4'),
    );
    expect(t4.outcome).toBe('SUCCESS');
    const t4Int = t4.metadata['schedulingInteraction'] as {
      kind?: string;
      outcome?: string;
      appointmentId?: string;
    };
    expect(t4Int?.kind).toBe('OPERATION_RESULT');
    expect(t4Int?.outcome).toBe('CREATED');
    expect(t4Int?.appointmentId).toBe('appt-created-053');
    expect(createAppointmentMock).toHaveBeenCalledTimes(1);
  });

  it('preserves click-based SELECT_SLOT structured action flow', async () => {
    const { turnRouter, createAppointmentMock } = buildTestStack();

    await turnRouter.executeSchedulingTurn(
      makeTurnCmd(
        '¿Qué horarios hay disponibles para Joan Peterson con Therapist Demo el 2026-12-29 para tratamiento?',
        'c1',
      ),
    );

    const c2 = await turnRouter.executeSchedulingTurn(
      makeTurnCmd('Selecciono el horario 10:00', 'c2', {
        actionType: 'SELECT_SLOT',
        slotId: 'room-1::2026-12-29T14:00:00.000Z',
        startTimeIso: '2026-12-29T14:00:00.000Z',
        endTimeIso: '2026-12-29T15:00:00.000Z',
        roomId: 'room-1',
      }),
    );

    expect(c2.outcome).toBe('SUCCESS');
    expect((c2.metadata['schedulingInteraction'] as { kind?: string })?.kind).toBe(
      'PROPOSAL_CONFIRMATION',
    );
    expect(createAppointmentMock).not.toHaveBeenCalled();
  });
});
