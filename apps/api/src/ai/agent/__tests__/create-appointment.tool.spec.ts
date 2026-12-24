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
  Clock,
  ConflictDetectionService,
  CreateAppointmentHandler,
  DefaultAppointmentDurationPolicy,
  Room,
  RoomId,
  RoomRepository,
  SlotFinderEngine,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
} from '@kinergy-platform/core';
import { SYSTEM_ROLE_PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  CheckAppointmentAvailabilityToolHandler,
  CreateAppointmentToolHandler,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingAgentState,
  SchedulingAvailabilityService,
  SchedulingBookingOperationLifecycle,
  SchedulingBookingService,
  SchedulingClarificationGraph,
  SchedulingEntityNormalizerService,
  SchedulingExtractionOutcome,
  SchedulingExtractionResult,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SchedulingToolRegistryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  TrustedGraphExecutionContext,
  createEmptySchedulingExtractionResult,
} from '../index';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';

describe('CreateAppointmentToolHandler & Booking Execution Integration (AI-13.6.4)', () => {
  const lifecycle = new SchedulingBookingOperationLifecycle();
  const baseNowIso = '2026-08-02T12:00:00.000Z';

  const makeTrustedContext = (
    overrides?: Partial<TrustedGraphExecutionContext>,
  ): TrustedGraphExecutionContext => ({
    actorId: 'staff-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId: 'conv-create-1',
    executionId: 'exec-create-1',
    ...overrides,
  });

  const createRealBookingStack = (options?: {
    nowIso?: string;
    appointments?: Appointment[];
    clientExists?: boolean;
    professionalExists?: boolean;
    saveError?: Error;
  }) => {
    const nowIso = options?.nowIso ?? baseNowIso;
    const savedAppointments: Appointment[] = [...(options?.appointments ?? [])];
    const fixedClock: Clock = {
      now: () => new Date(nowIso),
      today: () => new Date(`${nowIso.slice(0, 10)}T00:00:00.000Z`),
      timezone: () => 'UTC',
    };

    const calendarService = new BusinessCalendarService();
    const room1 = Room.create({
      id: RoomId.create('room-kine-1'),
      name: 'Kinesiology Suite 1',
      capacity: 1,
    });
    const mariaSchedule = TherapistSchedule.create({
      therapistId: 'prof-maria-1',
      workingHours: [
        WorkingHours.fromTimeStrings(0, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(1, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(2, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(3, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(4, '08:00', '18:00'),
      ],
      vacations: [],
    });

    const appointmentRepo: jest.Mocked<AppointmentRepository> = {
      findById: jest.fn(async (id) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return savedAppointments.find((a) => a.id.getValue() === key) ?? null;
      }),
      findConflictingAppointments: jest.fn().mockResolvedValue([]),
      findAppointmentsForTherapist: jest.fn(async (_tId, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForRoom: jest.fn(async (_rId, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForClient: jest.fn(async (_cId, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsByRange: jest.fn().mockResolvedValue(savedAppointments),
      save: jest.fn(async (appt: Appointment) => {
        if (options?.saveError) {
          throw options.saveError;
        }
        savedAppointments.push(appt);
      }),
    };

    const scheduleRepo: jest.Mocked<TherapistScheduleRepository> = {
      findByTherapistId: jest.fn().mockResolvedValue(mariaSchedule),
      save: jest.fn(),
    };

    const roomRepo: jest.Mocked<RoomRepository> = {
      findById: jest.fn(async (id) => (id.toString() === 'room-kine-1' ? room1 : null)),
      findAvailableRooms: jest.fn().mockResolvedValue([room1]),
      findAll: jest.fn().mockResolvedValue([room1]),
      save: jest.fn(),
    };

    const conflictService = new ConflictDetectionService(
      calendarService,
      appointmentRepo,
      scheduleRepo,
      roomRepo,
    );
    const durationPolicy = new DefaultAppointmentDurationPolicy();
    const bookingWindowPolicy = new BookingWindowPolicy();
    const idempotencyPolicy = new BookingIdempotencyPolicy();

    const createAppointmentHandler = new CreateAppointmentHandler(
      appointmentRepo,
      conflictService,
      bookingWindowPolicy,
      durationPolicy,
      idempotencyPolicy,
      fixedClock,
    );

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async () => ({
        items:
          options?.clientExists === false
            ? []
            : [{ id: 'client-carlos-1', fullName: 'Carlos Fernández', status: 'ACTIVE' }],
        total: options?.clientExists === false ? 0 : 1,
      })),
      getClientById: jest.fn(async () =>
        options?.clientExists === false
          ? null
          : { id: 'client-carlos-1', fullName: 'Carlos Fernández', status: 'ACTIVE' },
      ),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async () => ({
        items:
          options?.professionalExists === false
            ? []
            : [{ id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' }],
        total: options?.professionalExists === false ? 0 : 1,
      })),
      getProfessionalById: jest.fn(async () =>
        options?.professionalExists === false
          ? null
          : { id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' },
      ),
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

    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const availabilityService = new SchedulingAvailabilityService(
      trustedCtxService,
      slotFinder,
      fixedClock,
    );
    const bookingService = new SchedulingBookingService(
      createAppointmentHandler,
      clientLookup,
      professionalLookup,
      fixedClock,
    );

    const searchClientsTool = new SearchClientsToolHandler(clientLookup);
    const searchProfessionalsTool = new SearchProfessionalsToolHandler(professionalLookup);
    const availabilityTool = new CheckAppointmentAvailabilityToolHandler(availabilityService);
    const createAppointmentTool = new CreateAppointmentToolHandler(bookingService);

    const toolRegistry = new SchedulingToolRegistryService(
      boundary,
      searchClientsTool,
      undefined,
      searchProfessionalsTool,
      undefined,
      undefined,
      availabilityTool,
      createAppointmentTool,
    );

    const extractQueue: SchedulingExtractionResult[] = [];
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn(async (): Promise<SchedulingExtractionOutcome> => {
        const next = extractQueue.shift();
        if (!next) throw new Error('No queued extraction');
        return {
          extraction: next,
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 10,
        };
      }),
    };

    const identityResolver = new SchedulingIdentityResolverService(boundary);
    const normalizer = new SchedulingEntityNormalizerService();
    const graph = new SchedulingClarificationGraph(
      extractor,
      normalizer,
      identityResolver,
      boundary,
    );
    registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

    return {
      boundary,
      toolRegistry,
      bookingService,
      savedAppointments,
      appointmentRepo,
      executionService,
      extractQueue,
    };
  };

  const makeConfirmedProposal = (overrides?: {
    actorId?: string;
    tenantId?: string;
    facilityId?: string | null;
    startTimeIso?: string;
    endTimeIso?: string;
    ttlMs?: number;
    status?: 'DRAFT' | 'READY_FOR_CONFIRMATION';
  }) => {
    const now = new Date(baseNowIso);
    const proposal = lifecycle.createProposal({
      snapshot: {
        clientId: 'client-carlos-1',
        clientDisplayLabel: 'Carlos Fernández',
        therapistId: 'prof-maria-1',
        therapistDisplayLabel: 'María López',
        roomId: 'room-kine-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
        facilityId: overrides?.facilityId !== undefined ? overrides.facilityId : 'facility-main',
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: overrides?.startTimeIso ?? '2026-08-03T14:00:00.000Z', // 10:00 local
        endTimeIso: overrides?.endTimeIso ?? '2026-08-03T15:00:00.000Z',
        actorId: overrides?.actorId ?? 'staff-receptionist-1',
        tenantId: overrides?.tenantId ?? 'tenant-clinic-a',
      },
      now,
      ttlMs: overrides?.ttlMs,
      initialStatus: overrides?.status ?? 'READY_FOR_CONFIRMATION',
    });
    if (overrides?.status === 'DRAFT') {
      return proposal;
    }
    const res = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: proposal.snapshot.actorId,
        tenantId: proposal.snapshot.tenantId,
        facilityId: proposal.snapshot.facilityId,
        confirmedAtIso: baseNowIso,
        utterance: 'Sí, confirma.',
      },
      trustedContext: makeTrustedContext({
        actorId: proposal.snapshot.actorId,
        tenantId: proposal.snapshot.tenantId,
        facilityId: proposal.snapshot.facilityId,
      }),
      now,
    });
    if (!res.ok) throw new Error('Failed to confirm test proposal');
    return res.operation;
  };

  it('never exposes create_appointment to LLM chat tool definitions and blocks read-only mode calls', async () => {
    const { boundary, toolRegistry } = createRealBookingStack();

    const chatToolNames = toolRegistry.getChatToolDefinitions().map((t) => t.name);
    expect(chatToolNames).not.toContain('create_appointment');
    expect(chatToolNames).toContain('check_appointment_availability');

    const confirmed = makeConfirmedProposal();
    const blockedByReadOnly = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
    });
    expect(blockedByReadOnly.ok).toBe(false);
    if (!blockedByReadOnly.ok) {
      expect(blockedByReadOnly.errorCode).toBe('TOOL_UNAUTHORIZED');
    }

    const blockedByBatch = await toolRegistry.executeBoundedToolCalls({
      toolCalls: [
        { id: 'call-1', name: 'create_appointment', arguments: { operation: confirmed } },
      ],
      trustedContext: makeTrustedContext(),
    });
    expect(blockedByBatch.results[0]?.ok).toBe(false);
  });

  it('executes a valid confirmed operation via CreateAppointmentHandler and preserves actor attribution & idempotency', async () => {
    const { boundary, savedAppointments } = createRealBookingStack();
    const confirmed = makeConfirmedProposal();

    const res = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const data = res.data as { status: string; appointmentId: string; actorId: string };
      expect(data.status).toBe('CREATED');
      expect(data.appointmentId).toBeTruthy();
      expect(data.actorId).toBe('staff-receptionist-1');
    }
    expect(savedAppointments).toHaveLength(1);
    expect(savedAppointments[0]?.clientId).toBe('client-carlos-1');
    expect(savedAppointments[0]?.therapistId).toBe('prof-maria-1');

    // Repeated execution with same idempotencyKey returns ALREADY_COMPLETED without creating a 2nd appointment
    const retryRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect((retryRes.data as { status: string }).status).toBe('ALREADY_COMPLETED');
    }
    expect(savedAppointments).toHaveLength(1);
  });

  it('rejects unconfirmed, expired, modified, wrong-actor, forged-tenant, and revoked-permission operations', async () => {
    const { boundary, savedAppointments } = createRealBookingStack();

    // Unconfirmed DRAFT
    const draft = makeConfirmedProposal({ status: 'DRAFT' });
    const draftRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: draft },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(draftRes.ok && (draftRes.data as { status: string }).status).toBe(
      'INVALID_OPERATION_STATE',
    );

    // Expired
    const expired = makeConfirmedProposal({ ttlMs: 1000 });
    const { boundary: laterBoundary } = createRealBookingStack({
      nowIso: '2026-08-02T12:05:00.000Z',
    });
    const expRes = await laterBoundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: expired },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(expRes.ok && (expRes.data as { status: string }).status).toBe('EXPIRED');

    // Modified payload (tampered snapshot after confirmation)
    const confirmed = makeConfirmedProposal();
    const tampered = {
      ...confirmed,
      snapshot: { ...confirmed.snapshot, startTimeIso: '2026-08-03T16:00:00.000Z' },
    };
    const tamperedRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: tampered },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(tamperedRes.ok && (tamperedRes.data as { status: string }).status).toBe(
      'INVALID_OPERATION_STATE',
    );

    // Wrong actor
    const wrongActorRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext({ actorId: 'staff-other-2' }),
      governance: { readOnlyOnly: false },
    });
    expect(wrongActorRes.ok && (wrongActorRes.data as { status: string }).status).toBe(
      'UNAUTHORIZED',
    );

    // Forged tenant in context mismatch
    const wrongTenantRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext({ tenantId: 'tenant-clinic-b' }),
      governance: { readOnlyOnly: false },
    });
    expect(wrongTenantRes.ok && (wrongTenantRes.data as { status: string }).status).toBe(
      'UNAUTHORIZED',
    );

    // Revoked permission
    const revokedRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext({ permissions: ['appointments.read'] }),
      governance: { readOnlyOnly: false },
    });
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) {
      expect(revokedRes.errorCode).toBe('TOOL_UNAUTHORIZED');
    }

    // Prohibited privileged fields rejected at input schema
    const forgedArgRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed, tenantId: 'tenant-clinic-b' },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(forgedArgRes.ok).toBe(false);
    if (!forgedArgRes.ok) {
      expect(forgedArgRes.errorCode).toBe('TOOL_INPUT_INVALID');
    }

    expect(savedAppointments).toHaveLength(0);
  });

  it('handles ineligible client/professional, slot conflicts, booking window failure, and infrastructure errors', async () => {
    // Ineligible client
    const { boundary: noClientBoundary } = createRealBookingStack({ clientExists: false });
    const confirmed = makeConfirmedProposal();
    const noClientRes = await noClientBoundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(noClientRes.ok && (noClientRes.data as { status: string }).status).toBe(
      'ELIGIBILITY_FAILED',
    );

    // Slot conflict
    const existingAppt = Appointment.reconstitute({
      tenantId: 'tenant-1',
      ownershipStatus: 'VERIFIED' as any,
      legacyPractitionerLabel: null,
      id: AppointmentId.create('appt-existing-1'),
      version: 1,
      therapistId: 'prof-maria-1',
      clientId: 'client-other-1',
      roomId: 'room-kine-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CONFIRMED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T14:00:00.000Z'),
        new Date('2026-08-03T15:00:00.000Z'),
      ),
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });
    const { boundary: conflictBoundary } = createRealBookingStack({ appointments: [existingAppt] });
    const conflictRes = await conflictBoundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(conflictRes.ok && (conflictRes.data as { status: string }).status).toBe('SLOT_CONFLICT');

    // Booking window validation failure (<2h notice)
    const { boundary: windowBoundary } = createRealBookingStack({
      nowIso: '2026-08-03T13:30:00.000Z',
    });
    const shortNoticeConfirmed = lifecycle.confirmOperation({
      operation: lifecycle.createProposal({
        snapshot: {
          ...confirmed.snapshot,
          startTimeIso: '2026-08-03T14:00:00.000Z',
          endTimeIso: '2026-08-03T15:00:00.000Z',
        },
        now: new Date('2026-08-03T13:30:00.000Z'),
      }),
      confirmation: {
        operationId: 'will-override',
        proposalHash: 'will-override',
        actorId: 'staff-receptionist-1',
        tenantId: 'tenant-clinic-a',
        facilityId: 'facility-main',
        confirmedAtIso: '2026-08-03T13:30:00.000Z',
        utterance: 'Confirmo',
      },
      trustedContext: makeTrustedContext(),
      now: new Date('2026-08-03T13:30:00.000Z'),
    });
    expect(shortNoticeConfirmed.ok).toBe(false);

    const tooSoonOp = makeConfirmedProposal({
      startTimeIso: '2026-08-03T14:00:00.000Z',
      endTimeIso: '2026-08-03T15:00:00.000Z',
      ttlMs: 48 * 60 * 60 * 1000,
    });
    const windowFailRes = await windowBoundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: tooSoonOp },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(windowFailRes.ok && (windowFailRes.data as { status: string }).status).toBe(
      'VALIDATION_FAILED',
    );

    // Infrastructure failure without leaking DB secrets
    const { boundary: dbFailBoundary } = createRealBookingStack({
      saveError: new Error('ECONNREFUSED postgres://secret@db:5432'),
    });
    const dbFailRes = await dbFailBoundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: confirmed },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    expect(dbFailRes.ok).toBe(true);
    if (dbFailRes.ok) {
      const data = dbFailRes.data as { status: string; message: string };
      expect(data.status).toBe('INFRASTRUCTURE_FAILURE');
      expect(data.message).not.toContain('postgres://');
    }
  });

  it('executes end-to-end graph booking workflow: prepare_booking -> AWAITING_CONFIRMATION -> confirm -> execute_booking -> COMPLETED', async () => {
    const { executionService, extractQueue, savedAppointments } = createRealBookingStack();

    const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
    const turn1Extraction: SchedulingExtractionResult = {
      ...base,
      intentClassification: {
        intent: 'CREATE_APPOINTMENT',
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
          rawMention: '2026-08-03',
          normalizedIsoDate: '2026-08-03',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        requestedTime: {
          rawMention: '10:00 AM',
          normalizedTime24h: '10:00',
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
    };

    extractQueue.push(turn1Extraction);
    const turn1 = await executionService.execute({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: 'thread-e2e-book-1',
      trustedContext: makeTrustedContext({ executionId: 'exec-e2e-1' }),
      input: {
        conversationRef: {
          conversationId: 'conv-create-1',
          lastTurnId: 't1',
          lastUserMessageId: 'm1',
        },
      },
      turnInput: {
        currentMessage:
          'Agendar cita para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: baseNowIso,
      },
    });

    const out1 = turn1.output as unknown as SchedulingAgentState;
    expect(out1.phase).toBe('AWAITING_CONFIRMATION');
    expect(savedAppointments).toHaveLength(0);

    // Turn 2: User confirms -> graph executes create_appointment and transitions to COMPLETED
    extractQueue.push(createEmptySchedulingExtractionResult('UNKNOWN'));
    const turn2 = await executionService.execute({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: 'thread-e2e-book-1',
      trustedContext: makeTrustedContext({ executionId: 'exec-e2e-2' }),
      input: {
        conversationRef: {
          conversationId: 'conv-create-1',
          lastTurnId: 't2',
          lastUserMessageId: 'm2',
        },
      },
      turnInput: {
        currentMessage: 'Sí, confirma.',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: baseNowIso,
      },
    });

    const out2 = turn2.output as unknown as SchedulingAgentState;
    expect(out2.phase).toBe('COMPLETED');
    expect(out2.validatedState.bookingOperation?.status).toBe('SUCCEEDED');
    expect(out2.validatedState.appointmentRef?.appointmentId).toBeTruthy();
    expect(out2.validatedState.responseMessage).toContain('creada exitosamente');
    expect(savedAppointments).toHaveLength(1);
  });
});
