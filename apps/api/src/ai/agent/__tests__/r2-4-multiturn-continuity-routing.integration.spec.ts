import { randomUUID } from 'crypto';
import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentTypeEnum,
  BookingIdempotencyPolicy,
  BookingWindowPolicy,
  BusinessCalendarService,
  CancelAppointmentHandler,
  CancellationPolicy,
  ConflictDetectionService,
  CreateAppointmentHandler,
  DefaultAppointmentDurationPolicy,
  FindAppointmentsByRangeHandler,
  GetAppointmentByIdHandler,
  IGenerateGroundedAnswerUseCase,
  RAGTurnExecutionCommand,
  RAGTurnExecutionResult,
  RescheduleAppointmentHandler,
  ReschedulePolicy,
  Room,
  RoomId,
  RoomRepository,
  SlotFinderEngine,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import { SchedulingClarificationGraph } from '../graphs/scheduling-clarification.graph';
import type { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import type {
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
} from '../ports/scheduling-identity-lookup.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingAppointmentDiscoveryService } from '../services/scheduling-appointment-discovery.service';
import { SchedulingAvailabilityService } from '../services/scheduling-availability.service';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import { CancelAppointmentToolHandler } from '../tools/cancel-appointment.tool';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { CreateAppointmentToolHandler } from '../tools/create-appointment.tool';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import { RescheduleAppointmentToolHandler } from '../tools/reschedule-appointment.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

class InMemoryApptRepo implements AppointmentRepository {
  public readonly store = new Map<string, Appointment>();
  async save(a: Appointment): Promise<void> {
    this.store.set(a.id.getValue(), a);
  }
  async findById(id: AppointmentId | string): Promise<Appointment | null> {
    return this.store.get(typeof id === 'string' ? id : id.getValue()) ?? null;
  }
  async findConflictingAppointments(): Promise<Appointment[]> {
    return [];
  }
  async findAppointmentsForTherapist(): Promise<Appointment[]> {
    return [];
  }
  async findAppointmentsForRoom(): Promise<Appointment[]> {
    return [];
  }
  async findAppointmentsForClient(): Promise<Appointment[]> {
    return [];
  }
  async findAppointmentsByRange(_range: TimeRange): Promise<Appointment[]> {
    return [...this.store.values()];
  }
}

class InMemoryRoomRepo implements RoomRepository {
  private readonly room = Room.create({ id: RoomId.create('room-1'), name: 'Box 1', capacity: 1 });
  async findById(id: RoomId | string): Promise<Room | null> {
    return (typeof id === 'string' ? id : id.getValue()) === 'room-1' ? this.room : null;
  }
  async findAll(): Promise<Room[]> {
    return [this.room];
  }
  async findAvailableRooms(): Promise<Room[]> {
    return [this.room];
  }
  async save(): Promise<void> {}
}

describe('R2.4 — Multi-Turn Continuity and Routing Safety', () => {
  beforeAll(() => {
    jest.useFakeTimers({
      now: new Date('2026-12-18T12:00:00.000Z'),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'performance',
      ],
    });
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  const fixedClock = {
    now: () => new Date(),
    today: () => new Date(),
    timezone: () => 'America/La_Paz',
  };

  function getInteraction(result: RAGTurnExecutionResult):
    | {
        kind?: string;
        operationType?: string;
        slots?: Array<{ slotId: string }>;
        candidates?: Array<{ id?: string; candidateId?: string }>;
        candidateOptions?: Array<{ id?: string; label?: string }>;
      }
    | undefined {
    return result.metadata['schedulingInteraction'] as
      | {
          kind?: string;
          operationType?: string;
          slots?: Array<{ slotId: string }>;
          candidates?: Array<{ id?: string; candidateId?: string }>;
          candidateOptions?: Array<{ id?: string; label?: string }>;
        }
      | undefined;
  }

  function makeExtraction(params: {
    intent:
      | 'CHECK_AVAILABILITY'
      | 'CREATE_APPOINTMENT'
      | 'RESCHEDULE_APPOINTMENT'
      | 'CANCEL_APPOINTMENT'
      | 'UNKNOWN';
    isClear?: boolean;
    status?: 'COMPLETE' | 'INCOMPLETE' | 'AMBIGUOUS' | 'UNSUPPORTED';
    ambiguityReason?: string | null;
    beneficiary?: string;
    professional?: string;
    date?: string;
    time?: string;
    serviceType?: string;
  }) {
    const base = createEmptySchedulingExtractionResult(params.intent);
    const hasEntities = Boolean(
      params.beneficiary || params.professional || params.date || params.time || params.serviceType,
    );
    return {
      extraction: {
        ...base,
        intentClassification: {
          intent: params.intent,
          isClear: params.isClear ?? true,
          ambiguityReason: params.ambiguityReason ?? null,
        },
        entities: {
          ...base.entities,
          ...(params.beneficiary
            ? {
                beneficiary: {
                  rawMention: params.beneficiary,
                  normalizedName: params.beneficiary,
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
          ...(params.professional
            ? {
                assignedProfessional: {
                  rawMention: params.professional,
                  normalizedName: params.professional,
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
          ...(params.date
            ? {
                requestedDate: {
                  rawMention: params.date,
                  normalizedIsoDate: params.date,
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
          ...(params.time
            ? {
                requestedTime: {
                  rawMention: params.time,
                  normalizedTime24h: params.time,
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
          ...(params.serviceType
            ? {
                serviceType: {
                  rawMention: params.serviceType,
                  normalizedType: AppointmentTypeEnum.FOLLOW_UP,
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
        },
        metadata: {
          ...base.metadata,
          status:
            params.status ??
            (params.isClear === false
              ? 'AMBIGUOUS'
              : hasEntities
                ? 'COMPLETE'
                : params.intent === 'UNKNOWN'
                  ? 'UNSUPPORTED'
                  : 'INCOMPLETE'),
        },
      },
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 1,
    };
  }

  async function buildHarness(params: {
    extractorFn: jest.Mock;
    ragExecuteFn?: jest.Mock;
    checkpointer?: InMemoryLangGraphCheckpointerAdapter;
    operationStore?: InMemorySchedulingBookingOperationStoreAdapter;
    apptRepo?: InMemoryApptRepo;
    clientMatches?: Array<{ id: string; fullName: string; status: 'ACTIVE' }>;
    onSearchClients?: () => Promise<void>;
  }) {
    const apptRepo = params.apptRepo ?? new InMemoryApptRepo();
    const roomRepo = new InMemoryRoomRepo();
    const scheduleRepo: TherapistScheduleRepository = {
      findByTherapistId: async (therapistId: string) =>
        TherapistSchedule.create({
          therapistId,
          workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
          timezone: 'America/La_Paz',
        }),
      save: async () => undefined,
    };
    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      apptRepo,
      scheduleRepo,
      roomRepo,
    );
    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const getById = new GetAppointmentByIdHandler(apptRepo);
    const findByRange = new FindAppointmentsByRangeHandler(apptRepo);
    const createHandler = new CreateAppointmentHandler(
      apptRepo,
      conflictService,
      new BookingWindowPolicy(),
      new DefaultAppointmentDurationPolicy(),
      new BookingIdempotencyPolicy(),
      fixedClock,
    );
    const rescheduleHandler = new RescheduleAppointmentHandler(
      apptRepo,
      conflictService,
      new ReschedulePolicy(),
      fixedClock,
    );
    const cancelHandler = new CancelAppointmentHandler(
      apptRepo,
      new CancellationPolicy(),
      fixedClock,
    );
    const operationStore =
      params.operationStore ?? new InMemorySchedulingBookingOperationStoreAdapter();
    const checkpointer = params.checkpointer ?? new InMemoryLangGraphCheckpointerAdapter();

    const clients = params.clientMatches ?? [
      { id: 'c-carlos', fullName: 'Carlos López', status: 'ACTIVE' as const },
    ];
    const professionals = [{ id: 'p-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }];
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => {
        if (params.onSearchClients) {
          await params.onSearchClients();
        }
        return { items: clients, total: clients.length };
      },
      getClientById: async ({ clientId }) => clients.find((c) => c.id === clientId) ?? null,
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: async () => ({ items: professionals, total: professionals.length }),
      getProfessionalById: async ({ professionalId }) =>
        professionals.find((p) => p.id === professionalId) ?? null,
    };
    const conversationRepo = {
      findById: async (tenantId: string, conversationId: string) => ({
        id: { value: conversationId },
        tenantId,
        userId: 'staff-1',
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
    const availabilityService = new SchedulingAvailabilityService(
      trustedContextService,
      slotFinder,
      fixedClock,
    );
    const bookingService = new SchedulingBookingService(
      createHandler,
      clientLookup,
      professionalLookup,
      fixedClock,
      operationStore,
      findByRange,
    );
    const modificationService = new SchedulingModificationExecutionService(
      rescheduleHandler,
      cancelHandler,
      getById,
      clientLookup,
      fixedClock,
      operationStore,
    );
    const discoveryService = new SchedulingAppointmentDiscoveryService(
      getById,
      findByRange,
      clientLookup,
      professionalLookup,
      fixedClock,
    );

    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    const identityResolver = new SchedulingIdentityResolverService(boundary);
    new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientLookup),
      undefined,
      new SearchProfessionalsToolHandler(professionalLookup),
      undefined,
      undefined,
      new CheckAppointmentAvailabilityToolHandler(availabilityService),
      new CreateAppointmentToolHandler(bookingService),
      new FindAppointmentsToolHandler(discoveryService),
      new RescheduleAppointmentToolHandler(modificationService),
      new CancelAppointmentToolHandler(modificationService),
    );

    const extractor: ISchedulingIntentExtractorPort = { extract: params.extractorFn };
    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      identityResolver,
      boundary,
    );
    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphExecutionTimeoutMs: 5000,
      langgraphRecursionLimit: 25,
    } as never;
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
    const routingClassifier = new SchedulingRoutingClassifierService(extractor);

    const ragExecuteFn =
      params.ragExecuteFn ??
      jest.fn().mockResolvedValue({
        answer: 'Una contractura es una contracción involuntaria y sostenida del músculo.',
        grounded: true,
        sources: [],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 5, finishReason: 'stop' },
      });
    const ragOrchestrator: IGenerateGroundedAnswerUseCase = { execute: ragExecuteFn };
    const adapter = new RAGTurnPipelineAdapter(
      ragOrchestrator,
      turnRouter,
      routingClassifier,
      metrics,
    );

    const defaultPermissions = [
      ...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []),
      PERMISSIONS.USERS.READ,
    ];
    const makeCommand = (
      userPrompt: string,
      opts?: {
        convId?: string;
        metadata?: Record<string, unknown>;
        userId?: string;
        permissions?: readonly string[];
        roles?: readonly string[];
      },
    ): RAGTurnExecutionCommand => ({
      tenantId: 'tenant-r24',
      conversationId: opts?.convId ?? `conv-r24-${randomUUID()}`,
      turnId: `turn-${randomUUID()}`,
      attemptId: `att-${randomUUID()}`,
      attemptNumber: 1,
      userMessageId: `msg-${randomUUID()}`,
      userPrompt,
      userMessageMetadata: opts?.metadata,
      canonicalHistory: [],
      actorContext: {
        userId: opts?.userId ?? 'staff-1',
        roles: opts?.roles ?? ['Receptionist'],
        permissions: opts?.permissions ?? defaultPermissions,
      },
    });

    return {
      adapter,
      apptRepo,
      checkpointer,
      operationStore,
      ragExecuteFn,
      makeCommand,
    };
  }

  it('completes a multi-turn NL booking flow with follow-ups, slot selection, and NL confirmation without duplicate extraction', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction({ intent: 'CREATE_APPOINTMENT' }))
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN', beneficiary: 'Carlos' }))
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }));

    const { adapter, apptRepo, ragExecuteFn, makeCommand } = await buildHarness({ extractorFn });
    const convId = `conv-r24-flow-${randomUUID()}`;

    const t1 = await adapter.executeTurn(makeCommand('Quiero agendar una cita.', { convId }));
    expect(t1.outcome).toBe('SUCCESS');
    expect(getInteraction(t1)?.kind).toBe('SCHEDULING_CLARIFICATION');
    expect(extractorFn).toHaveBeenCalledTimes(1);

    const t2 = await adapter.executeTurn(makeCommand('Carlos.', { convId }));
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)?.kind).toBe('SCHEDULING_CLARIFICATION');
    expect(extractorFn).toHaveBeenCalledTimes(2);

    const t3 = await adapter.executeTurn(
      makeCommand('Con María el 20 de diciembre a las 10 para kinesiología.', { convId }),
    );
    expect(t3.outcome).toBe('SUCCESS');
    const interaction3 = getInteraction(t3);
    expect(interaction3?.kind).toBe('PROPOSAL_CONFIRMATION');
    expect(extractorFn).toHaveBeenCalledTimes(3);

    // Turn 4: NL confirmation routes via ACTIVE_WORKFLOW
    const t4 = await adapter.executeTurn(makeCommand('Sí, confirmo la reserva.', { convId }));
    expect(t4.outcome).toBe('SUCCESS');
    expect(getInteraction(t4)?.kind).toBe('OPERATION_RESULT');
    expect(extractorFn).toHaveBeenCalledTimes(3);
    expect(ragExecuteFn).not.toHaveBeenCalled();
    expect(apptRepo.store.size).toBe(1);
  });

  it('routes unrelated clinical & informational RAG questions during active scheduling without corrupting pending state', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CREATE_APPOINTMENT', beneficiary: 'Carlos' }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }))
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }))
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }));

    const { adapter, ragExecuteFn, makeCommand } = await buildHarness({ extractorFn });
    const convId = `conv-r24-rag-interrupt-${randomUUID()}`;

    const t1 = await adapter.executeTurn(
      makeCommand('Quiero agendar una cita para Carlos.', { convId }),
    );
    expect(getInteraction(t1)?.kind).toBe('SCHEDULING_CLARIFICATION');

    const t2 = await adapter.executeTurn(
      makeCommand('Antes, ¿qué es una contractura?', { convId }),
    );
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)).toBeUndefined();
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    const t3 = await adapter.executeTurn(
      makeCommand('¿Cuánto dura normalmente una sesión?', { convId }),
    );
    expect(t3.outcome).toBe('SUCCESS');
    expect(getInteraction(t3)).toBeUndefined();
    expect(ragExecuteFn).toHaveBeenCalledTimes(2);

    // Return to scheduling: Carlos is still preserved in state, so Maria + date + time reaches proposal
    const t4 = await adapter.executeTurn(
      makeCommand('Con María el 20 de diciembre a las 10 para kinesiología.', { convId }),
    );
    expect(t4.outcome).toBe('SUCCESS');
    expect(getInteraction(t4)?.kind).toBe('PROPOSAL_CONFIRMATION');
  });

  it('handles candidate disambiguation follow-up via SELECT_CANDIDATE', async () => {
    const extractorFn = jest.fn().mockResolvedValueOnce(
      makeExtraction({
        intent: 'CREATE_APPOINTMENT',
        beneficiary: 'Carlos',
        professional: 'María',
        date: '2026-12-20',
        time: '10:00',
        serviceType: 'Kinesiología',
      }),
    );

    const { adapter, makeCommand } = await buildHarness({
      extractorFn,
      clientMatches: [
        { id: 'c-carlos-1', fullName: 'Carlos Mendoza', status: 'ACTIVE' },
        { id: 'c-carlos-2', fullName: 'Carlos Pérez', status: 'ACTIVE' },
      ],
    });
    const convId = `conv-r24-cand-${randomUUID()}`;

    const t1 = await adapter.executeTurn(
      makeCommand('Agenda cita para Carlos con María el 20 de diciembre a las 10.', { convId }),
    );
    const interaction1 = getInteraction(t1);
    expect(interaction1?.kind).toBe('IDENTITY_DISAMBIGUATION');
    const candidateId =
      interaction1?.kind === 'IDENTITY_DISAMBIGUATION'
        ? interaction1.candidates?.[1]?.id
        : interaction1?.candidateOptions?.[1]?.id;
    expect(candidateId).toBe('c-carlos-2');

    const t2 = await adapter.executeTurn(
      makeCommand('Prefiero el segundo.', {
        convId,
        metadata: {
          schedulingAction: {
            actionType: 'SELECT_CANDIDATE',
            entityRole: 'CLIENT',
            candidateId,
          },
        },
      }),
    );
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)?.kind).toBe('PROPOSAL_CONFIRMATION');
  });

  it('applies corrections after a proposal without executing or creating a second workflow', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'CREATE_APPOINTMENT',
          beneficiary: 'Carlos',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      )
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          date: '2026-12-22',
        }),
      );

    const { adapter, apptRepo, makeCommand } = await buildHarness({ extractorFn });
    const convId = `conv-r24-corr-${randomUUID()}`;

    const t1 = await adapter.executeTurn(
      makeCommand('Agenda cita para Carlos con María el 20 de diciembre a las 10.', { convId }),
    );
    expect(getInteraction(t1)?.kind).toBe('PROPOSAL_CONFIRMATION');

    // Correction: "No, mejor el 22 de diciembre."
    const t2 = await adapter.executeTurn(makeCommand('No, mejor el 22 de diciembre.', { convId }));
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)?.kind).not.toBe('OPERATION_RESULT');
    expect(apptRepo.store.size).toBe(0);
  });

  it('handles explicit context switch from booking to cancellation without merging workflows', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CREATE_APPOINTMENT', beneficiary: 'Carlos' }),
      )
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CANCEL_APPOINTMENT', beneficiary: 'Carlos' }),
      );

    const { adapter, makeCommand } = await buildHarness({ extractorFn });
    const convId = `conv-r24-switch-${randomUUID()}`;

    const t1 = await adapter.executeTurn(
      makeCommand('Quiero agendar una cita para Carlos.', { convId }),
    );
    expect(getInteraction(t1)?.kind).toBe('SCHEDULING_CLARIFICATION');

    const t2 = await adapter.executeTurn(
      makeCommand('Mejor quiero cancelar la cita de Carlos.', { convId }),
    );
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)).toBeDefined();
  });

  it('handles ambiguous standalone messages safely without starting mutations', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          isClear: false,
          status: 'AMBIGUOUS',
          ambiguityReason: 'Indica qué acción de agendamiento deseas realizar para mañana.',
          date: '2026-12-19',
        }),
      )
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          isClear: false,
          status: 'AMBIGUOUS',
          ambiguityReason: '¿Deseas reservar, reprogramar o cancelar una cita?',
        }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN', isClear: true }));

    const { adapter, apptRepo, ragExecuteFn, makeCommand } = await buildHarness({ extractorFn });

    const r1 = await adapter.executeTurn(makeCommand('Mañana.'));
    expect(r1.outcome).toBe('SUCCESS');
    expect(r1.metadata.finishReason).toBe('routing_clarification');

    const r2 = await adapter.executeTurn(makeCommand('Necesito ayuda con mi cita.'));
    expect(r2.outcome).toBe('SUCCESS');
    expect(r2.metadata.finishReason).toBe('routing_clarification');

    const r3 = await adapter.executeTurn(makeCommand('Sí.'));
    expect(r3.outcome).toBe('SUCCESS');
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);
    expect(apptRepo.store.size).toBe(0);
  });

  it('supports conversation resume after simulated process restart and rejects stale/foreign/revoked access', async () => {
    const sharedCheckpointer = new InMemoryLangGraphCheckpointerAdapter();
    const sharedOperationStore = new InMemorySchedulingBookingOperationStoreAdapter();
    const extractor1 = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CREATE_APPOINTMENT', beneficiary: 'Carlos' }),
      );
    const h1 = await buildHarness({
      extractorFn: extractor1,
      checkpointer: sharedCheckpointer,
      operationStore: sharedOperationStore,
    });
    const convId = `conv-r24-restart-${randomUUID()}`;

    await h1.adapter.executeTurn(
      h1.makeCommand('Quiero agendar una cita para Carlos.', { convId }),
    );

    // Simulate process restart with new adapter/registry sharing the same checkpointer & store
    const extractor2 = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }))
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'CREATE_APPOINTMENT',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      )
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN' }));
    const h2 = await buildHarness({
      extractorFn: extractor2,
      checkpointer: sharedCheckpointer,
      operationStore: sharedOperationStore,
    });

    // Foreign actor cannot use staff-1's conversation
    const foreignRag = await h2.adapter.executeTurn(
      h2.makeCommand('¿Qué es una contractura?', { convId, userId: 'staff-other' }),
    );
    expect(foreignRag.outcome).toBe('FAILED');
    expect(foreignRag.errorCode).toBe('ROUTING_INSPECTION_FAILED');

    // Revoked scheduling permissions: RAG still works, scheduling turn fails closed
    const revokedRag = await h2.adapter.executeTurn(
      h2.makeCommand('¿Qué es una contractura?', { convId, permissions: [] }),
    );
    expect(revokedRag.outcome).toBe('SUCCESS');
    expect(h2.ragExecuteFn).toHaveBeenCalledTimes(1);

    const revokedSched = await h2.adapter.executeTurn(
      h2.makeCommand('Quiero agendar una cita con María el 20 de diciembre a las 10.', {
        convId,
        permissions: [],
      }),
    );
    expect(revokedSched.outcome).toBe('FAILED');
    expect(revokedSched.errorCode).toBe('UNAUTHORIZED');

    // Authorized original actor resumes seamlessly after restart
    const resumed = await h2.adapter.executeTurn(
      h2.makeCommand('Con María el 20 de diciembre a las 10.', { convId }),
    );
    expect(resumed.outcome).toBe('SUCCESS');
    expect(getInteraction(resumed)?.kind).toBe('PROPOSAL_CONFIRMATION');
  });

  it('ignores corrupted/incompatible checkpoints during routing inspection so RAG is not blocked', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const extractorFn = jest.fn().mockResolvedValue(makeExtraction({ intent: 'UNKNOWN' }));
    const { adapter, ragExecuteFn, makeCommand } = await buildHarness({
      extractorFn,
      checkpointer,
    });
    const convId = `conv-r24-corrupt-${randomUUID()}`;

    await checkpointer.getCheckpointer().put(
      { configurable: { thread_id: `tenant-r24::${convId}` } },
      {
        v: 1,
        id: 'ckpt-corrupt',
        ts: new Date().toISOString(),
        channel_values: { corrupted: true },
        channel_versions: {},
        versions_seen: {},
      },
      { source: 'update', step: 1, parents: {} },
      {},
    );

    const result = await adapter.executeTurn(makeCommand('¿Qué es una contractura?', { convId }));
    expect(result.outcome).toBe('SUCCESS');
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);
  });

  it('rejects concurrent scheduling turns on the same conversation without corrupting state', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let gatedOnce = false;
    const extractorFn = jest.fn().mockResolvedValue(
      makeExtraction({
        intent: 'CREATE_APPOINTMENT',
        beneficiary: 'Carlos',
        professional: 'María',
        date: '2026-12-20',
        time: '10:00',
        serviceType: 'Kinesiología',
      }),
    );

    const { adapter, makeCommand } = await buildHarness({
      extractorFn,
      onSearchClients: async () => {
        if (!gatedOnce) {
          gatedOnce = true;
          await gate;
        }
      },
    });
    const convId = `conv-r24-concurrent-${randomUUID()}`;

    const p1 = adapter.executeTurn(makeCommand('Quiero agendar una cita para Carlos.', { convId }));
    await new Promise((r) => setTimeout(r, 25));
    const p2 = adapter.executeTurn(makeCommand('Quiero agendar una cita para Carlos.', { convId }));
    await new Promise((r) => setTimeout(r, 15));
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.outcome, r2.outcome]).toContain('SUCCESS');
    expect([r1.errorCode, r2.errorCode]).toContain('GRAPH_THREAD_BUSY');
  });

  it('DEMO-04.2.1-R5.3.1 — preserves exact scheduling checkpoint across repeated informational interruptions (with incidental entities) and RAG failures', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CREATE_APPOINTMENT', beneficiary: 'Carlos' }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN', serviceType: 'Kinesiología' }))
      .mockResolvedValueOnce(
        makeExtraction({ intent: 'CANCEL_APPOINTMENT', serviceType: 'Kinesiología' }),
      )
      .mockResolvedValueOnce(makeExtraction({ intent: 'UNKNOWN', serviceType: 'Kinesiología' }))
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'UNKNOWN',
          professional: 'María',
          date: '2026-12-20',
          time: '10:00',
          serviceType: 'Kinesiología',
        }),
      );

    const { adapter, ragExecuteFn, checkpointer, makeCommand } = await buildHarness({
      extractorFn,
    });
    const convId = `conv-r531-interrupt-${randomUUID()}`;

    // 1. Start scheduling workflow (NEEDS_CLARIFICATION for Carlos)
    const t1 = await adapter.executeTurn(
      makeCommand('Quiero agendar una cita para Carlos.', { convId }),
    );
    expect(getInteraction(t1)?.kind).toBe('SCHEDULING_CLARIFICATION');

    const cpBefore = await checkpointer
      .getCheckpointer()
      .getTuple({ configurable: { thread_id: convId } });
    expect(cpBefore).toBeDefined();

    // 2. First informational interruption (with incidental serviceType) -> RAG
    const t2 = await adapter.executeTurn(
      makeCommand(
        '¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?',
        { convId },
      ),
    );
    expect(t2.outcome).toBe('SUCCESS');
    expect(getInteraction(t2)).toBeUndefined();
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    // 3. Second informational policy interruption (misclassified as CANCEL_APPOINTMENT) -> RAG
    const t3 = await adapter.executeTurn(
      makeCommand(
        '¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?',
        { convId },
      ),
    );
    expect(t3.outcome).toBe('SUCCESS');
    expect(getInteraction(t3)).toBeUndefined();
    expect(ragExecuteFn).toHaveBeenCalledTimes(2);

    // 4. RAG failure during active workflow preserves checkpoint untouched
    ragExecuteFn.mockRejectedValueOnce(new Error('Ollama temporary failure'));
    const t4 = await adapter.executeTurn(
      makeCommand('¿Qué debo llevar para mi primera sesión de kinesiología?', { convId }),
    );
    expect(t4.outcome).toBe('FAILED');
    expect(ragExecuteFn).toHaveBeenCalledTimes(3);

    const cpAfterInterruptions = await checkpointer
      .getCheckpointer()
      .getTuple({ configurable: { thread_id: convId } });
    expect(cpAfterInterruptions?.checkpoint.id).toBe(cpBefore?.checkpoint.id);
    expect(cpAfterInterruptions?.checkpoint.channel_values).toEqual(
      cpBefore?.checkpoint.channel_values,
    );

    // 5. Resume scheduling workflow cleanly
    const t5 = await adapter.executeTurn(
      makeCommand('Con María el 20 de diciembre a las 10 para kinesiología.', { convId }),
    );
    expect(t5.outcome).toBe('SUCCESS');
    expect(getInteraction(t5)?.kind).toBe('PROPOSAL_CONFIRMATION');
  });
});
