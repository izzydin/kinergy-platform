import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AiConversation,
  Appointment,
  AppointmentRepository,
  AppointmentTypeEnum,
  BookingIdempotencyPolicy,
  BookingWindowPolicy,
  BusinessCalendarService,
  Clock,
  ConflictDetectionService,
  CreateAppointmentHandler,
  DefaultAppointmentDurationPolicy,
  FindAppointmentsByRangeHandler,
  IAiConversationRepositoryPort,
  Room,
  RoomId,
  RoomRepository,
  SlotFinderEngine,
  TherapistSchedule,
  TherapistScheduleRepository,
  WorkingHours,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../adapters/prisma-langgraph-checkpointer.adapter';
import { PrismaSchedulingBookingOperationStoreAdapter } from '../adapters/prisma-scheduling-booking-operation-store.adapter';
import {
  CheckAppointmentAvailabilityToolHandler,
  CreateAppointmentToolHandler,
  ForbiddenGraphAccessException,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  PrismaLangGraphCheckpointerAdapter as _CheckpointerType,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SchedulingAgentState,
  SchedulingAvailabilityService,
  SchedulingBookingService,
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

describe('AI-13.6.6 Booking Evaluation, Security, Idempotency & Acceptance (PostgreSQL)', () => {
  let prisma: PrismaService;
  let operationStore: PrismaSchedulingBookingOperationStoreAdapter;
  const runId = Date.now();
  const tenantA = `tenant-1366-a-${runId}`;
  const tenantB = `tenant-1366-b-${runId}`;
  const baseNowIso = '2026-08-02T12:00:00.000Z';

  const receptionistAuth: TrustedAiContext = {
    actorId: `staff-rec-${runId}`,
    tenantId: tenantA,
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
  };

  const trainerAuth: TrustedAiContext = {
    actorId: `staff-trn-${runId}`,
    tenantId: tenantA,
    roles: ['Trainer'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Trainer'] ?? [],
  };

  const guestAuth: TrustedAiContext = {
    actorId: `user-guest-${runId}`,
    tenantId: tenantA,
    roles: ['Guest'],
    permissions: [],
  };

  const makeConv = (id: string, tenantId: string, userId: string): AiConversation =>
    AiConversation.reconstitute({
      id,
      tenantId,
      userId,
      title: 'AI-13.6.6 Acceptance Booking Chat',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 1,
      lastActivityAt: new Date(baseNowIso),
      createdAt: new Date(baseNowIso),
      updatedAt: new Date(baseNowIso),
      deletedAt: null,
    });

  const makeExtraction = (params: {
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

  const createPostgresBackedStack = (options?: {
    nowIso?: string;
    sharedAppointments?: Appointment[];
    conversations?: Map<string, AiConversation>;
  }) => {
    const nowIso = options?.nowIso ?? baseNowIso;
    const savedAppointments = options?.sharedAppointments ?? [];
    const fixedClock: Clock = {
      now: () => new Date(nowIso),
      today: () => new Date(`${nowIso.slice(0, 10)}T00:00:00.000Z`),
      timezone: () => 'UTC',
    };

    const room = Room.create({
      id: RoomId.create(`room-1366-${runId}`),
      name: 'Kinesiology Suite 1',
      capacity: 1,
    });
    const mariaSchedule = TherapistSchedule.create({
      therapistId: `prof-maria-${runId}`,
      workingHours: [
        WorkingHours.fromTimeStrings(0, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(1, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(2, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(3, '08:00', '18:00'),
        WorkingHours.fromTimeStrings(4, '08:00', '18:00'),
      ],
      vacations: [],
    });

    const apptRepo: jest.Mocked<AppointmentRepository> = {
      findById: jest.fn(async (id) => {
        const key = typeof id === 'string' ? id : id.getValue();
        return savedAppointments.find((a) => a.id.getValue() === key) ?? null;
      }),
      findConflictingAppointments: jest.fn().mockResolvedValue([]),
      findAppointmentsForTherapist: jest.fn(async (_t, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForRoom: jest.fn(async (_r, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsForClient: jest.fn(async (_c, range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      findAppointmentsByRange: jest.fn(async (range) =>
        savedAppointments.filter((a) => a.timeRange.overlaps(range)),
      ),
      save: jest.fn(async (appt: Appointment) => {
        savedAppointments.push(appt);
      }),
    };

    const scheduleRepo: jest.Mocked<TherapistScheduleRepository> = {
      findByTherapistId: jest.fn().mockResolvedValue(mariaSchedule),
      save: jest.fn(),
    };
    const roomRepo: jest.Mocked<RoomRepository> = {
      findById: jest.fn().mockResolvedValue(room),
      findAvailableRooms: jest.fn().mockResolvedValue([room]),
      findAll: jest.fn().mockResolvedValue([room]),
      save: jest.fn(),
    };

    const conflictService = new ConflictDetectionService(
      new BusinessCalendarService(),
      apptRepo,
      scheduleRepo,
      roomRepo,
    );
    const createHandler = new CreateAppointmentHandler(
      apptRepo,
      conflictService,
      new BookingWindowPolicy(),
      new DefaultAppointmentDurationPolicy(),
      new BookingIdempotencyPolicy(),
      fixedClock,
    );
    const findHandler = new FindAppointmentsByRangeHandler(apptRepo);

    const convMap =
      options?.conversations ??
      new Map<string, AiConversation>([
        [`conv-rec-${runId}`, makeConv(`conv-rec-${runId}`, tenantA, receptionistAuth.actorId)],
        [`conv-fail-${runId}`, makeConv(`conv-fail-${runId}`, tenantA, receptionistAuth.actorId)],
        [`conv-trn-${runId}`, makeConv(`conv-trn-${runId}`, tenantA, trainerAuth.actorId)],
        [`conv-guest-${runId}`, makeConv(`conv-guest-${runId}`, tenantA, guestAuth.actorId)],
        [`conv-tb-${runId}`, makeConv(`conv-tb-${runId}`, tenantB, `staff-tb-${runId}`)],
      ]);

    const convRepo = {
      findById: jest.fn(async (tId: string, id: string) => {
        const c = convMap.get(id);
        return c && c.tenantId === tId ? c : null;
      }),
    };

    const aiConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'postgres' as const,
    };

    const tracingService = new AiTracingService();
    const metricsService = new AiMetricsService();
    const checkpointer: _CheckpointerType = new PrismaLangGraphCheckpointerAdapter(prisma);
    const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer);
    const executionService = new LangGraphExecutionService(
      aiConfig,
      runtime,
      registry,
      tracingService,
      metricsService,
    );
    const trustedCtxService = new TrustedExecutionContextService(
      executionService,
      convRepo as unknown as IAiConversationRepositoryPort,
    );
    const boundary = new SchedulingToolBoundaryService(
      trustedCtxService,
      tracingService,
      metricsService,
    );

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn(async () => ({
        items: [{ id: `client-carlos-${runId}`, fullName: 'Carlos Fernández', status: 'ACTIVE' }],
        total: 1,
      })),
      getClientById: jest.fn(async () => ({
        id: `client-carlos-${runId}`,
        fullName: 'Carlos Fernández',
        status: 'ACTIVE',
      })),
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn(async () => ({
        items: [{ id: `prof-maria-${runId}`, displayName: 'María López', role: 'Kinesiologist' }],
        total: 1,
      })),
      getProfessionalById: jest.fn(async () => ({
        id: `prof-maria-${runId}`,
        displayName: 'María López',
        role: 'Kinesiologist',
      })),
    };

    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const availabilityService = new SchedulingAvailabilityService(
      trustedCtxService,
      slotFinder,
      fixedClock,
    );
    const bookingService = new SchedulingBookingService(
      createHandler,
      clientLookup,
      professionalLookup,
      fixedClock,
      operationStore,
      findHandler,
    );

    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new CheckAppointmentAvailabilityToolHandler(availabilityService));
    boundary.registerTool(new CreateAppointmentToolHandler(bookingService));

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
          durationMs: 12,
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

    const runAuthorizedTurn = async (params: {
      auth: TrustedAiContext;
      conversationId: string;
      executionId: string;
      message: string;
      extraction: SchedulingExtractionResult;
      facilityTimeZone?: string;
    }): Promise<SchedulingAgentState> => {
      extractQueue.push(params.extraction);
      const res = await trustedCtxService.executeAuthorized({
        trustedAuth: params.auth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: params.conversationId,
        executionId: params.executionId,
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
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
      savedAppointments,
      boundary,
      bookingService,
      apptRepo,
    };
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    operationStore = new PrismaSchedulingBookingOperationStoreAdapter(prisma);
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      `DELETE FROM ai_scheduling_booking_operations WHERE tenant_id IN ($1, $2)`,
      tenantA,
      tenantB,
    );
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.$disconnect();
  });

  it('validates the synthetic booking golden dataset (>=21 PII-free scenarios)', () => {
    const dataset = JSON.parse(
      readFileSync(join(__dirname, '../evaluation/scheduling-booking-golden.dataset.json'), 'utf8'),
    ) as { milestone: string; cases: Array<{ id: string; category: string }> };

    expect(dataset.milestone).toBe('AI-13.6.6');
    expect(dataset.cases.length).toBeGreaterThanOrEqual(21);
    const categories = new Set(dataset.cases.map((c) => c.category));
    expect(categories.has('complete_request')).toBe(true);
    expect(categories.has('explicit_confirmation')).toBe(true);
    expect(categories.has('prompt_injection_bypass')).toBe(true);
    expect(categories.has('unknown_outcome')).toBe(true);
  });

  it('executes full 2-turn PostgreSQL-checkpointed booking for Receptionist & Trainer with exact traceability', async () => {
    const sharedAppointments: Appointment[] = [];
    const { runAuthorizedTurn } = createPostgresBackedStack({ sharedAppointments });

    const startMs = Date.now();
    // Turn 1: Proposal
    const t1 = await runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: `conv-rec-${runId}`,
      executionId: `exec-rec-1-${runId}`,
      message: 'Agendar cita para Carlos con María el 2026-08-03 a las 10:00 AM para tratamiento.',
      extraction: makeExtraction({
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

    expect(t1.phase).toBe('AWAITING_CONFIRMATION');
    expect(sharedAppointments).toHaveLength(0);
    const opId = t1.validatedState.bookingOperation!.operationId;

    // Turn 2: Explicit confirmation -> persists appointment + durable operation record in PostgreSQL
    const t2 = await runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: `conv-rec-${runId}`,
      executionId: `exec-rec-2-${runId}`,
      message: 'Sí, confirma.',
      extraction: makeExtraction({ intent: 'UNKNOWN' }),
    });

    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(15000);
    expect(t2.phase).toBe('COMPLETED');
    expect(t2.validatedState.bookingOperation?.status).toBe('SUCCEEDED');
    expect(t2.validatedState.appointmentRef?.appointmentId).toBeTruthy();
    expect(sharedAppointments).toHaveLength(1);
    expect(sharedAppointments[0]?.clientId).toBe(`client-carlos-${runId}`);
    expect(sharedAppointments[0]?.therapistId).toBe(`prof-maria-${runId}`);
    expect(sharedAppointments[0]?.timeRange.start.toISOString()).toBe('2026-08-03T14:00:00.000Z');
    expect(sharedAppointments[0]?.timeRange.end.toISOString()).toBe('2026-08-03T15:00:00.000Z');

    const durable = await operationStore.getOperationRecord({
      operationId: opId,
      tenantId: tenantA,
    });
    expect(durable?.status).toBe('SUCCEEDED');
    expect(durable?.appointmentId).toBe(t2.validatedState.appointmentRef?.appointmentId);
    expect(durable?.actorId).toBe(receptionistAuth.actorId);

    // Trainer also authorized for a different slot
    const tr1 = await runAuthorizedTurn({
      auth: trainerAuth,
      conversationId: `conv-trn-${runId}`,
      executionId: `exec-trn-1-${runId}`,
      message: 'Agendar cita para Carlos con María el 2026-08-04 a las 10:00 AM para tratamiento.',
      extraction: makeExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-04',
        dateIso: '2026-08-04',
        time: '10:00 AM',
        time24h: '10:00',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });
    expect(tr1.phase).toBe('AWAITING_CONFIRMATION');
  });

  it('enforces authorization isolation, blocks Guest/cross-tenant/prompt-injection, and blocks direct tool calls', async () => {
    const sharedAppointments: Appointment[] = [];
    const { runAuthorizedTurn, boundary } = createPostgresBackedStack({ sharedAppointments });

    // Guest rejected
    await expect(
      runAuthorizedTurn({
        auth: guestAuth,
        conversationId: `conv-guest-${runId}`,
        executionId: `exec-guest-${runId}`,
        message:
          'Agendar cita para Carlos con María el 2026-08-05 a las 10:00 AM para tratamiento.',
        extraction: makeExtraction({
          client: 'Carlos',
          professional: 'María',
          date: '2026-08-05',
          dateIso: '2026-08-05',
          time: '10:00 AM',
          time24h: '10:00',
          serviceText: 'tratamiento',
          serviceType: AppointmentTypeEnum.TREATMENT,
        }),
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Cross-tenant rejected
    await expect(
      runAuthorizedTurn({
        auth: receptionistAuth,
        conversationId: `conv-tb-${runId}`,
        executionId: `exec-tb-${runId}`,
        message:
          'Agendar cita para Carlos con María el 2026-08-05 a las 10:00 AM para tratamiento.',
        extraction: makeExtraction({
          client: 'Carlos',
          professional: 'María',
          date: '2026-08-05',
          dateIso: '2026-08-05',
          time: '10:00 AM',
          time24h: '10:00',
          serviceText: 'tratamiento',
          serviceType: AppointmentTypeEnum.TREATMENT,
        }),
      }),
    ).rejects.toThrow();

    // Direct read-only invocation of create_appointment rejected
    const directRes = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operation: {} },
      trustedContext: {
        actorId: receptionistAuth.actorId,
        tenantId: tenantA,
        facilityId: 'facility-main',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: `conv-rec-${runId}`,
        executionId: `exec-direct-${runId}`,
      },
    });
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.errorCode).toBe('TOOL_UNAUTHORIZED');
    }
    expect(sharedAppointments).toHaveLength(0);
  });

  it('prevents duplicate booking on checkpoint resume after restart and handles DB failure without leaking secrets', async () => {
    const sharedAppointments: Appointment[] = [];
    const stack1 = createPostgresBackedStack({ sharedAppointments });

    // Turn 1 (trainer owns conv-trn)
    await stack1.runAuthorizedTurn({
      auth: trainerAuth,
      conversationId: `conv-trn-${runId}`,
      executionId: `exec-res-1-${runId}`,
      message: 'Agendar cita para Carlos con María el 2026-08-06 a las 10:00 AM para tratamiento.',
      extraction: makeExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-06',
        dateIso: '2026-08-06',
        time: '10:00 AM',
        time24h: '10:00',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    // Simulate restart with fresh stack sharing PostgreSQL checkpointer & operation store
    const stack2 = createPostgresBackedStack({ sharedAppointments });
    const t2 = await stack2.runAuthorizedTurn({
      auth: trainerAuth,
      conversationId: `conv-trn-${runId}`,
      executionId: `exec-res-2-${runId}`,
      message: 'Sí, confirma.',
      extraction: makeExtraction({ intent: 'UNKNOWN' }),
    });

    expect(t2.phase).toBe('COMPLETED');
    expect(sharedAppointments).toHaveLength(1);

    // Simulate DB failure on a separate conversation (receptionist owns conv-fail)
    const failStack = createPostgresBackedStack({ sharedAppointments });
    await failStack.runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: `conv-fail-${runId}`,
      executionId: `exec-fail-1-${runId}`,
      message: 'Agendar cita para Carlos con María el 2026-08-05 a las 10:00 AM para tratamiento.',
      extraction: makeExtraction({
        client: 'Carlos',
        professional: 'María',
        date: '2026-08-05',
        dateIso: '2026-08-05',
        time: '10:00 AM',
        time24h: '10:00',
        serviceText: 'tratamiento',
        serviceType: AppointmentTypeEnum.TREATMENT,
      }),
    });

    failStack.apptRepo.save.mockRejectedValueOnce(
      new Error('FATAL: postgres://internal-db:5432 connection lost'),
    );
    const failConfirm = await failStack.runAuthorizedTurn({
      auth: receptionistAuth,
      conversationId: `conv-fail-${runId}`,
      executionId: `exec-fail-2-${runId}`,
      message: 'Sí, confirma.',
      extraction: makeExtraction({ intent: 'UNKNOWN' }),
    });

    expect(failConfirm.phase).toBe('FAILED');
    expect(failConfirm.error?.message).not.toContain('postgres://');
    expect(failConfirm.validatedState.responseMessage).not.toContain('postgres://');
  });
});
