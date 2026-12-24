import { randomUUID } from 'crypto';
import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentStatus,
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
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiConversationResponseMapper } from '../../conversation/mappers/ai-conversation-response.mapper';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  type SchedulingExtractionResult,
  createEmptySchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import type { SchedulingIntent } from '../contracts/scheduling-intent.taxonomy';
import {
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingClarificationGraph,
} from '../graphs/scheduling-clarification.graph';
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
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { CancelAppointmentToolHandler } from '../tools/cancel-appointment.tool';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { CreateAppointmentToolHandler } from '../tools/create-appointment.tool';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import { RescheduleAppointmentToolHandler } from '../tools/reschedule-appointment.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

class InMemoryAppointmentRepo implements AppointmentRepository {
  public readonly store = new Map<string, Appointment>();

  async save(appointment: Appointment): Promise<void> {
    this.store.set(appointment.id.getValue(), appointment);
  }

  async findById(id: AppointmentId | string): Promise<Appointment | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return this.store.get(key) ?? null;
  }

  async findConflictingAppointments(
    therapistId: string,
    roomId: string,
    clientId: string,
    range: TimeRange,
    excludeAppointmentId?: string,
  ): Promise<Appointment[]> {
    return [...this.store.values()].filter(
      (a) =>
        a.id.getValue() !== excludeAppointmentId &&
        a.status !== AppointmentStatus.CANCELLED &&
        (a.therapistId === therapistId || a.roomId === roomId || a.clientId === clientId) &&
        a.timeRange.overlaps(range),
    );
  }

  async findAppointmentsForTherapist(
    therapistId: string,
    range: TimeRange,
  ): Promise<Appointment[]> {
    return [...this.store.values()].filter(
      (a) =>
        a.therapistId === therapistId &&
        a.status !== AppointmentStatus.CANCELLED &&
        a.timeRange.overlaps(range),
    );
  }

  async findAppointmentsForRoom(roomId: string, range: TimeRange): Promise<Appointment[]> {
    return [...this.store.values()].filter(
      (a) =>
        a.roomId === roomId &&
        a.status !== AppointmentStatus.CANCELLED &&
        a.timeRange.overlaps(range),
    );
  }

  async findAppointmentsForClient(clientId: string, range: TimeRange): Promise<Appointment[]> {
    return [...this.store.values()].filter(
      (a) =>
        a.clientId === clientId &&
        a.status !== AppointmentStatus.CANCELLED &&
        a.timeRange.overlaps(range),
    );
  }

  async findAppointmentsByRange(range: TimeRange): Promise<Appointment[]> {
    return [...this.store.values()].filter((a) => a.timeRange.overlaps(range));
  }
}

class InMemoryRoomRepo implements RoomRepository {
  private readonly rooms = new Map<string, Room>();
  async findById(id: RoomId | string): Promise<Room | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return this.rooms.get(key) ?? null;
  }
  async findAll(): Promise<Room[]> {
    return [...this.rooms.values()];
  }
  async findAvailableRooms(): Promise<Room[]> {
    return [...this.rooms.values()];
  }
  async save(room: Room): Promise<void> {
    this.rooms.set(room.id.getValue(), room);
  }
}

function makeTrustedAuth(role: 'Receptionist' | 'Guest', actorId = 'staff-1'): TrustedAiContext {
  const permissions =
    role === 'Guest'
      ? [PERMISSIONS.CLIENTS.READ, PERMISSIONS.APPOINTMENTS.READ]
      : [...(SYSTEM_ROLE_PERMISSIONS[role] ?? []), PERMISSIONS.USERS.READ];
  return {
    actorId,
    tenantId: 'tenant-11-2',
    facilityId: 'fac-11-2',
    authorizedFacilityIds: ['fac-11-2'],
    roles: [role],
    permissions,
  };
}

function makeExtraction(
  intent: SchedulingIntent,
  entities?: Partial<SchedulingExtractionResult['entities']>,
) {
  const base = createEmptySchedulingExtractionResult();
  return {
    extraction: {
      ...base,
      intentClassification: {
        intent,
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        ...base.entities,
        ...entities,
      },
      metadata: {
        ...base.metadata,
        status: 'COMPLETE' as const,
      },
    },
    modelIdentifier: 'qwen3:4b',
    promptVersion: '1',
    attempts: 1,
    durationMs: 5,
  };
}

describe('AI-13.11.2 — Comprehensive Workflow Validation (Real Graph + Real Domain Handlers)', () => {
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

  async function buildRealStack(extractorFn: jest.Mock) {
    const apptRepo = new InMemoryAppointmentRepo();
    const roomRepo = new InMemoryRoomRepo();
    await roomRepo.save(Room.create({ id: RoomId.create('room-1'), name: 'Box 1', capacity: 1 }));

    const scheduleRepo: TherapistScheduleRepository = {
      findByTherapistId: async (therapistId: string) =>
        TherapistSchedule.create({
          therapistId,
          workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
          timezone: 'America/La_Paz',
        }),
      save: async () => undefined,
    };

    const calendar = new BusinessCalendarService();
    const conflictService = new ConflictDetectionService(
      calendar,
      apptRepo,
      scheduleRepo,
      roomRepo,
    );
    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const getByIdHandler = new GetAppointmentByIdHandler(apptRepo);
    const findByRangeHandler = new FindAppointmentsByRangeHandler(apptRepo);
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

    const clients = [
      { id: 'client-carlos-lopez', fullName: 'Carlos López', status: 'ACTIVE' as const },
      { id: 'client-carlos-mendez', fullName: 'Carlos Méndez', status: 'ACTIVE' as const },
    ];

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = clients.filter((c) => c.fullName.toLowerCase().includes(q));
        return { items, total: items.length };
      }),
      getClientById: jest.fn(async ({ clientId }) => {
        return clients.find((c) => c.id === clientId) ?? null;
      }),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async ({ query }) => {
        const q = query.trim().toLowerCase();
        if ('maría pérez'.includes(q) || q.includes('maría') || q.includes('maria')) {
          return {
            items: [{ id: 'prof-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      }),
      getProfessionalById: jest.fn(async ({ professionalId }) =>
        professionalId === 'prof-maria'
          ? { id: 'prof-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }
          : null,
      ),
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
      findByRangeHandler,
    );
    const modificationService = new SchedulingModificationExecutionService(
      rescheduleHandler,
      cancelHandler,
      getByIdHandler,
      clientLookup,
      fixedClock,
      operationStore,
    );
    const discoveryService = new SchedulingAppointmentDiscoveryService(
      getByIdHandler,
      findByRangeHandler,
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
    const extractor: ISchedulingIntentExtractorPort = { extract: extractorFn };

    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      identityResolver,
      boundary,
    );

    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphDefaultRecursionLimit: 25,
    } as never;
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const registry = new LangGraphRegistryService(checkpointer, [graph]);
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      new AiTracingService(),
      new AiMetricsService(),
    );
    executionServiceRef.current = executionService;
    const continuityService = new SchedulingConversationContinuityService(
      executionService,
      trustedContextService,
      new AiTracingService(),
      operationStore,
      new AiMetricsService(),
    );

    return { apptRepo, continuityService };
  }

  it('completes a full multi-turn booking workflow with ambiguous client disambiguation and persists the appointment', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction('CREATE_APPOINTMENT', {
          beneficiary: {
            rawMention: 'Carlos',
            normalizedName: 'Carlos',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'María',
            normalizedName: 'María',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: '2026-12-20',
            normalizedIsoDate: '2026-12-20',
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
            rawMention: 'Kinesiología',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        makeExtraction('CREATE_APPOINTMENT', {
          beneficiary: {
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        }),
      )
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'));

    const { apptRepo, continuityService } = await buildRealStack(extractorMock);
    const auth = makeTrustedAuth('Receptionist');
    const convId = `conv-book-${randomUUID()}`;

    const t1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't1',
      userMessageId: 'u1',
      executionId: 'e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos con María el 2026-12-20 a las 10:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(t1.executionResult.output?.validatedState.clarification?.field).toBe('beneficiary');
    expect(apptRepo.store.size).toBe(0);

    const t2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      executionId: 'e2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Carlos López',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(t2.executionResult.output?.validatedState.bookingOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );
    expect(apptRepo.store.size).toBe(0);

    const t3 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't3',
      userMessageId: 'u3',
      executionId: 'e3',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(t3.executionResult.output?.validatedState.bookingOperation?.status).toBe('SUCCEEDED');
    expect(apptRepo.store.size).toBe(1);
    const saved = [...apptRepo.store.values()][0]!;
    expect(saved.clientId).toBe('client-carlos-lopez');
    expect(saved.therapistId).toBe('prof-maria');
    expect(saved.status).toBe(AppointmentStatus.SCHEDULED);
  });

  it('rejects a booking proposal without creating any appointment', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction('CREATE_APPOINTMENT', {
          beneficiary: {
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'María',
            normalizedName: 'María',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: '2026-12-20',
            normalizedIsoDate: '2026-12-20',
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
            rawMention: 'Kinesiología',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        }),
      )
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'));

    const { apptRepo, continuityService } = await buildRealStack(extractorMock);
    const auth = makeTrustedAuth('Receptionist');
    const convId = `conv-reject-${randomUUID()}`;

    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't1',
      userMessageId: 'u1',
      executionId: 'e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos López con María el 2026-12-20 a las 10:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    const t2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      executionId: 'e2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'No, cancelar',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    expect(t2.executionResult.output?.validatedState.bookingOperation?.status).toBe('REJECTED');
    expect(apptRepo.store.size).toBe(0);
  });

  it('completes rescheduling and cancellation through the real domain handlers and preserves persistence invariants', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction('RESCHEDULE_APPOINTMENT', {
          beneficiary: {
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: '2026-12-21',
            normalizedIsoDate: '2026-12-21',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedTime: {
            rawMention: '15:00',
            normalizedTime24h: '15:00',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        }),
      )
      .mockResolvedValueOnce(makeExtraction('RESCHEDULE_APPOINTMENT'))
      .mockResolvedValueOnce(
        makeExtraction('CANCEL_APPOINTMENT', {
          beneficiary: {
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          reason: {
            rawMention: 'Paciente reprogramará luego',
            status: 'PRESENT',
          },
        }),
      )
      .mockResolvedValueOnce(makeExtraction('CANCEL_APPOINTMENT'));

    const { apptRepo, continuityService } = await buildRealStack(extractorMock);
    const auth = makeTrustedAuth('Receptionist');

    const apptId = AppointmentId.create(randomUUID());
    const seeded = Appointment.create(
      {
        tenantId: 'tenant-11-2',
        id: apptId,
        clientId: 'client-carlos-lopez',
        therapistId: 'prof-maria',
        roomId: 'room-1',
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
        timeRange: TimeRange.create(
          new Date('2026-12-20T14:00:00.000Z'),
          new Date('2026-12-20T15:00:00.000Z'),
        ),
      },
      fixedClock,
    );
    await apptRepo.save(seeded);

    const convResched = `conv-resched-${randomUUID()}`;
    const r1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convResched,
      turnId: 'r1',
      userMessageId: 'ru1',
      executionId: 're1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Reprograma la cita de Carlos López al 2026-12-21 a las 15:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(r1.executionResult.output?.validatedState.rescheduleOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    const r2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convResched,
      turnId: 'r2',
      userMessageId: 'ru2',
      executionId: 're2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(r2.executionResult.output?.validatedState.rescheduleOperation?.status).toBe('SUCCEEDED');
    const afterResched = await apptRepo.findById(apptId);
    expect(afterResched?.timeRange.start.toISOString()).toBe('2026-12-21T19:00:00.000Z');

    const convCancel = `conv-cancel-${randomUUID()}`;
    const c1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convCancel,
      turnId: 'c1',
      userMessageId: 'cu1',
      executionId: 'ce1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Cancela la cita de Carlos López porque reprogramará luego',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(c1.executionResult.output?.validatedState.cancelOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    const c2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convCancel,
      turnId: 'c2',
      userMessageId: 'cu2',
      executionId: 'ce2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(c2.executionResult.output?.validatedState.cancelOperation?.status).toBe('SUCCEEDED');
    const afterCancel = await apptRepo.findById(apptId);
    expect(afterCancel?.status).toBe(AppointmentStatus.CANCELLED);

    const mapped = AiConversationResponseMapper.toMessageHistoryResponse({
      messages: [
        {
          id: 'msg-c2',
          turnId: 'c2',
          role: 'ASSISTANT',
          sequenceNumber: 4,
          attemptNumber: 1,
          isCanonical: true,
          status: 'SUCCESS',
          content: 'Cita cancelada.',
          sources: [],
          metadata: {
            schedulingInteraction: {
              kind: 'OPERATION_RESULT',
              schemaVersion: 1,
              operationType: 'CANCEL',
              operationId: c2.executionResult.output!.validatedState.cancelOperation!.operationId,
              outcome: 'CANCELLED',
              appointmentId: apptId.getValue(),
              summary: 'Cita cancelada correctamente.',
            },
          },
          createdAt: '2026-12-18T12:00:00.000Z',
          completedAt: '2026-12-18T12:00:01.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(mapped.messages[0]?.metadata?.['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_RESULT', outcome: 'CANCELLED' }),
    );
  });

  it('blocks unauthorized Guest actors from executing scheduling workflows', async () => {
    const extractorMock = jest.fn();
    const { continuityService } = await buildRealStack(extractorMock);
    const guest = makeTrustedAuth('Guest', 'guest-1');

    await expect(
      continuityService.continueOrStartWorkflow({
        trustedAuth: guest,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: `conv-guest-${randomUUID()}`,
        turnId: 'g1',
        userMessageId: 'gu1',
        executionId: 'ge1',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
        turnInput: {
          currentMessage: 'Agenda cita para Carlos',
          facilityTimeZone: 'America/La_Paz',
        },
      }),
    ).rejects.toThrow();

    expect(extractorMock).not.toHaveBeenCalled();
  });
});
