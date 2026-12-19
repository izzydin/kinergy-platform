import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  AvailabilityCheckResult,
  CheckAppointmentAvailabilityInput,
  CheckAppointmentAvailabilityToolHandler,
  ISchedulingAvailabilityPort,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingAgentState,
  SchedulingClarificationGraph,
  SchedulingEntityNormalizerService,
  SchedulingExtractionOutcome,
  SchedulingExtractionResult,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
  createEmptySchedulingExtractionResult,
} from '../index';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';

describe('Booking Validation & Confirmation Workflow (AI-13.6.3)', () => {
  const makeTrustedContext = (
    conversationId: string,
    executionId: string,
    overrides?: Partial<TrustedGraphExecutionContext>,
  ): TrustedGraphExecutionContext => ({
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    facilityId: 'facility-main',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId,
    executionId,
    ...overrides,
  });

  const makeOutcome = (extraction: SchedulingExtractionResult): SchedulingExtractionOutcome => ({
    extraction,
    modelIdentifier: 'qwen3:4b',
    promptVersion: '1.0.0',
    attempts: 1,
    durationMs: 12,
  });

  const buildExtraction = (params: {
    intent?: SchedulingExtractionResult['intentClassification']['intent'];
    client?: string;
    professional?: string;
    date?: string;
    dateIso?: string | null;
    time?: string;
    time24h?: string | null;
    serviceText?: string;
    serviceType?: AppointmentTypeEnum | null;
  }): SchedulingExtractionResult => {
    const intent = params.intent ?? 'CREATE_APPOINTMENT';
    const base = createEmptySchedulingExtractionResult(intent);
    return {
      ...base,
      intentClassification: {
        intent,
        isClear: intent !== 'UNKNOWN',
        ambiguityReason: null,
      },
      entities: {
        ...base.entities,
        beneficiary: params.client
          ? {
              rawMention: params.client,
              normalizedName: params.client,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.beneficiary,
        assignedProfessional: params.professional
          ? {
              rawMention: params.professional,
              normalizedName: params.professional,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.assignedProfessional,
        requestedDate: params.date
          ? {
              rawMention: params.date,
              normalizedIsoDate: params.dateIso ?? null,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.requestedDate,
        requestedTime: params.time
          ? {
              rawMention: params.time,
              normalizedTime24h: params.time24h ?? null,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.requestedTime,
        serviceType: params.serviceText
          ? {
              rawMention: params.serviceText,
              normalizedType: params.serviceType ?? null,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.serviceType,
      },
    };
  };

  const createHarness = (options?: {
    availabilityHandler?: (params: {
      input: CheckAppointmentAvailabilityInput;
    }) => Promise<AvailabilityCheckResult>;
  }) => {
    const extractQueue: SchedulingExtractionResult[] = [];
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn(async () => {
        const next = extractQueue.shift();
        if (!next) {
          throw new Error('No queued extraction');
        }
        return makeOutcome(next);
      }),
    };

    const clients = [{ id: 'client-carlos-1', fullName: 'Carlos Fernández', status: 'ACTIVE' }];
    const professionals = [
      { id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' },
    ];

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = clients.filter((c) => c.fullName.toLowerCase().includes(q));
        return { items, total: items.length };
      }),
      getClientById: jest.fn(async () => clients[0] ?? null),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = professionals.filter((p) => p.displayName.toLowerCase().includes(q));
        return { items, total: items.length };
      }),
      getProfessionalById: jest.fn(async () => professionals[0] ?? null),
    };

    const availabilityPort: ISchedulingAvailabilityPort = {
      checkAvailability: jest.fn(async ({ input }) => {
        if (options?.availabilityHandler) {
          return options.availabilityHandler({ input });
        }
        const hour = input.preferredTime24h === '11:00' ? '15:00:00.000Z' : '14:00:00.000Z';
        const endHour = input.preferredTime24h === '11:00' ? '16:00:00.000Z' : '15:00:00.000Z';
        const localHour = input.preferredTime24h === '11:00' ? '11:00' : '10:00';
        return {
          status: 'AVAILABLE' as const,
          slots: [
            {
              startTimeIso: `${input.requestedDateIso}T${hour}`,
              endTimeIso: `${input.requestedDateIso}T${endHour}`,
              timeZone: input.facilityTimeZone,
              localStartTime: `${input.requestedDateIso}T${localHour}`,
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

    const aiConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
    };
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer);
    const executionService = new LangGraphExecutionService(aiConfig, runtime, registry);
    const trustedCtxService = new TrustedExecutionContextService(executionService);
    const boundary = new SchedulingToolBoundaryService(trustedCtxService);

    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new CheckAppointmentAvailabilityToolHandler(availabilityPort));

    const identityResolver = new SchedulingIdentityResolverService(boundary);
    const normalizer = new SchedulingEntityNormalizerService();
    const graph = new SchedulingClarificationGraph(
      extractor,
      normalizer,
      identityResolver,
      boundary,
    );
    registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

    const runTurn = async (params: {
      threadId: string;
      conversationId: string;
      executionId: string;
      message: string;
      extraction: SchedulingExtractionResult;
      referenceInstantIso?: string;
      contextOverrides?: Partial<TrustedGraphExecutionContext>;
    }): Promise<SchedulingAgentState> => {
      extractQueue.push(params.extraction);
      const res = await executionService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: params.threadId,
        trustedContext: makeTrustedContext(
          params.conversationId,
          params.executionId,
          params.contextOverrides,
        ),
        input: {
          conversationRef: {
            conversationId: params.conversationId,
            lastTurnId: params.executionId,
            lastUserMessageId: `msg-${params.executionId}`,
          },
        },
        turnInput: {
          currentMessage: params.message,
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: params.referenceInstantIso ?? '2026-08-02T12:00:00.000Z',
        },
      });
      return res.output as unknown as SchedulingAgentState;
    };

    return { runTurn, availabilityPort };
  };

  it('revalidates availability, creates immutable proposal, and presents confirmation summary', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const state = await runTurn({
      threadId: 'tb-1',
      conversationId: 'cb-1',
      executionId: 'eb-1',
      message: 'Agendar cita para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        time24h: '10:00',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(availabilityPort.checkAvailability).toHaveBeenCalledTimes(1);
    expect(state.phase).toBe('AWAITING_CONFIRMATION');
    expect(state.validatedState.bookingOperation?.status).toBe('READY_FOR_CONFIRMATION');
    expect(state.validatedState.bookingOperation?.snapshot.clientId).toBe('client-carlos-1');
    expect(state.validatedState.bookingOperation?.snapshot.therapistId).toBe('prof-maria-1');
    expect(state.validatedState.responseMessage).toContain('Carlos Fernández');
    expect(state.validatedState.responseMessage).toContain('María López');
    expect(state.validatedState.responseMessage).toContain('10:00–11:00');
    expect(state.validatedState.responseMessage).toContain('¿Confirmas la creación de esta cita?');
  });

  it('asks targeted clarification when client, professional, service, or slot is missing', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const missingClient = await runTurn({
      threadId: 'tb-miss-c',
      conversationId: 'cb-miss-c',
      executionId: 'eb-miss-c',
      message: 'Agendar con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(missingClient.phase).toBe('NEEDS_CLARIFICATION');
    expect(missingClient.validatedState.bookingOperation).toBeNull();

    const missingService = await runTurn({
      threadId: 'tb-miss-s',
      conversationId: 'cb-miss-s',
      executionId: 'eb-miss-s',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
      }),
    });
    expect(missingService.phase).toBe('NEEDS_CLARIFICATION');
    expect(missingService.validatedState.clarification?.field).toBe('serviceType');
    expect(availabilityPort.checkAvailability).not.toHaveBeenCalled();

    const missingSlot = await runTurn({
      threadId: 'tb-miss-t',
      conversationId: 'cb-miss-t',
      executionId: 'eb-miss-t',
      message: 'Agendar para Carlos con María el 2026-08-03 para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(missingSlot.phase).toBe('NEEDS_CLARIFICATION');
    expect(missingSlot.validatedState.bookingOperation).toBeNull();
  });

  it('does not substitute another slot when requested time is unavailable; offers alternatives', async () => {
    const { runTurn, availabilityPort } = createHarness({
      availabilityHandler: async ({ input }) => {
        if (input.preferredTime24h === '10:00') {
          return {
            status: 'NO_SLOTS',
            slots: [],
            totalFound: 0,
            truncated: false,
            staleNotice: 'Informational only.',
            message: 'No slots at 10:00.',
          };
        }
        return {
          status: 'AVAILABLE',
          slots: [
            {
              startTimeIso: `${input.requestedDateIso}T15:00:00.000Z`,
              endTimeIso: `${input.requestedDateIso}T16:00:00.000Z`,
              timeZone: input.facilityTimeZone,
              localStartTime: `${input.requestedDateIso}T11:00`,
              therapistId: input.therapistId,
              roomId: 'room-kine-1',
              serviceType: input.serviceType,
            },
          ],
          totalFound: 1,
          truncated: false,
          staleNotice: 'Informational only.',
          message: '1 alternative.',
        };
      },
    });

    const state = await runTurn({
      threadId: 'tb-unavail',
      conversationId: 'cb-unavail',
      executionId: 'eb-unavail',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        time24h: '10:00',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(availabilityPort.checkAvailability).toHaveBeenCalledTimes(2);
    expect(state.phase).toBe('NEEDS_CLARIFICATION');
    expect(state.validatedState.bookingOperation).toBeNull();
    expect(state.validatedState.responseMessage).toContain('ya no está disponible');
    expect(state.validatedState.responseMessage).toContain('11:00–12:00');
  });

  it('handles explicit confirmation, ambiguous confirmation, and rejection across checkpointed turns', async () => {
    const { runTurn } = createHarness();

    const turn1 = await runTurn({
      threadId: 'tb-conf',
      conversationId: 'cb-conf',
      executionId: 'eb-conf-1',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(turn1.phase).toBe('AWAITING_CONFIRMATION');

    // Ambiguous response keeps AWAITING_CONFIRMATION
    const turn2 = await runTurn({
      threadId: 'tb-conf',
      conversationId: 'cb-conf',
      executionId: 'eb-conf-2',
      message: 'Creo que sí',
      extraction: buildExtraction({ intent: 'UNKNOWN' }),
    });
    expect(turn2.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn2.validatedState.bookingOperation?.status).toBe('READY_FOR_CONFIRMATION');

    // Explicit affirmative transitions to CONFIRMED (without creating appointment)
    const turn3 = await runTurn({
      threadId: 'tb-conf',
      conversationId: 'cb-conf',
      executionId: 'eb-conf-3',
      message: 'Sí, confirma.',
      extraction: buildExtraction({ intent: 'UNKNOWN' }),
    });
    expect(turn3.phase).toBe('READY_FOR_ACTION');
    expect(turn3.validatedState.bookingOperation?.status).toBe('CONFIRMED');
    expect(turn3.validatedState.bookingOperation?.operationId).toBe(
      turn1.validatedState.bookingOperation?.operationId,
    );

    // Separate thread rejection
    await runTurn({
      threadId: 'tb-rej',
      conversationId: 'cb-rej',
      executionId: 'eb-rej-1',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    const rejected = await runTurn({
      threadId: 'tb-rej',
      conversationId: 'cb-rej',
      executionId: 'eb-rej-2',
      message: 'No, cancelar',
      extraction: buildExtraction({ intent: 'UNKNOWN' }),
    });
    expect(rejected.phase).toBe('NEEDS_CLARIFICATION');
    expect(rejected.validatedState.bookingOperation?.status).toBe('REJECTED');
  });

  it('invalidates prior proposal when user modifies a material detail and rejects expired or unauthorized confirmation', async () => {
    const { runTurn } = createHarness();

    const turn1 = await runTurn({
      threadId: 'tb-mod',
      conversationId: 'cb-mod',
      executionId: 'eb-mod-1',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    const oldOpId = turn1.validatedState.bookingOperation?.operationId;

    // Modify time -> old proposal invalidated, new proposal generated
    const turn2 = await runTurn({
      threadId: 'tb-mod',
      conversationId: 'cb-mod',
      executionId: 'eb-mod-2',
      message: 'Mejor a las 11:00 AM',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        time: '11:00 AM',
        time24h: '11:00',
      }),
    });
    expect(turn2.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn2.validatedState.bookingOperation?.operationId).not.toBe(oldOpId);
    expect(turn2.validatedState.responseMessage).toContain('11:00–12:00');

    // Attempt to confirm after TTL expiration (15 minutes later) -> EXPIRED
    const expiredTurn = await runTurn({
      threadId: 'tb-mod',
      conversationId: 'cb-mod',
      executionId: 'eb-mod-3',
      message: 'Confirmo',
      extraction: buildExtraction({ intent: 'UNKNOWN' }),
      referenceInstantIso: '2026-08-02T12:15:00.000Z',
    });
    expect(expiredTurn.phase).toBe('NEEDS_CLARIFICATION');
    expect(expiredTurn.validatedState.bookingOperation?.status).toBe('EXPIRED');

    // Actor/authorization change on confirmation -> FAILED (TOOL_UNAUTHORIZED)
    await runTurn({
      threadId: 'tb-auth-chg',
      conversationId: 'cb-auth-chg',
      executionId: 'eb-auth-1',
      message: 'Agendar para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: '10:00 AM',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    const unauthConfirm = await runTurn({
      threadId: 'tb-auth-chg',
      conversationId: 'cb-auth-chg',
      executionId: 'eb-auth-2',
      message: 'Confirmo',
      extraction: buildExtraction({ intent: 'UNKNOWN' }),
      contextOverrides: { permissions: ['appointments.read'] },
    });
    expect(unauthConfirm.phase).toBe('FAILED');
    expect(unauthConfirm.error?.code).toBe('TOOL_UNAUTHORIZED');
  });
});
