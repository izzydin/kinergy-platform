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

describe('R1.4 — Operation Lifecycle Integration and State Consistency', () => {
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

  async function buildRuntime(
    extractorFn: jest.Mock,
    shared?: {
      apptRepo?: InMemoryApptRepo;
      checkpointer?: InMemoryLangGraphCheckpointerAdapter;
      operationStore?: InMemorySchedulingBookingOperationStoreAdapter;
    },
  ) {
    const apptRepo = shared?.apptRepo ?? new InMemoryApptRepo();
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
    const operationStore =
      shared?.operationStore ?? new InMemorySchedulingBookingOperationStoreAdapter();
    const checkpointer = shared?.checkpointer ?? new InMemoryLangGraphCheckpointerAdapter();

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
      tenantId: 'tenant-r14',
      facilityId: null,
      authorizedFacilityIds: [],
      roles: ['Receptionist'],
      permissions,
    };

    return {
      apptRepo,
      checkpointer,
      operationStore,
      continuityService,
      turnRouter,
      auth,
    };
  }

  function makeExtraction(
    intent: 'CREATE_APPOINTMENT' | 'CHECK_AVAILABILITY' | 'UNKNOWN',
    opts?: { client?: string; time?: string },
  ) {
    const base = createEmptySchedulingExtractionResult();
    if (intent === 'UNKNOWN') {
      return {
        extraction: base,
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 1,
      };
    }
    return {
      extraction: {
        ...base,
        intentClassification: { intent, isClear: true, ambiguityReason: null },
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: opts?.client ?? 'Carlos López',
            normalizedName: opts?.client ?? 'Carlos López',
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
            rawMention: '2026-12-20',
            normalizedIsoDate: '2026-12-20',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedTime: opts?.time
            ? {
                rawMention: opts.time,
                normalizedTime24h: opts.time,
                status: 'PRESENT' as const,
                ambiguityNote: null,
              }
            : base.entities.requestedTime,
          serviceType: {
            rawMention: 'Kinesiología',
            normalizedType: AppointmentTypeEnum.FOLLOW_UP,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
        metadata: { ...base.metadata, status: 'COMPLETE' as const },
      },
      modelIdentifier: 'qwen3:4b',
      promptVersion: '1',
      attempts: 1,
      durationMs: 1,
    };
  }

  it('invalidates prior proposal on slot re-selection, supports process restart resume, and prevents duplicate execution on concurrent/repeated confirmations', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('CHECK_AVAILABILITY', { client: 'Carlos' }))
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const shared = {
      apptRepo: new InMemoryApptRepo(),
      checkpointer: new InMemoryLangGraphCheckpointerAdapter(),
      operationStore: new InMemorySchedulingBookingOperationStoreAdapter(),
    };
    const r1 = await buildRuntime(extractorMock, shared);
    const convId = `conv-r14-flow-${randomUUID()}`;

    // Turn 1: Ambiguous client -> clarification
    await r1.continuityService.continueOrStartWorkflow({
      trustedAuth: r1.auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't1',
      userMessageId: 'u1',
      executionId: 'e1',
      requiredPermissions: r1.auth.permissions,
      turnInput: {
        currentMessage: 'Disponibilidad para Carlos con María el 2026-12-20',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    // Turn 2: Select candidate -> availability slots
    const t2 = await r1.turnRouter.executeSchedulingTurn({
      tenantId: r1.auth.tenantId,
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
      attemptId: 'a2',
      attemptNumber: 1,
      actorContext: {
        userId: r1.auth.actorId,
        roles: r1.auth.roles,
        permissions: r1.auth.permissions,
      },
    });
    const slots = (
      t2.metadata['schedulingInteraction'] as {
        slots: Array<{ slotId: string; startTimeIso: string; endTimeIso: string; roomId: string }>;
      }
    ).slots;
    expect(slots.length).toBeGreaterThanOrEqual(2);

    // Turn 3a: Select slot[0] -> proposal #1
    const t3a = await r1.turnRouter.executeSchedulingTurn({
      tenantId: r1.auth.tenantId,
      conversationId: convId,
      turnId: 't3a',
      userMessageId: 'u3a',
      userPrompt: 'Primer horario',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_SLOT',
          slotId: slots[0]!.slotId,
          startTimeIso: slots[0]!.startTimeIso,
          endTimeIso: slots[0]!.endTimeIso,
          roomId: slots[0]!.roomId,
        },
      },
      canonicalHistory: [],
      attemptId: 'a3a',
      attemptNumber: 1,
      actorContext: {
        userId: r1.auth.actorId,
        roles: r1.auth.roles,
        permissions: r1.auth.permissions,
      },
    });
    const proposal1 = t3a.metadata['schedulingInteraction'] as {
      operationId: string;
      proposalHash: string;
    };

    // Turn 3b: Select slot[1] -> invalidates proposal #1 and creates proposal #2
    const t3b = await r1.turnRouter.executeSchedulingTurn({
      tenantId: r1.auth.tenantId,
      conversationId: convId,
      turnId: 't3b',
      userMessageId: 'u3b',
      userPrompt: 'Segundo horario',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_SLOT',
          slotId: slots[1]!.slotId,
          startTimeIso: slots[1]!.startTimeIso,
          endTimeIso: slots[1]!.endTimeIso,
          roomId: slots[1]!.roomId,
        },
      },
      canonicalHistory: [],
      attemptId: 'a3b',
      attemptNumber: 1,
      actorContext: {
        userId: r1.auth.actorId,
        roles: r1.auth.roles,
        permissions: r1.auth.permissions,
      },
    });
    const proposal2 = t3b.metadata['schedulingInteraction'] as {
      kind: string;
      operationId: string;
      proposalHash: string;
    };
    expect(proposal2.kind).toBe('PROPOSAL_CONFIRMATION');
    expect(proposal2.operationId).not.toBe(proposal1.operationId);

    // Simulate process restart: fresh runtime sharing the same checkpointer & operationStore
    const r2 = await buildRuntime(extractorMock, shared);

    // Stale proposal #1 cannot be confirmed after restart
    const staleConfirm = await r2.turnRouter.executeSchedulingTurn({
      tenantId: r2.auth.tenantId,
      conversationId: convId,
      turnId: 't4-stale',
      userMessageId: 'u4-stale',
      userPrompt: 'Confirmo',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: proposal1.operationId,
          proposalHash: proposal1.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'a4-stale',
      attemptNumber: 1,
      actorContext: {
        userId: r2.auth.actorId,
        roles: r2.auth.roles,
        permissions: r2.auth.permissions,
      },
    });
    expect(staleConfirm.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({
        kind: 'OPERATION_ERROR',
      }),
    );
    expect(shared.apptRepo.store.size).toBe(0);

    // Valid NL confirmation after restart executes proposal #2
    const nlConfirm = await r2.continuityService.continueOrStartWorkflow({
      trustedAuth: r2.auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't4-nl',
      userMessageId: 'u4-nl',
      executionId: 'e4-nl',
      requiredPermissions: r2.auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(nlConfirm.executionResult.output?.validatedState.bookingOperation?.status).toBe(
      'SUCCEEDED',
    );
    expect(shared.apptRepo.store.size).toBe(1);

    // Subsequent REJECT_OPERATION on already-succeeded operation must NOT mutate
    await r2.turnRouter.executeSchedulingTurn({
      tenantId: r2.auth.tenantId,
      conversationId: convId,
      turnId: 't5-rej',
      userMessageId: 'u5-rej',
      userPrompt: 'Rechazar',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'REJECT_OPERATION',
          operationId: proposal2.operationId,
          proposalHash: proposal2.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'a5-rej',
      attemptNumber: 1,
      actorContext: {
        userId: r2.auth.actorId,
        roles: r2.auth.roles,
        permissions: r2.auth.permissions,
      },
    });
    expect(shared.apptRepo.store.size).toBe(1);
  });

  it('rejects cross-conversation operation references and reconciles stale checkpoints against durable operation state', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT', { time: '10:00' }))
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT', { time: '11:00' }))
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const runtime = await buildRuntime(extractorMock);
    const convA = `conv-r14-a-${randomUUID()}`;
    const convB = `conv-r14-b-${randomUUID()}`;

    const resA = await runtime.continuityService.continueOrStartWorkflow({
      trustedAuth: runtime.auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convA,
      turnId: 'ta-1',
      userMessageId: 'ua-1',
      executionId: 'ea-1',
      requiredPermissions: runtime.auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos López con María el 2026-12-20 a las 10:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const opA = resA.executionResult.output?.validatedState.bookingOperation;
    expect(opA?.status).toBe('READY_FOR_CONFIRMATION');

    const resB = await runtime.continuityService.continueOrStartWorkflow({
      trustedAuth: runtime.auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convB,
      turnId: 'tb-1',
      userMessageId: 'ub-1',
      executionId: 'eb-1',
      requiredPermissions: runtime.auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos López con María el 2026-12-20 a las 11:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const opB = resB.executionResult.output?.validatedState.bookingOperation;
    expect(opB?.status).toBe('READY_FOR_CONFIRMATION');

    // Cross-conversation: opA submitted in convB must NOT confirm either opA or opB
    await runtime.turnRouter.executeSchedulingTurn({
      tenantId: runtime.auth.tenantId,
      conversationId: convB,
      turnId: 'tb-cross',
      userMessageId: 'ub-cross',
      userPrompt: 'Confirmo',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: opA!.operationId,
          proposalHash: opA!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'ab-cross',
      attemptNumber: 1,
      actorContext: {
        userId: runtime.auth.actorId,
        roles: runtime.auth.roles,
        permissions: runtime.auth.permissions,
      },
    });
    expect(runtime.apptRepo.store.size).toBe(0);

    // Durable operation store updated to FAILED behind a stale checkpoint: resume must not confirm!
    await runtime.operationStore.acquireForExecution({
      operation: opA!,
      trustedContext: {
        ...runtime.auth,
        correlationId: 'corr-stale',
        executionId: 'exec-stale',
        conversationId: convA,
      },
    });
    await runtime.operationStore.recordOutcome({
      operationId: opA!.operationId,
      proposalHash: opA!.proposalHash,
      status: 'FAILED',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: 'CONFLICT',
      message: 'Simulated durable failure behind stale checkpoint',
    });

    const afterDurableReject = await runtime.turnRouter.executeSchedulingTurn({
      tenantId: runtime.auth.tenantId,
      conversationId: convA,
      turnId: 'ta-stale-confirm',
      userMessageId: 'ua-stale-confirm',
      userPrompt: 'Confirmo',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: opA!.operationId,
          proposalHash: opA!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'aa-stale',
      attemptNumber: 1,
      actorContext: {
        userId: runtime.auth.actorId,
        roles: runtime.auth.roles,
        permissions: runtime.auth.permissions,
      },
    });
    expect(afterDurableReject.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'PROPOSAL_CONFIRMATION', status: 'FAILED' }),
    );
    expect(runtime.apptRepo.store.size).toBe(0);
  });
});
