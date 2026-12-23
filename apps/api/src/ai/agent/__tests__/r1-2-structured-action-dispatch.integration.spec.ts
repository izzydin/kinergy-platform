import { randomUUID } from 'crypto';
import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentStatus,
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
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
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
    return [];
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

describe('R1.2 — Structured Action Dispatch in SchedulingClarificationGraph', () => {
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

  async function buildHarness(extractorFn: jest.Mock) {
    const apptRepo = new InMemoryApptRepo();
    const roomRepo = new InMemoryRoomRepo();
    const scheduleRepo: TherapistScheduleRepository = {
      findByTherapistId: async (therapistId: string) =>
        TherapistSchedule.create({
          therapistId,
          workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 600, 1080)),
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

    const clients = [
      { id: 'c-lopez', fullName: 'Carlos López', status: 'ACTIVE' as const },
      { id: 'c-mendez', fullName: 'Carlos Méndez', status: 'ACTIVE' as const },
    ];
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = clients.filter((c) => c.fullName.toLowerCase().includes(q));
        return { items, total: items.length };
      },
      getClientById: async ({ clientId }) => clients.find((c) => c.id === clientId) ?? null,
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: async () => ({
        items: [{ id: 'p-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }],
        total: 1,
      }),
      getProfessionalById: async ({ professionalId }) =>
        professionalId === 'p-maria'
          ? { id: 'p-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }
          : null,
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

    const permissions = [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ];
    const auth = {
      actorId: 'staff-1',
      tenantId: 'tenant-r12',
      facilityId: null,
      authorizedFacilityIds: [],
      roles: ['Receptionist'],
      permissions,
    };

    return { apptRepo, continuityService, turnRouter, auth };
  }

  it('dispatches SELECT_CANDIDATE, SELECT_SLOT, and CONFIRM_OPERATION deterministically without LLM fallback', async () => {
    const base = createEmptySchedulingExtractionResult();
    const extractorMock = jest.fn().mockResolvedValueOnce({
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
          requestedTime: base.entities.requestedTime,
          serviceType: {
            rawMention: 'Kinesiología',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
        metadata: { ...base.metadata, status: 'COMPLETE' },
      },
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 1,
    });

    const { apptRepo, continuityService, turnRouter, auth } = await buildHarness(extractorMock);
    const convId = `conv-r12-${randomUUID()}`;

    // Turn 1: Ambiguous client ("Carlos") -> clarification with 2 candidates
    const t1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't1',
      userMessageId: 'u1',
      executionId: 'e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos con María el 2026-12-20',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(t1.executionResult.output?.validatedState.clarification?.candidateOptions).toHaveLength(
      2,
    );

    // Turn 2: Reject unknown candidateId
    const badCandidate = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't2-bad',
      userMessageId: 'u2-bad',
      userPrompt: 'Otro',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_CANDIDATE',
          entityRole: 'CLIENT',
          candidateId: 'c-fabricated',
        },
      },
      canonicalHistory: [],
      attemptId: 'att-2b',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(badCandidate.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_ERROR' }),
    );
    expect(extractorMock).toHaveBeenCalledTimes(1);

    // Turn 2: Valid SELECT_CANDIDATE -> returns AVAILABILITY_SLOTS
    const t2 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      userPrompt: 'Carlos López',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_CANDIDATE',
          entityRole: 'CLIENT',
          candidateId: 'c-lopez',
        },
      },
      canonicalHistory: [],
      attemptId: 'att-2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    const availInteraction = t2.metadata['schedulingInteraction'] as {
      kind: string;
      slots: Array<{ slotId: string; startTimeIso: string; endTimeIso: string; roomId: string }>;
    };
    expect(availInteraction.kind).toBe('AVAILABILITY_SLOTS');
    expect(availInteraction.slots.length).toBeGreaterThan(0);
    expect(extractorMock).toHaveBeenCalledTimes(1);

    const chosen = availInteraction.slots[0]!;

    // Turn 3: Reject invalid slot outside availabilityResult
    const badSlot = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't3-bad',
      userMessageId: 'u3-bad',
      userPrompt: 'Otro horario',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_SLOT',
          slotId: 'fake-slot',
          startTimeIso: '2026-12-25T10:00:00.000Z',
          endTimeIso: '2026-12-25T11:00:00.000Z',
          roomId: 'room-1',
        },
      },
      canonicalHistory: [],
      attemptId: 'att-3b',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(badSlot.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_ERROR' }),
    );

    // Turn 3: Valid SELECT_SLOT -> PROPOSAL_CONFIRMATION
    const t3 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't3',
      userMessageId: 'u3',
      userPrompt: 'Selecciono el primer horario',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_SLOT',
          slotId: chosen.slotId,
          startTimeIso: chosen.startTimeIso,
          endTimeIso: chosen.endTimeIso,
          roomId: chosen.roomId,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-3',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    const proposal = t3.metadata['schedulingInteraction'] as {
      kind: string;
      operationId: string;
      proposalHash: string;
    };
    expect(proposal.kind).toBe('PROPOSAL_CONFIRMATION');
    expect(apptRepo.store.size).toBe(0);

    // Turn 4a: Mismatched operationId must NOT confirm or create appointment
    await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't4-bad',
      userMessageId: 'u4-bad',
      userPrompt: 'Confirmo la reserva de la cita',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-wrong',
          proposalHash: proposal.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-4b',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(apptRepo.store.size).toBe(0);

    // Turn 4b: Valid CONFIRM_OPERATION -> creates Appointment & returns OPERATION_RESULT
    const t4 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't4',
      userMessageId: 'u4',
      userPrompt: 'Confirmo la reserva de la cita',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: proposal.operationId,
          proposalHash: proposal.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-4',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(t4.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({
        kind: 'OPERATION_RESULT',
        outcome: 'CREATED',
        operationId: proposal.operationId,
      }),
    );
    expect(apptRepo.store.size).toBe(1);
    const created = [...apptRepo.store.values()][0]!;
    expect(created.clientId).toBe('c-lopez');
    expect(created.status).toBe(AppointmentStatus.SCHEDULED);
    expect(extractorMock).toHaveBeenCalledTimes(1);
  });

  it('handles REJECT_OPERATION and prevents subsequent confirmation of a rejected operation', async () => {
    const base = createEmptySchedulingExtractionResult();
    const extractorMock = jest.fn().mockResolvedValueOnce({
      extraction: {
        ...base,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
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
        },
        metadata: { ...base.metadata, status: 'COMPLETE' },
      },
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 1,
    });

    const { apptRepo, continuityService, turnRouter, auth } = await buildHarness(extractorMock);
    const convId = `conv-r12-rej-${randomUUID()}`;

    const t1 = await continuityService.continueOrStartWorkflow({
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
    const op = t1.executionResult.output!.validatedState.bookingOperation!;

    const rej = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      userPrompt: 'Rechazar operación',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'REJECT_OPERATION',
          operationId: op.operationId,
          proposalHash: op.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(rej.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({
        kind: 'PROPOSAL_CONFIRMATION',
        status: 'REJECTED',
      }),
    );
    expect(apptRepo.store.size).toBe(0);

    // Attempting to confirm the already-rejected operation must fail without creating an appointment
    await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't3',
      userMessageId: 'u3',
      userPrompt: 'Confirmo la reserva de la cita',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: op.operationId,
          proposalHash: op.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-3',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(apptRepo.store.size).toBe(0);
  });
});
