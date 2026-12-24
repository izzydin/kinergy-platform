import { randomUUID } from 'crypto';
import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentType,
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
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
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

describe('R2.3 — RAGTurnPipelineAdapter Integration', () => {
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
    now: () => new Date('2026-12-18T12:00:00.000Z'),
    today: () => new Date('2026-12-18T12:00:00.000Z'),
    timezone: () => 'America/La_Paz',
  };

  async function buildHarness(params: {
    extractorFn: jest.Mock;
    ragExecuteFn?: jest.Mock;
    langgraphEnabled?: boolean;
  }) {
    const apptRepo = new InMemoryApptRepo();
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
    const operationStore = new InMemorySchedulingBookingOperationStoreAdapter();
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();

    const clients = [{ id: 'c-carlos', fullName: 'Carlos López', status: 'ACTIVE' as const }];
    const professionals = [{ id: 'p-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }];
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => ({ items: clients, total: 1 }),
      getClientById: async ({ clientId }) => clients.find((c) => c.id === clientId) ?? null,
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: async () => ({ items: professionals, total: 1 }),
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
      langgraphEnabled: params.langgraphEnabled ?? true,
      langgraphDefaultRecursionLimit: 25,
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
        answer: 'Respuesta clínica basada en evidencia.',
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

    const permissions = [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ];
    const makeCommand = (
      userPrompt: string,
      opts?: { convId?: string; metadata?: Record<string, unknown> },
    ): RAGTurnExecutionCommand => ({
      tenantId: 'tenant-r23',
      conversationId: opts?.convId ?? `conv-r23-${randomUUID()}`,
      turnId: `turn-${randomUUID()}`,
      userMessageId: `msg-${randomUUID()}`,
      userPrompt,
      userMessageMetadata: opts?.metadata,
      canonicalHistory: [],
      attemptId: `att-${randomUUID()}`,
      attemptNumber: 1,
      actorContext: { userId: 'staff-1', roles: ['Receptionist'], permissions },
    });

    return { adapter, apptRepo, ragExecuteFn, makeCommand };
  }

  function makeExtraction(
    intent:
      | 'CREATE_APPOINTMENT'
      | 'CHECK_AVAILABILITY'
      | 'RESCHEDULE_APPOINTMENT'
      | 'CANCEL_APPOINTMENT'
      | 'UNKNOWN',
    opts?: { isClear?: boolean; date?: string; time?: string; omitTime?: boolean },
  ) {
    const base = createEmptySchedulingExtractionResult(intent);
    if (intent === 'UNKNOWN') {
      return {
        extraction: {
          ...base,
          intentClassification: {
            intent: 'UNKNOWN' as const,
            isClear: opts?.isClear ?? true,
            ambiguityReason: opts?.isClear === false ? 'Ambiguous fragment' : null,
          },
          metadata: {
            ...base.metadata,
            status: (opts?.isClear === false ? 'AMBIGUOUS' : 'UNSUPPORTED') as
              'AMBIGUOUS' | 'UNSUPPORTED',
          },
        },
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 1,
      };
    }
    return {
      extraction: {
        ...base,
        intentClassification: {
          intent,
          isClear: opts?.isClear ?? true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'María',
            normalizedName: 'María',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: opts?.date ?? '2026-12-20',
            normalizedIsoDate: opts?.date ?? '2026-12-20',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedTime: opts?.omitTime
            ? base.entities.requestedTime
            : {
                rawMention: opts?.time ?? '10:00',
                normalizedTime24h: opts?.time ?? '10:00',
                status: 'PRESENT' as const,
                ambiguityNote: null,
              },
          serviceType: {
            rawMention: 'Kinesiología',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          ...(intent === 'CANCEL_APPOINTMENT'
            ? {
                reason: {
                  rawMention: 'Paciente reprograma',
                  normalizedReason: 'Paciente reprograma',
                  status: 'PRESENT' as const,
                  ambiguityNote: null,
                },
              }
            : {}),
        },
        metadata: { ...base.metadata, status: 'COMPLETE' as const },
      },
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 1,
    };
  }

  it('routes initial NL booking, availability, reschedule, and cancel requests to SchedulingTurnRouterService without invoking RAG or calling extractor twice', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'))
      .mockResolvedValueOnce(makeExtraction('CHECK_AVAILABILITY', { omitTime: true }))
      .mockResolvedValueOnce(
        makeExtraction('RESCHEDULE_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValueOnce(
        makeExtraction('CANCEL_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      );

    const { adapter, apptRepo, ragExecuteFn, makeCommand } = await buildHarness({
      extractorFn: extractorMock,
    });
    await apptRepo.save(
      Appointment.create({
        tenantId: 'tenant-r23',
        id: AppointmentId.create('appt-r23-1'),
        clientId: 'c-carlos',
        therapistId: 'p-maria',
        roomId: 'room-1',
        timeRange: TimeRange.create(
          new Date('2026-12-20T14:00:00.000Z'),
          new Date('2026-12-20T14:45:00.000Z'),
        ),
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
      }),
    );

    const bookRes = await adapter.executeTurn(
      makeCommand('Quiero sacar una cita para Carlos con María mañana a las 10'),
    );
    expect(bookRes.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'PROPOSAL_CONFIRMATION', operationType: 'BOOK' }),
    );

    const availRes = await adapter.executeTurn(
      makeCommand('¿Tienen disponibilidad con María el 2026-12-20?'),
    );
    expect(availRes.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'AVAILABILITY_SLOTS' }),
    );

    const reschedRes = await adapter.executeTurn(
      makeCommand('Quiero mover la cita de Carlos al 2026-12-21 a las 11:00'),
    );
    expect(reschedRes.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'PROPOSAL_CONFIRMATION', operationType: 'RESCHEDULE' }),
    );

    const cancelRes = await adapter.executeTurn(
      makeCommand('Cancela la cita de Carlos del 2026-12-21'),
    );
    expect(cancelRes.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'PROPOSAL_CONFIRMATION', operationType: 'CANCEL' }),
    );

    expect(ragExecuteFn).not.toHaveBeenCalled();
    expect(extractorMock).toHaveBeenCalledTimes(4);
  });

  it('preserves ordinary RAG path, handles ambiguous/error turns without fallback, and respects AI_LANGGRAPH_ENABLED=false', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('UNKNOWN', { isClear: true }))
      .mockResolvedValueOnce(makeExtraction('UNKNOWN', { isClear: false }))
      .mockRejectedValueOnce(new SchedulingExtractionException('EXTRACTION_TIMEOUT', 'Timeout'));

    const { adapter, ragExecuteFn, makeCommand } = await buildHarness({
      extractorFn: extractorMock,
    });

    // 1. Clinical RAG question -> RAG executes, scheduling does not
    const ragRes = await adapter.executeTurn(makeCommand('¿Qué es una contractura muscular?'));
    expect(ragRes.outcome).toBe('SUCCESS');
    expect(ragRes.isGrounded).toBe(true);
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    // 2. Ambiguous request without active context -> controlled clarification, no RAG/mutation
    const ambRes = await adapter.executeTurn(makeCommand('Mañana a las diez.'));
    expect(ambRes.outcome).toBe('SUCCESS');
    expect(ambRes.metadata['finishReason']).toBe('routing_clarification');
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    // 3. Classification failure -> controlled FAILED error, never silently falls back to RAG
    const failRes = await adapter.executeTurn(makeCommand('Quiero agendar una cita'));
    expect(failRes.outcome).toBe('FAILED');
    expect(failRes.errorCode).toBe('ROUTING_CLASSIFICATION_FAILED');
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    // 4. Invalid structured action -> fails closed, never falls through to RAG
    const badAction = await adapter.executeTurn(
      makeCommand('Sí, confirmo', {
        metadata: { schedulingAction: { actionType: 'CONFIRM_OPERATION', operationId: 999 } },
      }),
    );
    expect(badAction.outcome).toBe('FAILED');
    expect(badAction.errorCode).toBe('INVALID_SCHEDULING_ACTION');
    expect(ragExecuteFn).toHaveBeenCalledTimes(1);

    // 5. Feature flag disabled -> NL turns go directly to RAG without calling extractor
    const disabledHarness = await buildHarness({
      extractorFn: jest.fn(),
      langgraphEnabled: false,
    });
    const disabledRes = await disabledHarness.adapter.executeTurn(
      disabledHarness.makeCommand('Quiero sacar una cita para mañana.'),
    );
    expect(disabledRes.outcome).toBe('SUCCESS');
    expect(disabledHarness.ragExecuteFn).toHaveBeenCalledTimes(1);
  });
});
