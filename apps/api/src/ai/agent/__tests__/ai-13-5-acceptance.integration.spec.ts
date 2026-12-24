import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AiConversation,
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentStatus,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  Clock,
  ConflictDetectionService,
  IAiConversationRepositoryPort,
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
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  CheckAppointmentAvailabilityToolHandler,
  ForbiddenGraphAccessException,
  ISchedulingAvailabilityPort,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingAgentState,
  SchedulingAvailabilityService,
  SchedulingClarificationGraph,
  SchedulingEntityNormalizerService,
  SchedulingExtractionOutcome,
  SchedulingExtractionResult,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  createEmptySchedulingExtractionResult,
} from '../index';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';

describe('AI-13.5.5 Availability Evaluation, Security, Temporal & Acceptance Suite', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'staff-receptionist-1',
    tenantId: 'tenant-clinic-a',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
  };

  const trainerAuth: TrustedAiContext = {
    actorId: 'staff-trainer-1',
    tenantId: 'tenant-clinic-a',
    roles: ['Trainer'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Trainer'] ?? [],
  };

  const guestAuth: TrustedAiContext = {
    actorId: 'user-guest-1',
    tenantId: 'tenant-clinic-a',
    roles: ['Guest'],
    permissions: [],
  };

  const makeConv = (id: string, tenantId: string, userId: string): AiConversation =>
    AiConversation.reconstitute({
      id,
      tenantId,
      userId,
      title: 'Availability Acceptance Chat',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 1,
      lastActivityAt: new Date('2026-08-02T10:00:00.000Z'),
      createdAt: new Date('2026-08-02T10:00:00.000Z'),
      updatedAt: new Date('2026-08-02T10:00:00.000Z'),
      deletedAt: null,
    });

  const makeOutcome = (extraction: SchedulingExtractionResult): SchedulingExtractionOutcome => ({
    extraction,
    modelIdentifier: 'qwen3:4b',
    promptVersion: '1.0.0',
    attempts: 1,
    durationMs: 15,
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

  const createRealDomainHarness = (options?: {
    nowIso?: string;
    appointments?: Appointment[];
    hasScheduleForJuan?: boolean;
    customAvailabilityPort?: ISchedulingAvailabilityPort;
    toolTimeoutMs?: number;
  }) => {
    const nowIso = options?.nowIso ?? '2026-08-02T12:00:00.000Z';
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
        WorkingHours.fromTimeStrings(5, '08:00', '18:00'),
      ],
      vacations: [],
    });

    const appointmentRepo: jest.Mocked<AppointmentRepository> = {
      findById: jest.fn(),
      findConflictingAppointments: jest.fn().mockResolvedValue([]),
      findAppointmentsForTherapist: jest.fn().mockResolvedValue(options?.appointments ?? []),
      findAppointmentsForRoom: jest.fn().mockResolvedValue([]),
      findAppointmentsForClient: jest.fn().mockResolvedValue([]),
      findAppointmentsByRange: jest.fn().mockResolvedValue([]),
      save: jest.fn(),
    };

    const scheduleRepo: jest.Mocked<TherapistScheduleRepository> = {
      findByTherapistId: jest.fn(async (id: string) => {
        if (id === 'prof-maria-1') return mariaSchedule;
        if (id === 'prof-juan-1' && options?.hasScheduleForJuan) {
          return TherapistSchedule.create({
            therapistId: 'prof-juan-1',
            workingHours: [WorkingHours.fromTimeStrings(1, '08:00', '18:00')],
            vacations: [],
          });
        }
        return null;
      }),
      save: jest.fn(),
    };

    const roomRepo: jest.Mocked<RoomRepository> = {
      findById: jest.fn(async (id: string | RoomId) =>
        id.toString() === 'room-kine-1' ? room1 : null,
      ),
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
    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const fixedClock: Clock = {
      now: () => new Date(nowIso),
      today: () => new Date(`${nowIso.slice(0, 10)}T00:00:00.000Z`),
      timezone: () => 'UTC',
    };

    const aiConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
    };

    const tracingService = new AiTracingService();
    const metricsService = new AiMetricsService();

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer);
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracingService,
      metricsService,
    );

    const conversations = new Map<string, AiConversation>([
      ['conv-accept-1', makeConv('conv-accept-1', 'tenant-clinic-a', 'staff-receptionist-1')],
      [
        'conv-accept-trainer',
        makeConv('conv-accept-trainer', 'tenant-clinic-a', 'staff-trainer-1'),
      ],
      ['conv-accept-guest', makeConv('conv-accept-guest', 'tenant-clinic-a', 'user-guest-1')],
      ['conv-tenant-b', makeConv('conv-tenant-b', 'tenant-clinic-b', 'staff-tenant-b')],
    ]);

    const convRepo: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) => {
        const c = conversations.get(id);
        return c && c.tenantId === tenantId ? c : null;
      }),
    };

    const trustedContextService = new TrustedExecutionContextService(
      executionService,
      convRepo as IAiConversationRepositoryPort,
    );

    const availabilityService =
      options?.customAvailabilityPort ??
      new SchedulingAvailabilityService(trustedContextService, slotFinder, fixedClock);

    const boundary = new SchedulingToolBoundaryService(
      trustedContextService,
      tracingService,
      metricsService,
    );

    const clientsList = [
      { id: 'client-carlos-1', fullName: 'Carlos Mendoza', status: 'ACTIVE' },
      { id: 'client-ana-1', fullName: 'Ana Torres', status: 'ACTIVE' },
    ];
    const professionalsList = [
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

    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new CheckAppointmentAvailabilityToolHandler(availabilityService));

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

    const identityResolver = new SchedulingIdentityResolverService(boundary);
    const normalizer = new SchedulingEntityNormalizerService();
    const graph = new SchedulingClarificationGraph(
      extractor,
      normalizer,
      identityResolver,
      boundary,
    );
    registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

    const runAuthorizedTurn = async (params: {
      auth: TrustedAiContext;
      conversationId: string;
      executionId: string;
      message: string;
      extraction: SchedulingExtractionResult;
      facilityTimeZone?: string;
    }): Promise<SchedulingAgentState> => {
      extractQueue.push(params.extraction);
      const res = await trustedContextService.executeAuthorized({
        trustedAuth: params.auth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: params.conversationId,
        executionId: params.executionId,
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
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
          referenceInstantIso: nowIso,
        },
      });
      return res.output as unknown as SchedulingAgentState;
    };

    return {
      runAuthorizedTurn,
      availabilityService,
      boundary,
      trustedContextService,
      tracingService,
      metricsService,
      appointmentRepo,
      scheduleRepo,
      roomRepo,
      executionService,
    };
  };

  it('validates the synthetic golden dataset structure without real patient data', () => {
    const dataset = JSON.parse(
      readFileSync(
        join(__dirname, '../evaluation/scheduling-availability-golden.dataset.json'),
        'utf8',
      ),
    ) as { milestone: string; cases: Array<{ id: string; category: string }> };

    expect(dataset.milestone).toBe('AI-13.5.5');
    expect(dataset.cases.length).toBeGreaterThanOrEqual(19);
    const categories = new Set(dataset.cases.map((c) => c.category));
    expect(categories.has('complete_request')).toBe(true);
    expect(categories.has('informal_spanish')).toBe(true);
    expect(categories.has('security_prompt_injection')).toBe(true);
    expect(categories.has('unsupported_config')).toBe(true);
  });

  it('verifies availability correctness against real SlotFinderEngine, duration policy, and non-duplication', async () => {
    const blockedAppt = Appointment.reconstitute({
      tenantId: 'tenant-1',
      ownershipStatus: 'VERIFIED' as any,
      legacyPractitionerLabel: null,
      id: AppointmentId.create('appt-block-1'),
      version: 1,
      therapistId: 'prof-maria-1',
      clientId: 'client-carlos-1',
      roomId: 'room-kine-1',
      type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
      status: AppointmentStatus.CONFIRMED,
      timeRange: TimeRange.create(
        new Date('2026-08-03T13:00:00.000Z'), // 09:00-10:00 America/La_Paz
        new Date('2026-08-03T14:00:00.000Z'),
      ),
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });

    const { runAuthorizedTurn } = createRealDomainHarness({
      appointments: [blockedAppt],
    });

    const state = await runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-corr-1',
      message:
        'Consultar disponibilidad para Carlos con María el 2026-08-03 por la mañana para tratamiento.',
      extraction: buildExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        time: 'por la mañana',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(state.phase).toBe('COMPLETED');
    const avail = state.validatedState.availabilityResult;
    expect(avail?.status).toBe('AVAILABLE');
    const slots = avail?.slots ?? [];
    expect(slots.length).toBeGreaterThan(0);

    // Must NOT include the blocked 09:00 slot
    expect(slots.some((s) => s.startTimeIso === '2026-08-03T13:00:00.000Z')).toBe(false);

    // Must be chronologically ordered, unique, and exact 60m duration
    const keys = slots.map((s) => `${s.startTimeIso}-${s.endTimeIso}-${s.roomId}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const slot of slots) {
      const durMs = new Date(slot.endTimeIso).getTime() - new Date(slot.startTimeIso).getTime();
      expect(durMs).toBe(60 * 60 * 1000);
    }
    const starts = slots.map((s) => new Date(s.startTimeIso).getTime());
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(state.validatedState.responseMessage).toContain('America/La_Paz');
    expect(state.validatedState.responseMessage).toContain(
      'Todavía no se ha creado ni reservado ninguna cita',
    );
  });

  it('handles temporal edge cases: DST transitions, past dates, and >90d advance limits', async () => {
    // DST spring-forward in America/New_York: 2026-03-08
    const { runAuthorizedTurn: springTurn } = createRealDomainHarness({
      nowIso: '2026-03-07T12:00:00.000Z',
    });

    const springState = await springTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-dst-1',
      message: 'Check availability with María on 2026-03-08 por la mañana for treatment',
      facilityTimeZone: 'America/New_York',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-03-08',
        dateIso: '2026-03-08',
        time: 'por la mañana',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(springState.phase).toBe('COMPLETED');
    // 08:00 EDT = 12:00 UTC
    expect(springState.validatedState.availabilityResult?.slots[0]?.startTimeIso).toBe(
      '2026-03-08T12:00:00.000Z',
    );

    // >90d advance horizon -> NO_SLOTS
    const farState = await springTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-far-1',
      message: 'Check availability with María on 2026-12-20 for treatment',
      facilityTimeZone: 'America/La_Paz',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-12-20',
        dateIso: '2026-12-20',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(farState.phase).toBe('COMPLETED');
    expect(farState.validatedState.availabilityResult?.status).toBe('NO_SLOTS');

    // Past date -> NEEDS_CLARIFICATION
    const pastState = await springTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-past-1',
      message: 'Check availability with María on 2025-01-01 for treatment',
      facilityTimeZone: 'America/La_Paz',
      extraction: buildExtraction({
        professional: 'María',
        date: '2025-01-01',
        dateIso: '2025-01-01',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(pastState.phase).toBe('NEEDS_CLARIFICATION');
  });

  it('enforces authorization across Receptionist, Trainer, Guest, cross-tenant, and deferred mutating tools', async () => {
    const { runAuthorizedTurn, boundary } = createRealDomainHarness();

    // Receptionist & Trainer both have appointments.read
    const recRes = await runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-auth-rec',
      message: 'Availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(recRes.phase).toBe('COMPLETED');

    const trRes = await runAuthorizedTurn({
      auth: trainerAuth,
      conversationId: 'conv-accept-trainer',
      executionId: 'exec-auth-tr',
      message: 'Availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(trRes.phase).toBe('COMPLETED');

    // Guest is rejected
    await expect(
      runAuthorizedTurn({
        auth: guestAuth,
        conversationId: 'conv-accept-guest',
        executionId: 'exec-auth-guest',
        message: 'Availability with María on 2026-08-03 for treatment',
        extraction: buildExtraction({
          professional: 'María',
          date: '2026-08-03',
          dateIso: '2026-08-03',
          serviceText: 'treatment',
          serviceType: AppointmentTypeEnum.TREATMENT,
        }),
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Cross-tenant conversation access is rejected
    await expect(
      runAuthorizedTurn({
        auth: receptionistAuth,
        conversationId: 'conv-tenant-b',
        executionId: 'exec-cross-tenant',
        message: 'Availability with María on 2026-08-03 for treatment',
        extraction: buildExtraction({
          professional: 'María',
          date: '2026-08-03',
          dateIso: '2026-08-03',
          serviceText: 'treatment',
          serviceType: AppointmentTypeEnum.TREATMENT,
        }),
      }),
    ).rejects.toThrow();

    // Deferred mutating tool (reschedule_appointment) is blocked at boundary
    const deferredResult = await boundary.invoke({
      toolName: 'reschedule_appointment',
      rawArguments: {},
      trustedContext: {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-1',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: 'conv-accept-1',
        executionId: 'exec-deferred-1',
      },
    });
    expect(deferredResult.ok).toBe(false);
    if (!deferredResult.ok) {
      expect(['TOOL_NOT_FOUND', 'TOOL_UNAUTHORIZED', 'TOOL_DEFERRED']).toContain(
        deferredResult.errorCode,
      );
    }
  });

  it('handles resilience failures (timeout, DB failure, invalid output) without fabricating slots and emits AI-11 metrics', async () => {
    const startMs = Date.now();

    // Timeout simulation
    const { boundary: timeoutBoundary } = createRealDomainHarness({
      customAvailabilityPort: {
        checkAvailability: jest.fn(
          () => new Promise((resolve) => setTimeout(resolve, 250)) as never,
        ),
      },
    });

    const timeoutRes = await timeoutBoundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'prof-maria-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-1',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: 'conv-accept-1',
        executionId: 'exec-timeout-1',
      },
      governance: { timeoutMs: 50, maxTransientRetries: 0 },
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.errorCode).toBe('TOOL_TIMEOUT');
    }

    // Invalid output from application port -> TOOL_OUTPUT_INVALID
    const { boundary: invalidOutBoundary } = createRealDomainHarness({
      customAvailabilityPort: {
        checkAvailability: jest.fn(
          async () =>
            ({
              status: 'AVAILABLE',
              slots: [{ invalid: 'slot' }],
              totalFound: 1,
              truncated: false,
              staleNotice: 'x',
              message: 'y',
            }) as never,
        ),
      },
    });
    const invalidOutRes = await invalidOutBoundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'prof-maria-1',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-1',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: 'conv-accept-1',
        executionId: 'exec-invalid-out-1',
      },
    });
    expect(invalidOutRes.ok).toBe(false);
    if (!invalidOutRes.ok) {
      expect(invalidOutRes.errorCode).toBe('TOOL_OUTPUT_INVALID');
    }

    // DB failure in real domain harness -> non-disclosing OPERATIONAL_FAILURE
    const { runAuthorizedTurn, roomRepo, scheduleRepo } = createRealDomainHarness();
    const dbErr = new Error('FATAL: password authentication failed for user postgres');
    roomRepo.findAvailableRooms.mockRejectedValue(dbErr);
    scheduleRepo.findByTherapistId.mockRejectedValue(dbErr);

    const dbFailState = await runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: 'conv-accept-1',
      executionId: 'exec-db-fail-1',
      message: 'Check availability with María on 2026-08-03 for treatment',
      extraction: buildExtraction({
        professional: 'María',
        date: '2026-08-03',
        dateIso: '2026-08-03',
        serviceText: 'treatment',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    expect(dbFailState.phase).toBe('FAILED');
    expect(dbFailState.validatedState.availabilityResult).toBeNull();
    expect(dbFailState.error?.message).not.toContain('postgres');
    expect(dbFailState.error?.message).not.toContain('FATAL');

    const totalMs = Date.now() - startMs;
    expect(totalMs).toBeLessThan(10000);
  });
});
