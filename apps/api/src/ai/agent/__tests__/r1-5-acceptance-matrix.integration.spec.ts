import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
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

describe('R1.5 — Remediation 1 End-to-End Acceptance Matrix & Security', () => {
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
    const professionals = [
      { id: 'p-maria-1', displayName: 'Lic. María Pérez', role: 'Therapist' },
      { id: 'p-maria-2', displayName: 'Lic. María Gómez', role: 'Therapist' },
    ];
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => ({ items: clients, total: 1 }),
      getClientById: async ({ clientId }) => clients.find((c) => c.id === clientId) ?? null,
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: async ({ query }) => {
        const q = query.trim().toLowerCase();
        const items = professionals.filter((p) => p.displayName.toLowerCase().includes(q));
        return { items, total: items.length };
      },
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
      tenantId: 'tenant-r15',
      facilityId: null,
      authorizedFacilityIds: [],
      roles: ['Receptionist'],
      permissions,
    };

    return { apptRepo, continuityService, turnRouter, auth };
  }

  function makeExtraction(
    intent: 'CREATE_APPOINTMENT' | 'RESCHEDULE_APPOINTMENT' | 'CANCEL_APPOINTMENT' | 'UNKNOWN',
    opts?: { prof?: string; date?: string; time?: string },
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
            rawMention: 'Carlos López',
            normalizedName: 'Carlos López',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: opts?.prof ?? 'María Pérez',
            normalizedName: opts?.prof ?? 'María Pérez',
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

  it('validates professional candidate selection, malformed structured action rejection, and permission revocation', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT', { prof: 'María' }))
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const { apptRepo, continuityService, turnRouter, auth } = await buildHarness(extractorMock);
    const convId = `conv-r15-prof-${randomUUID()}`;

    // Turn 1: Ambiguous professional ("María") -> 2 candidates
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
    expect(t1.executionResult.output?.validatedState.clarification?.field).toBe(
      'assignedProfessional',
    );
    expect(t1.executionResult.output?.validatedState.clarification?.candidateOptions).toHaveLength(
      2,
    );

    // Malformed structured action is rejected cleanly without falling back to NL
    const malformed = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't-malformed',
      userMessageId: 'u-malformed',
      userPrompt: 'Sí, confirmo la reserva',
      userMessageMetadata: {
        schedulingAction: { actionType: 'CONFIRM_OPERATION', operationId: 123 },
      },
      canonicalHistory: [],
      attemptId: 'a-mal',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(malformed.outcome).toBe('FAILED');
    expect(malformed.errorCode).toBe('INVALID_SCHEDULING_ACTION');

    // Valid SELECT_CANDIDATE for PROFESSIONAL -> prepares booking proposal
    const t2 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: convId,
      turnId: 't2',
      userMessageId: 'u2',
      userPrompt: 'Lic. María Pérez',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'SELECT_CANDIDATE',
          entityRole: 'PROFESSIONAL',
          candidateId: 'p-maria-1',
        },
      },
      canonicalHistory: [],
      attemptId: 'a2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    const proposal = t2.metadata['schedulingInteraction'] as {
      kind: string;
      operationId: string;
      proposalHash: string;
    };
    expect(proposal.kind).toBe('PROPOSAL_CONFIRMATION');

    // Concurrent confirmation + confirmation: only 1 appointment created
    const [cA, cB] = await Promise.all([
      turnRouter.executeSchedulingTurn({
        tenantId: auth.tenantId,
        conversationId: convId,
        turnId: 't4a',
        userMessageId: 'u4a',
        userPrompt: 'Confirmo',
        userMessageMetadata: {
          schedulingAction: {
            actionType: 'CONFIRM_OPERATION',
            operationId: proposal.operationId,
            proposalHash: proposal.proposalHash,
          },
        },
        canonicalHistory: [],
        attemptId: 'a4a',
        attemptNumber: 1,
        actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
      }),
      turnRouter.executeSchedulingTurn({
        tenantId: auth.tenantId,
        conversationId: convId,
        turnId: 't4b',
        userMessageId: 'u4b',
        userPrompt: 'Confirmo',
        userMessageMetadata: {
          schedulingAction: {
            actionType: 'CONFIRM_OPERATION',
            operationId: proposal.operationId,
            proposalHash: proposal.proposalHash,
          },
        },
        canonicalHistory: [],
        attemptId: 'a4b',
        attemptNumber: 1,
        actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
      }),
    ]);
    expect([cA.metadata['schedulingInteraction'], cB.metadata['schedulingInteraction']]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'OPERATION_RESULT', outcome: 'CREATED' }),
      ]),
    );
    expect(apptRepo.store.size).toBe(1);

    // Permission revocation before confirmation blocks execution on a fresh proposal
    extractorMock.mockResolvedValueOnce(makeExtraction('CREATE_APPOINTMENT', { time: '11:00' }));
    const revokedConv = `conv-r15-revoked-${randomUUID()}`;
    const rev1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: revokedConv,
      turnId: 'tr-1',
      userMessageId: 'ur-1',
      executionId: 'er-1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Agenda cita para Carlos López con María Pérez el 2026-12-20 a las 11:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const revOp = rev1.executionResult.output?.validatedState.bookingOperation;
    expect(revOp).toBeDefined();
    const revoked = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: revokedConv,
      turnId: 't3-revoked',
      userMessageId: 'u3-revoked',
      userPrompt: 'Confirmo',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: revOp!.operationId,
          proposalHash: revOp!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'a3-rev',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: ['Guest'], permissions: [] },
    });
    expect(revoked.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_ERROR', errorCode: 'UNAUTHORIZED' }),
    );
    expect(apptRepo.store.size).toBe(1);
  });

  it('validates structured CONFIRM_OPERATION and REJECT_OPERATION for RESCHEDULE and CANCEL', async () => {
    const extractorMock = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction('RESCHEDULE_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValueOnce(
        makeExtraction('CANCEL_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValueOnce(
        makeExtraction('CANCEL_APPOINTMENT', { date: '2026-12-21', time: '11:00' }),
      )
      .mockResolvedValue(makeExtraction('UNKNOWN'));

    const { apptRepo, continuityService, turnRouter, auth } = await buildHarness(extractorMock);
    const seed = Appointment.create({
      tenantId: 'tenant-r15',
      id: AppointmentId.create('appt-r15-1'),
      clientId: 'c-carlos',
      therapistId: 'p-maria-1',
      roomId: 'room-1',
      timeRange: TimeRange.create(
        new Date('2026-12-20T14:00:00.000Z'),
        new Date('2026-12-20T14:45:00.000Z'),
      ),
      type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
    });
    await apptRepo.save(seed);

    // 1. Structured CONFIRM_OPERATION for RESCHEDULE
    const reschedConv = `conv-r15-resched-${randomUUID()}`;
    const r1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: reschedConv,
      turnId: 'r1',
      userMessageId: 'ru1',
      executionId: 're1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Reprograma la cita de Carlos López para el 2026-12-21 a las 11:00',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const reschedOp = r1.executionResult.output?.validatedState.rescheduleOperation;
    expect(reschedOp?.status).toBe('READY_FOR_CONFIRMATION');

    const r2 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: reschedConv,
      turnId: 'r2',
      userMessageId: 'ru2',
      userPrompt: 'Confirmo el cambio',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: reschedOp!.operationId,
          proposalHash: reschedOp!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'ra2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(r2.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_RESULT', outcome: 'RESCHEDULED' }),
    );

    // 2. Structured REJECT_OPERATION for CANCEL
    const cancelRejConv = `conv-r15-crej-${randomUUID()}`;
    const cr1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: cancelRejConv,
      turnId: 'cr1',
      userMessageId: 'cru1',
      executionId: 'cre1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Cancela la cita de Carlos López del 2026-12-21',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const cancelOp1 = cr1.executionResult.output?.validatedState.cancelOperation;
    expect(cancelOp1?.status).toBe('READY_FOR_CONFIRMATION');

    const cr2 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: cancelRejConv,
      turnId: 'cr2',
      userMessageId: 'cru2',
      userPrompt: 'Rechazar',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'REJECT_OPERATION',
          operationId: cancelOp1!.operationId,
          proposalHash: cancelOp1!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'cra2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(cr2.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'PROPOSAL_CONFIRMATION', status: 'REJECTED' }),
    );
    expect((await apptRepo.findById('appt-r15-1'))?.status).toBe(AppointmentStatus.RESCHEDULED);

    // 3. Structured CONFIRM_OPERATION for CANCEL
    const cancelConfConv = `conv-r15-cconf-${randomUUID()}`;
    const cc1 = await continuityService.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: cancelConfConv,
      turnId: 'cc1',
      userMessageId: 'ccu1',
      executionId: 'cce1',
      requiredPermissions: auth.permissions,
      turnInput: {
        currentMessage: 'Cancela la cita de Carlos López del 2026-12-21',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    const cancelOp2 = cc1.executionResult.output?.validatedState.cancelOperation;
    expect(cancelOp2?.status).toBe('READY_FOR_CONFIRMATION');

    const cc2 = await turnRouter.executeSchedulingTurn({
      tenantId: auth.tenantId,
      conversationId: cancelConfConv,
      turnId: 'cc2',
      userMessageId: 'ccu2',
      userPrompt: 'Confirmo la cancelación',
      userMessageMetadata: {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: cancelOp2!.operationId,
          proposalHash: cancelOp2!.proposalHash,
        },
      },
      canonicalHistory: [],
      attemptId: 'cca2',
      attemptNumber: 1,
      actorContext: { userId: auth.actorId, roles: auth.roles, permissions: auth.permissions },
    });
    expect(cc2.metadata['schedulingInteraction']).toEqual(
      expect.objectContaining({ kind: 'OPERATION_RESULT', outcome: 'CANCELLED' }),
    );
    expect((await apptRepo.findById('appt-r15-1'))?.status).toBe(AppointmentStatus.CANCELLED);
  });

  it('enforces architectural boundary: SchedulingClarificationGraph has no Prisma imports', () => {
    const graphPath = path.resolve(__dirname, '../graphs/scheduling-clarification.graph.ts');
    const source = fs.readFileSync(graphPath, 'utf8');
    expect(source).not.toMatch(/@prisma\/client|PrismaService/);
  });
});
