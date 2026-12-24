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
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConfirmationRecognizer } from '../services/scheduling-confirmation.recognizer';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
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

describe('R1.3 — Contextual Natural-Language Confirmation Recognition', () => {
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

  const fixedNow = new Date('2026-12-18T12:00:00.000Z');
  const fixedClock = {
    now: () => fixedNow,
    today: () => fixedNow,
    timezone: () => 'America/La_Paz',
  };

  describe('SchedulingConfirmationRecognizer & lifecycle interpretation unit tests', () => {
    const recognizer = new SchedulingConfirmationRecognizer();
    const bookingLifecycle = new SchedulingBookingOperationLifecycle();
    const modificationLifecycle = new SchedulingModificationOperationLifecycle();

    it('recognizes the three required Spanish confirmation phrases with exact operation types', () => {
      expect(recognizer.recognize('Sí, confirmo la reserva').kind).toBe('CONFIRM_BOOKING');
      expect(recognizer.recognize('Sí, confirmo el cambio').kind).toBe('CONFIRM_RESCHEDULE');
      expect(recognizer.recognize('Sí, confirmo la cancelación').kind).toBe('CONFIRM_CANCEL');

      expect(
        bookingLifecycle.interpretConfirmationUtterance('Sí, confirmo la reserva').decision,
      ).toBe('CONFIRM');
      expect(
        modificationLifecycle.interpretConfirmationUtterance('Sí, confirmo el cambio', 'RESCHEDULE')
          .decision,
      ).toBe('CONFIRM');
      expect(
        modificationLifecycle.interpretConfirmationUtterance(
          'Sí, confirmo la cancelación',
          'CANCEL',
        ).decision,
      ).toBe('CONFIRM');
    });

    it('normalizes case, accents, punctuation, and harmless whitespace safely', () => {
      expect(recognizer.recognize('  sí,   CONFIRMO   LA   RESERVA  ').kind).toBe(
        'CONFIRM_BOOKING',
      );
      expect(recognizer.recognize('¡Sí! Confirmo la reserva.').kind).toBe('CONFIRM_BOOKING');
      expect(recognizer.recognize('Si, confirmo el cambio!').kind).toBe('CONFIRM_RESCHEDULE');
      expect(recognizer.recognize('  SI, confirmo la cancelacion... ').kind).toBe('CONFIRM_CANCEL');
    });

    it('rejects negations, questions, quoted/reported phrases, and material-change requests', () => {
      const nonConfirming = [
        'No, no confirmo la reserva.',
        'Nunca confirmo la reserva',
        '¿Tengo que decir sí, confirmo la reserva?',
        '¿Confirmo el cambio?',
        'Mi mensaje anterior decía: sí, confirmo la reserva.',
        '"Sí, confirmo la reserva"',
        'Si dijera sí, confirmo la reserva',
        'Sí, pero antes quiero cambiar la hora.',
        'Confirmo el cambio, pero quiero cambiar de profesional.',
      ];

      for (const phrase of nonConfirming) {
        const res = recognizer.recognize(phrase);
        expect(res.kind).not.toBe('CONFIRM_BOOKING');
        expect(res.kind).not.toBe('CONFIRM_RESCHEDULE');
        expect(res.kind).not.toBe('CONFIRM_CANCEL');
        expect(res.kind).not.toBe('CONFIRM_GENERIC');
        expect(bookingLifecycle.isAffirmativeConfirmationUtterance(phrase)).toBe(false);
      }
    });

    it('rejects cross-operation confirmation phrases deterministically', () => {
      expect(
        bookingLifecycle.interpretConfirmationUtterance('Sí, confirmo el cambio').decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
      expect(
        bookingLifecycle.interpretConfirmationUtterance('Sí, confirmo la cancelación').decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
      expect(
        modificationLifecycle.interpretConfirmationUtterance(
          'Sí, confirmo la reserva',
          'RESCHEDULE',
        ).decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
      expect(
        modificationLifecycle.interpretConfirmationUtterance(
          'Sí, confirmo la cancelación',
          'RESCHEDULE',
        ).decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
      expect(
        modificationLifecycle.interpretConfirmationUtterance('Sí, confirmo la reserva', 'CANCEL')
          .decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
      expect(
        modificationLifecycle.interpretConfirmationUtterance('Sí, confirmo el cambio', 'CANCEL')
          .decision,
      ).toBe('MISMATCHED_OPERATION_TYPE');
    });
  });

  async function buildHarness(extractorFn: jest.Mock) {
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

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => ({
        items: [{ id: 'c-carlos', fullName: 'Carlos López', status: 'ACTIVE' as const }],
        total: 1,
      }),
      getClientById: async ({ clientId }) =>
        clientId === 'c-carlos'
          ? { id: 'c-carlos', fullName: 'Carlos López', status: 'ACTIVE' as const }
          : null,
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
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracing,
      metrics,
    );
    executionServiceRef.current = executionService;

    const continuityService = new SchedulingConversationContinuityService(
      executionService,
      trustedContextService,
      tracing,
      operationStore,
      metrics,
    );
    const turnRouter = new SchedulingTurnRouterService(continuityService);

    const permissions = [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ];
    const auth = {
      tenantId: 't-1',
      actorId: 'staff-1',
      facilityId: null as string | null,
      authorizedFacilityIds: [] as string[],
      roles: ['Receptionist'],
      permissions,
    };

    return { apptRepo, continuityService, turnRouter, executionService, auth };
  }

  function makeExtraction(
    intent: 'CREATE_APPOINTMENT' | 'RESCHEDULE_APPOINTMENT' | 'CANCEL_APPOINTMENT' | 'UNKNOWN',
    opts?: { date?: string; time?: string },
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
        intentClassification: {
          intent,
          isClear: true,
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
          requestedTime: {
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
                  rawMention: 'Paciente reprogramará',
                  normalizedReason: 'Paciente reprogramará',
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

  it('confirms booking with "Sí, confirmo la reserva", blocks cross-type/non-confirming phrases, and prevents replay', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'))
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const { apptRepo, continuityService, turnRouter, auth } = await buildHarness(extractorMock);
    const convId = `conv-r13-book-${randomUUID()}`;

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
    const proposal = t1.executionResult.output?.validatedState.bookingOperation;
    expect(proposal?.status).toBe('READY_FOR_CONFIRMATION');

    // Cross-type mismatch ("Sí, confirmo el cambio") must NOT confirm booking
    const mismatchTurn = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-mismatch',
      userMessageId: 'u-mismatch',
      executionId: 'e-mm',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo el cambio',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(mismatchTurn.executionResult.output?.validatedState.bookingOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );
    expect(apptRepo.store.size).toBe(0);

    // Question / negation must NOT confirm
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-q',
      userMessageId: 'u-q',
      executionId: 'e-q',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: '¿Tengo que decir sí, confirmo la reserva?',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(apptRepo.store.size).toBe(0);

    // Conflicting structured CONFIRM_OPERATION + negative text must NOT confirm
    const conflictTurn = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't-conflict',
      userMessageId: 'u-conflict',
      userPrompt: 'No, no confirmo la reserva.',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: proposal!.operationId,
          proposalHash: proposal!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'att-conf',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(conflictTurn.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_ERROR' }),
    );
    expect(apptRepo.store.size).toBe(0);

    // Valid NL booking confirmation executes through SchedulingBookingOperationLifecycle
    const t2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      executionId: 'e2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: '  Sí,  confirmo la reserva! ',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(t2.executionResult.output?.validatedState.bookingOperation?.status).toBe('SUCCEEDED');
    expect(apptRepo.store.size).toBe(1);

    // Replay of NL confirmation on completed workflow must NOT create a second appointment
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't3-replay',
      userMessageId: 'u3-replay',
      executionId: 'e3',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(apptRepo.store.size).toBe(1);
  });

  it('confirms reschedule with "Sí, confirmo el cambio" and cancel with "Sí, confirmo la cancelación"', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction('RESCHEDULE_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValueOnce(
        makeExtraction('CANCEL_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const { apptRepo, continuityService, auth } = await buildHarness(extractorMock);
    const seed = Appointment.create({
      tenantId: 't-1',
      id: AppointmentId.create('appt-r13-1'),
      clientId: 'c-carlos',
      therapistId: 'p-maria',
      roomId: 'room-1',
      timeRange: TimeRange.create(
        new Date('2026-12-20T14:00:00.000Z'),
        new Date('2026-12-20T14:45:00.000Z'),
      ),
      type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
    });
    await apptRepo.save(seed);

    // 1. Reschedule flow
    const reschedConv = `conv-r13-resched-${randomUUID()}`;
    const r1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: reschedConv,
      turnId: 'r1',
      userMessageId: 'ru1',
      executionId: 're1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Reprograma la cita de Carlos para el 2026-12-21 a las 11:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(r1.executionResult.output?.validatedState.rescheduleOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    // Booking phrase must NOT confirm reschedule
    const rMismatch = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: reschedConv,
      turnId: 'r-mm',
      userMessageId: 'ru-mm',
      executionId: 're-mm',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(rMismatch.executionResult.output?.validatedState.rescheduleOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    const r2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: reschedConv,
      turnId: 'r2',
      userMessageId: 'ru2',
      executionId: 're2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo el cambio',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(r2.executionResult.output?.validatedState.rescheduleOperation?.status).toBe('SUCCEEDED');

    // 2. Cancel flow
    const cancelConv = `conv-r13-cancel-${randomUUID()}`;
    const c1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: cancelConv,
      turnId: 'c1',
      userMessageId: 'cu1',
      executionId: 'ce1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Cancela la cita de Carlos del 2026-12-21',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(c1.executionResult.output?.validatedState.cancelOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    // Reschedule phrase must NOT confirm cancellation
    const cMismatch = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: cancelConv,
      turnId: 'c-mm',
      userMessageId: 'cu-mm',
      executionId: 'ce-mm',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo el cambio',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(cMismatch.executionResult.output?.validatedState.cancelOperation?.status).toBe(
      'READY_FOR_CONFIRMATION',
    );

    const c2 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: cancelConv,
      turnId: 'c2',
      userMessageId: 'cu2',
      executionId: 'ce2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la cancelación',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(c2.executionResult.output?.validatedState.cancelOperation?.status).toBe('SUCCEEDED');
  });

  it('guards against no pending op, expired op, rejected op, unauthorized actor, and multiple pending ops', async () => {
    const extractorMock = jest.fn().mockResolvedValue(makeExtraction('UNKNOWN'));
    const { apptRepo, continuityService, executionService, auth } =
      await buildHarness(extractorMock);

    // 1. No pending operation: NL confirmation must not mutate
    const noOpConv = `conv-r13-noop-${randomUUID()}`;
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: noOpConv,
      turnId: 'noop-1',
      userMessageId: 'noop-u1',
      executionId: 'noop-e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(apptRepo.store.size).toBe(0);

    // 2. Unauthorized actor cannot confirm someone else's pending booking
    extractorMock.mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'));
    const authConv = `conv-r13-auth-${randomUUID()}`;
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: authConv,
      turnId: 'auth-1',
      userMessageId: 'auth-u1',
      executionId: 'auth-e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos con María el 2026-12-20 a las 10:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });

    await expect(
      continuityService.continueOrStartWorkflow({
        trustedAuth: { ...auth, actorId: 'other-staff' },
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: authConv,
        turnId: 'auth-2',
        userMessageId: 'auth-u2',
        executionId: 'auth-e2',
        requiredPermissions: auth.permissions,
        turnInput: {
          currentMessage: 'Sí, confirmo la reserva',
          facilityTimeZone: 'America/La_Paz',
        },
      }),
    ).rejects.toThrow();
    expect(apptRepo.store.size).toBe(0);

    // 3. Rejected operation cannot subsequently be confirmed with NL phrase
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: authConv,
      turnId: 'auth-rej',
      userMessageId: 'auth-urej',
      executionId: 'auth-erej',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'No, cancelar',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: authConv,
      turnId: 'auth-after-rej',
      userMessageId: 'auth-uafter',
      executionId: 'auth-eafter',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(apptRepo.store.size).toBe(0);

    // 4. Expired operation cannot be confirmed with NL phrase
    extractorMock.mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT'));
    const expConv = `conv-r13-exp-${randomUUID()}`;
    const expStart = new Date();
    const expAfter = new Date(expStart.getTime() + 60 * 60 * 1000);
    await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: expConv,
      turnId: 'exp-1',
      userMessageId: 'exp-u1',
      executionId: 'exp-e1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos con María el 2026-12-20 a las 10:00',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: expStart.toISOString(),
      },
    });
    const expRes = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: expConv,
      turnId: 'exp-2',
      userMessageId: 'exp-u2',
      executionId: 'exp-e2',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: expAfter.toISOString(),
      },
    });
    expect(expRes.executionResult.output?.validatedState.bookingOperation?.status).toBe('EXPIRED');
    expect(apptRepo.store.size).toBe(0);

    // 5. Multiple eligible pending operations in state must NOT guess
    const bookingLifecycle = new SchedulingBookingOperationLifecycle();
    const modLifecycle = new SchedulingModificationOperationLifecycle();
    const bookingOp = bookingLifecycle.createProposal({
      snapshot: {
        clientId: 'c-carlos',
        clientDisplayLabel: 'Carlos López',
        therapistId: 'p-maria',
        therapistDisplayLabel: 'Lic. María Pérez',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        facilityId: null,
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        actorId: auth.actorId,
        tenantId: auth.tenantId,
      },
      fieldProvenance: {
        clientId: 'USER_PROVIDED',
        therapistId: 'BACKEND_RESOLVED',
        serviceType: 'USER_PROVIDED',
        startTimeIso: 'BACKEND_RESOLVED',
        facilityId: 'TRUSTED_CONTEXT',
      },
      now: fixedNow,
    });
    const cancelOp = modLifecycle.createCancelProposal({
      originalAppointment: {
        appointmentId: 'appt-r13-1',
        expectedVersion: 1,
        clientId: 'c-carlos',
        clientDisplayLabel: 'Carlos López',
        therapistId: 'p-maria',
        therapistDisplayLabel: 'Lic. María Pérez',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        facilityId: null,
        facilityTimeZone: 'America/La_Paz',
        durationMinutes: 45,
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        status: AppointmentStatus.SCHEDULED,
      },
      reason: 'Paciente solicita cancelar',
      fieldProvenance: { reason: 'USER_PROVIDED' },
      trustedContext: {
        ...auth,
        correlationId: 'corr-1',
        executionId: 'exec-1',
        conversationId: 'conv-multi',
      },
      now: fixedNow,
    });
    const multiResult = await executionService.execute({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: `thread-multi-${randomUUID()}`,
      trustedContext: {
        ...auth,
        correlationId: 'corr-m',
        executionId: 'exec-multi',
        conversationId: 'conv-multi',
      },
      input: {
        phase: 'AWAITING_CONFIRMATION',
        intent: 'CREATE_APPOINTMENT',
        validatedState: {
          clientRef: null,
          professionalRef: null,
          appointmentRef: null,
          requestedSlot: null,
          clarification: null,
          pendingOperation: null,
          bookingOperation: bookingOp,
          rescheduleOperation: null,
          cancelOperation: cancelOp,
          discoveredAppointments: null,
          availabilityResult: null,
          availabilityQuerySignature: null,
          responseMessage: null,
        },
      },
      turnInput: {
        currentMessage: 'Sí, confirmo la reserva',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect((multiResult.output as { error?: { code?: string } } | undefined)?.error?.code).toBe(
      'AMBIGUOUS_PENDING_OPERATION',
    );
    expect(apptRepo.store.size).toBe(0);
  });
});
