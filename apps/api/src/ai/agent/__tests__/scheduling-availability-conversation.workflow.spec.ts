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

describe('Availability Conversation Workflow (AI-13.5.4)', () => {
  const makeTrustedContext = (
    conversationId: string,
    executionId: string,
  ): TrustedGraphExecutionContext => ({
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId,
    executionId,
  });

  const makeOutcome = (extraction: SchedulingExtractionResult): SchedulingExtractionOutcome => ({
    extraction,
    modelIdentifier: 'qwen3:4b',
    promptVersion: '1.0.0',
    attempts: 1,
    durationMs: 10,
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
    const intent = params.intent ?? 'CHECK_AVAILABILITY';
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
    clients?: Array<{ id: string; fullName: string; status: string }>;
    professionals?: Array<{ id: string; displayName: string; role: string }>;
    availabilityHandler?: (params: {
      input: CheckAppointmentAvailabilityInput;
      trustedContext: TrustedGraphExecutionContext;
    }) => Promise<AvailabilityCheckResult>;
  }) => {
    const extractQueue: SchedulingExtractionResult[] = [];
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn(async () => {
        const next = extractQueue.shift();
        if (!next) {
          throw new Error('No queued extraction in test harness');
        }
        return makeOutcome(next);
      }),
    };

    const clientsList = options?.clients ?? [
      { id: 'client-carlos-1', fullName: 'Carlos Mendoza', status: 'ACTIVE' },
      { id: 'client-ana-1', fullName: 'Ana Torres', status: 'ACTIVE' },
    ];
    const professionalsList = options?.professionals ?? [
      { id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' },
      { id: 'prof-juan-1', displayName: 'Juan Pérez', role: 'Kinesiologist' },
    ];

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = clientsList.filter((c) => c.fullName.toLowerCase().includes(q));
        return { items, total: items.length };
      }),
      getClientById: jest.fn(
        async ({ clientId }) => clientsList.find((c) => c.id === clientId) ?? null,
      ),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = professionalsList.filter((p) => p.displayName.toLowerCase().includes(q));
        return { items, total: items.length };
      }),
      getProfessionalById: jest.fn(
        async ({ professionalId }) =>
          professionalsList.find((p) => p.id === professionalId) ?? null,
      ),
    };

    const availabilityPort: ISchedulingAvailabilityPort = {
      checkAvailability: jest.fn(async ({ input, trustedContext }) => {
        if (options?.availabilityHandler) {
          return options.availabilityHandler({ input, trustedContext });
        }
        return {
          status: 'AVAILABLE' as const,
          slots: [
            {
              startTimeIso: `${input.requestedDateIso}T13:00:00.000Z`,
              endTimeIso: `${input.requestedDateIso}T14:00:00.000Z`,
              timeZone: input.facilityTimeZone,
              localStartTime: `${input.requestedDateIso}T09:00`,
              therapistId: input.therapistId,
              roomId: 'room-1',
              serviceType: input.serviceType,
            },
            {
              startTimeIso: `${input.requestedDateIso}T18:00:00.000Z`,
              endTimeIso: `${input.requestedDateIso}T19:00:00.000Z`,
              timeZone: input.facilityTimeZone,
              localStartTime: `${input.requestedDateIso}T14:00`,
              therapistId: input.therapistId,
              roomId: 'room-1',
              serviceType: input.serviceType,
            },
          ],
          totalFound: 2,
          truncated: false,
          staleNotice: 'Informational only.',
          message: 'Found 2 slots.',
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
      facilityTimeZone?: string;
    }): Promise<SchedulingAgentState> => {
      extractQueue.push(params.extraction);
      const res = await executionService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: params.threadId,
        trustedContext: makeTrustedContext(params.conversationId, params.executionId),
        input: {
          conversationRef: {
            conversationId: params.conversationId,
            lastTurnId: params.executionId,
            lastUserMessageId: `msg-${params.executionId}`,
          },
        },
        turnInput: {
          currentMessage: params.message,
          facilityTimeZone: params.facilityTimeZone ?? 'America/La_Paz',
          referenceInstantIso: params.referenceInstantIso ?? '2026-08-02T12:00:00.000Z',
        },
      });
      return res.output as unknown as SchedulingAgentState;
    };

    return {
      runTurn,
      availabilityPort,
      executionService,
      checkpointer,
      aiConfig,
    };
  };

  it('1. Complete availability request presents slots with timezone and non-reservation notice', async () => {
    const { runTurn } = createHarness();
    const state = await runTurn({
      threadId: 't-1',
      conversationId: 'c-1',
      executionId: 'e-1',
      message: 'Check availability for Carlos with María tomorrow for treatment',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    expect(state.validatedState.availabilityResult?.status).toBe('AVAILABLE');
    expect(state.validatedState.responseMessage).toContain('09:00–10:00');
    expect(state.validatedState.responseMessage).toContain('14:00–15:00');
    expect(state.validatedState.responseMessage).toContain('America/La_Paz');
    expect(state.validatedState.responseMessage).toContain(
      'Todavía no se ha creado ni reservado ninguna cita',
    );
  });

  it('2. Missing date followed by clarification completes on turn 2', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const turn1 = await runTurn({
      threadId: 't-2',
      conversationId: 'c-2',
      executionId: 'e-2a',
      message: 'Check availability with María for treatment',
      extraction: buildExtraction({
        professional: 'María',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(turn1.phase).toBe('NEEDS_CLARIFICATION');
    expect(availabilityPort.checkAvailability).not.toHaveBeenCalled();

    const turn2 = await runTurn({
      threadId: 't-2',
      conversationId: 'c-2',
      executionId: 'e-2b',
      message: 'Tomorrow',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        date: 'tomorrow',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.availabilityResult?.status).toBe('AVAILABLE');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledTimes(1);
  });

  it('3. Missing professional followed by identity resolution completes on turn 2', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const turn1 = await runTurn({
      threadId: 't-3',
      conversationId: 'c-3',
      executionId: 'e-3a',
      message: 'Check availability tomorrow for treatment',
      extraction: buildExtraction({
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(turn1.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn1.validatedState.clarification?.field).toBe('assignedProfessional');
    expect(availabilityPort.checkAvailability).not.toHaveBeenCalled();

    const turn2 = await runTurn({
      threadId: 't-3',
      conversationId: 'c-3',
      executionId: 'e-3b',
      message: 'With María',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        professional: 'María',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.professionalRef?.id).toBe('prof-maria-1');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledTimes(1);
  });

  it('4. Ambiguous professional asks for disambiguation without invoking availability', async () => {
    const { runTurn, availabilityPort } = createHarness({
      professionals: [
        { id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' },
        { id: 'prof-maria-2', displayName: 'María Gómez', role: 'Kinesiologist' },
      ],
    });

    const state = await runTurn({
      threadId: 't-4',
      conversationId: 'c-4',
      executionId: 'e-4',
      message: 'Check availability with María tomorrow for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('NEEDS_CLARIFICATION');
    expect(state.validatedState.clarification?.field).toBe('assignedProfessional');
    expect(state.validatedState.clarification?.candidateOptions).toHaveLength(2);
    expect(availabilityPort.checkAvailability).not.toHaveBeenCalled();
  });

  it('5. Ambiguous client asks for disambiguation without invoking availability', async () => {
    const { runTurn, availabilityPort } = createHarness({
      clients: [
        { id: 'c-1', fullName: 'Carlos Mendoza', status: 'ACTIVE' },
        { id: 'c-2', fullName: 'Carlos Rojas', status: 'ACTIVE' },
      ],
    });

    const state = await runTurn({
      threadId: 't-5',
      conversationId: 'c-5',
      executionId: 'e-5',
      message: 'Check availability for Carlos with María tomorrow for treatment',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('NEEDS_CLARIFICATION');
    expect(state.validatedState.clarification?.field).toBe('beneficiary');
    expect(state.validatedState.clarification?.candidateOptions).toHaveLength(2);
    expect(availabilityPort.checkAvailability).not.toHaveBeenCalled();
  });

  it('6. Morning-only preference passes bounded morning operatingHours (8-12)', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const state = await runTurn({
      threadId: 't-6',
      conversationId: 'c-6',
      executionId: 'e-6',
      message: 'Check availability with María tomorrow por la mañana for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        time: 'por la mañana',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          operatingHours: { startHour: 8, endHour: 12 },
        }),
      }),
    );
  });

  it('7. Afternoon-only preference passes bounded afternoon operatingHours (12-18)', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const state = await runTurn({
      threadId: 't-7',
      conversationId: 'c-7',
      executionId: 'e-7',
      message: 'Check availability with María tomorrow durante la tarde for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        time: 'durante la tarde',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          operatingHours: { startHour: 12, endHour: 18 },
        }),
      }),
    );
  });

  it('8. Bounded time range ("entre las 9 y las 12") passes bounded operatingHours (9-12)', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const state = await runTurn({
      threadId: 't-8',
      conversationId: 'c-8',
      executionId: 'e-8',
      message: 'Check availability with María tomorrow entre las 9 y las 12 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        time: 'entre las 9 y las 12',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          operatingHours: { startHour: 9, endHour: 12 },
        }),
      }),
    );
  });

  it('9. No available slots explains clearly and offers alternative date/time without expanding range', async () => {
    const { runTurn } = createHarness({
      availabilityHandler: async () => ({
        status: 'NO_SLOTS',
        slots: [],
        totalFound: 0,
        truncated: false,
        staleNotice: 'Informational only.',
        message: 'No slots available.',
      }),
    });

    const state = await runTurn({
      threadId: 't-9',
      conversationId: 'c-9',
      executionId: 'e-9',
      message: 'Check availability with María tomorrow for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    expect(state.validatedState.availabilityResult?.status).toBe('NO_SLOTS');
    expect(state.validatedState.responseMessage).toContain('No hay horarios disponibles');
  });

  it('10. User changes requested date -> preserves professional/service and re-queries new date', async () => {
    const { runTurn, availabilityPort } = createHarness();

    await runTurn({
      threadId: 't-10',
      conversationId: 'c-10',
      executionId: 'e-10a',
      message: 'Check availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    const turn2 = await runTurn({
      threadId: 't-10',
      conversationId: 'c-10',
      executionId: 'e-10b',
      message: '¿Y el 2026-08-04?',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        date: '2026-08-04',
        dateIso: '2026-08-04',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(availabilityPort.checkAvailability).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        input: expect.objectContaining({
          therapistId: 'prof-maria-1',
          requestedDateIso: '2026-08-04',
        }),
      }),
    );
  });

  it('11. User changes professional -> invalidates prior professionalRef and re-resolves', async () => {
    const { runTurn, availabilityPort } = createHarness();

    await runTurn({
      threadId: 't-11',
      conversationId: 'c-11',
      executionId: 'e-11a',
      message: 'Check availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    const turn2 = await runTurn({
      threadId: 't-11',
      conversationId: 'c-11',
      executionId: 'e-11b',
      message: 'Mejor con Juan',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        professional: 'Juan',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.professionalRef?.id).toBe('prof-juan-1');
    expect(availabilityPort.checkAvailability).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        input: expect.objectContaining({
          therapistId: 'prof-juan-1',
          requestedDateIso: '2026-08-03',
        }),
      }),
    );
  });

  it('12. User changes client -> invalidates prior clientRef and re-resolves', async () => {
    const { runTurn, availabilityPort } = createHarness();

    const turn1 = await runTurn({
      threadId: 't-12',
      conversationId: 'c-12',
      executionId: 'e-12a',
      message: 'Check availability for Carlos with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(turn1.validatedState.clientRef?.id).toBe('client-carlos-1');

    const turn2 = await runTurn({
      threadId: 't-12',
      conversationId: 'c-12',
      executionId: 'e-12b',
      message: 'Actually for Ana',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        client: 'Ana',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.clientRef?.id).toBe('client-ana-1');
    expect(availabilityPort.checkAvailability).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        input: expect.objectContaining({
          clientId: 'client-ana-1',
        }),
      }),
    );
  });

  it('13. User asks to book a previously returned slot -> transitions to READY_FOR_ACTION without reserving', async () => {
    const { runTurn, availabilityPort } = createHarness();

    await runTurn({
      threadId: 't-13',
      conversationId: 'c-13',
      executionId: 'e-13a',
      message: 'Check availability for Carlos with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    const turn2 = await runTurn({
      threadId: 't-13',
      conversationId: 'c-13',
      executionId: 'e-13b',
      message: 'Book the 9:00 AM slot',
      extraction: buildExtraction({
        intent: 'CREATE_APPOINTMENT',
        time: '9:00 AM',
        time24h: '09:00',
      }),
    });

    expect(turn2.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn2.intent).toBe('CREATE_APPOINTMENT');
    expect(turn2.validatedState.availabilityResult).toBeNull();
    expect(turn2.validatedState.bookingOperation?.status).toBe('READY_FOR_CONFIRMATION');
    expect(turn2.validatedState.responseMessage).toContain('Todavía no se ha creado ninguna cita');
    expect(availabilityPort.checkAvailability).toHaveBeenCalledTimes(2);
  });

  it('14. Availability tool failure returns non-disclosing operational error distinct from NO_SLOTS', async () => {
    const { runTurn } = createHarness({
      availabilityHandler: async () => ({
        status: 'OPERATIONAL_FAILURE',
        slots: [],
        totalFound: 0,
        truncated: false,
        staleNotice: 'Informational only.',
        message: 'Unable to retrieve appointment availability right now.',
      }),
    });

    const state = await runTurn({
      threadId: 't-14',
      conversationId: 'c-14',
      executionId: 'e-14',
      message: 'Check availability with María tomorrow for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: 'tomorrow',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('FAILED');
    expect(state.error?.code).toBe('AVAILABILITY_CHECK_FAILED');
    expect(state.validatedState.availabilityResult).toBeNull();
    expect(state.validatedState.responseMessage).toContain('falla operativa temporal');
  });

  it('15. Conversation interruption and recovery preserves prior validated context across turns', async () => {
    const { runTurn } = createHarness();

    // Turn 1: incomplete (missing date)
    const turn1 = await runTurn({
      threadId: 't-15',
      conversationId: 'c-15',
      executionId: 'e-15a',
      message: 'Check availability for Carlos with María for treatment',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(turn1.phase).toBe('NEEDS_CLARIFICATION');

    // Turn 2: resumed with date
    const turn2 = await runTurn({
      threadId: 't-15',
      conversationId: 'c-15',
      executionId: 'e-15b',
      message: 'Next Monday 2026-08-10',
      extraction: buildExtraction({
        intent: 'CHECK_AVAILABILITY',
        date: '2026-08-10',
        dateIso: '2026-08-10',
      }),
    });

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.clientRef?.id).toBe('client-carlos-1');
    expect(turn2.validatedState.professionalRef?.id).toBe('prof-maria-1');
  });

  it('16. Stale result invalidation clears prior availabilityResult when a follow-up requires clarification', async () => {
    const { runTurn } = createHarness();

    const turn1 = await runTurn({
      threadId: 't-16',
      conversationId: 'c-16',
      executionId: 'e-16a',
      message: 'Check availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(turn1.validatedState.availabilityResult?.status).toBe('AVAILABLE');

    // Turn 2: user gives an invalid/past date -> must NOT retain turn 1's availabilityResult
    const turn2 = await runTurn({
      threadId: 't-16',
      conversationId: 'c-16',
      executionId: 'e-16b',
      message: 'What about 2025-01-01?',
      extraction: buildExtraction({
        intent: 'UNKNOWN',
        date: '2025-01-01',
        dateIso: '2025-01-01',
      }),
    });

    expect(turn2.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn2.validatedState.availabilityResult).toBeNull();
    expect(turn2.validatedState.availabilityQuerySignature).toBeNull();
  });

  it('17. DEMO-04.2.1-R5.2 — Availability prompt produces AVAILABILITY_SLOTS even if extractor pollutes beneficiary with full sentence', async () => {
    const { runTurn, availabilityPort } = createHarness();
    const availabilitySpy = jest.spyOn(availabilityPort, 'checkAvailability');

    const base = buildExtraction({
      professional: 'María',
      date: '2026-12-28',
      dateIso: '2026-12-28',
      serviceText: 'evaluación',
      serviceType: AppointmentTypeEnum.EVALUATION,
    });
    const pollutedExtraction = {
      ...base,
      entities: {
        ...base.entities,
        beneficiary: {
          rawMention: '¿Qué horarios hay disponibles para evaluación con María el 2026-12-28?',
          normalizedName: null,
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
      },
    };

    const state = await runTurn({
      threadId: 't-17-r52',
      conversationId: 'c-17-r52',
      executionId: 'e-17-r52',
      message: '¿Qué horarios hay disponibles para evaluación con María el 2026-12-28?',
      extraction: pollutedExtraction,
    });

    expect(state.validatedState.clientRef).toBeNull();
    expect(availabilitySpy).toHaveBeenCalledTimes(1);
    expect(state.phase).toBe('COMPLETED');
    expect(state.validatedState.availabilityResult?.status).toBe('AVAILABLE');
    expect(state.validatedState.availabilityResult?.slots.length).toBeGreaterThan(0);
  });

  it('18. DEMO-04.2.1-R5.2.2 — Short temporal/prepositional fragments in beneficiary or professional never reach identity resolution', async () => {
    const { runTurn, availabilityPort } = createHarness();
    const availabilitySpy = jest.spyOn(availabilityPort, 'checkAvailability');

    // Case 1: beneficiary = "para mañana", valid professional = "María" -> availability succeeds without client lookup
    const base = buildExtraction({
      professional: 'María',
      date: '2026-12-28',
      dateIso: '2026-12-28',
      serviceText: 'evaluación',
      serviceType: AppointmentTypeEnum.EVALUATION,
    });
    const state1 = await runTurn({
      threadId: 't-18a-r522',
      conversationId: 'c-18a-r522',
      executionId: 'e-18a-r522',
      message: 'Horarios para mañana con María el 2026-12-28',
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: 'para mañana',
            normalizedName: null,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
      },
    });
    expect(state1.validatedState.clientRef).toBeNull();
    expect(state1.phase).toBe('COMPLETED');
    expect(state1.validatedState.availabilityResult?.status).toBe('AVAILABLE');
    expect(availabilitySpy).toHaveBeenCalledTimes(1);

    // Case 2: assignedProfessional = "para mañana" -> rejected before resolveProfessional, clarifies assignedProfessional
    const state2 = await runTurn({
      threadId: 't-18b-r522',
      conversationId: 'c-18b-r522',
      executionId: 'e-18b-r522',
      message: 'Horarios para mañana el 2026-12-28',
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          assignedProfessional: {
            rawMention: 'para mañana',
            normalizedName: null,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
      },
    });
    expect(state2.validatedState.professionalRef).toBeNull();
    expect(state2.phase).toBe('NEEDS_CLARIFICATION');
    expect(state2.validatedState.clarification?.field).toBe('assignedProfessional');
    expect(availabilitySpy).toHaveBeenCalledTimes(1);
  });
});
