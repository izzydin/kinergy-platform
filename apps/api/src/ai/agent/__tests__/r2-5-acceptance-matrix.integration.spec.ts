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

describe('R2.5 — GAP-13.11-02 End-to-End Routing Acceptance Matrix', () => {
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
        errorCode?: string;
        slots?: Array<{ slotId: string }>;
        candidateOptions?: Array<{ id?: string; label?: string }>;
      }
    | undefined {
    return result.metadata['schedulingInteraction'] as
      | {
          kind?: string;
          operationType?: string;
          errorCode?: string;
          slots?: Array<{ slotId: string }>;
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
    reason?: string;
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
          ...(params.reason
            ? {
                reason: {
                  rawMention: params.reason,
                  normalizedReason: params.reason,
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
    langgraphEnabled?: boolean;
    omitRouter?: boolean;
    omitClassifier?: boolean;
    checkpointer?: InMemoryLangGraphCheckpointerAdapter;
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
    const checkpointer = params.checkpointer ?? new InMemoryLangGraphCheckpointerAdapter();

    const clients = [{ id: 'c-carlos', fullName: 'Carlos López', status: 'ACTIVE' as const }];
    const professionals = [{ id: 'p-maria', displayName: 'Lic. María Pérez', role: 'Therapist' }];
    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => ({ items: clients, total: clients.length }),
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
      langgraphEnabled: params.langgraphEnabled ?? true,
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
        answer: 'Respuesta clínica basada en evidencia [1].',
        grounded: true,
        sources: [
          {
            documentId: 'doc-1',
            documentTitle: 'Guía Clínica',
            chunkId: 'chunk-1',
            chunkIndex: 0,
            similarity: 0.91,
            excerpt: 'Protocolo de rehabilitación.',
            visibilityScope: 'CLINICAL',
          },
        ],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 12, finishReason: 'stop' },
      });
    const ragOrchestrator: IGenerateGroundedAnswerUseCase = { execute: ragExecuteFn };
    const adapter = new RAGTurnPipelineAdapter(
      ragOrchestrator,
      params.omitRouter ? undefined : turnRouter,
      params.omitClassifier ? undefined : routingClassifier,
      metrics,
    );

    const defaultPermissions = [
      ...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []),
      PERMISSIONS.USERS.READ,
    ];
    const makeCommand = (
      userPrompt: string,
      opts?: { convId?: string; metadata?: Record<string, unknown>; correlationId?: string },
    ): RAGTurnExecutionCommand => ({
      tenantId: 'tenant-r25',
      conversationId: opts?.convId ?? `conv-r25-${randomUUID()}`,
      turnId: `turn-${randomUUID()}`,
      attemptId: `att-${randomUUID()}`,
      attemptNumber: 1,
      userMessageId: `msg-${randomUUID()}`,
      userPrompt,
      userMessageMetadata: opts?.metadata,
      correlationId: opts?.correlationId ?? `corr-${randomUUID()}`,
      canonicalHistory: [],
      actorContext: {
        userId: 'staff-1',
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
    });

    return { adapter, apptRepo, metrics, ragExecuteFn, makeCommand };
  }

  it('completes end-to-end NL booking, availability, reschedule, and cancel journeys without metadata.schedulingAction', async () => {
    const extractorFn = jest
      .fn()
      // 1. NL booking + 2. NL confirmation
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
      // 3. NL availability
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'CHECK_AVAILABILITY',
          beneficiary: 'Carlos',
          professional: 'María',
          date: '2026-12-20',
          serviceType: 'Kinesiología',
        }),
      )
      // 4. NL reschedule + 5. NL confirmation
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'RESCHEDULE_APPOINTMENT',
          beneficiary: 'Carlos',
          professional: 'María',
          date: '2026-12-21',
          time: '11:00',
        }),
      )
      // 6. NL cancel + 7. NL confirmation
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'CANCEL_APPOINTMENT',
          beneficiary: 'Carlos',
          professional: 'María',
          date: '2026-12-21',
          reason: 'Paciente solicita cancelar',
        }),
      );

    const { adapter, apptRepo, metrics, ragExecuteFn, makeCommand } = await buildHarness({
      extractorFn,
    });
    const completedSpy = jest.spyOn(metrics, 'recordRequestCompleted');

    // Journey 1: NL Booking -> Proposal -> NL Confirmation -> Appointment created
    const bookConv = `conv-r25-book-${randomUUID()}`;
    const b1 = await adapter.executeTurn(
      makeCommand('Quiero agendar una cita para Carlos con María el 20 de diciembre a las 10.', {
        convId: bookConv,
      }),
    );
    expect(b1.outcome).toBe('SUCCESS');
    expect(getInteraction(b1)?.kind).toBe('PROPOSAL_CONFIRMATION');

    const b2 = await adapter.executeTurn(
      makeCommand('Sí, confirmo la reserva.', { convId: bookConv }),
    );
    expect(b2.outcome).toBe('SUCCESS');
    expect(getInteraction(b2)?.kind).toBe('OPERATION_RESULT');
    expect(apptRepo.store.size).toBe(1);

    // Journey 2: NL Availability
    const a1 = await adapter.executeTurn(
      makeCommand('¿Qué horarios tiene María el 20 de diciembre para Carlos?'),
    );
    expect(a1.outcome).toBe('SUCCESS');
    expect(getInteraction(a1)?.kind).toBe('AVAILABILITY_SLOTS');

    // Journey 3: NL Reschedule -> Proposal -> NL Confirmation
    const resConv = `conv-r25-res-${randomUUID()}`;
    const r1 = await adapter.executeTurn(
      makeCommand('Necesito mover la cita de Carlos con María al 21 de diciembre a las 11.', {
        convId: resConv,
      }),
    );
    expect(r1.outcome).toBe('SUCCESS');
    expect(getInteraction(r1)?.kind).toBe('PROPOSAL_CONFIRMATION');

    const r2 = await adapter.executeTurn(
      makeCommand('Sí, confirmo el cambio.', { convId: resConv }),
    );
    expect(r2.outcome).toBe('SUCCESS');
    expect(getInteraction(r2)?.kind).toBe('OPERATION_RESULT');

    // Journey 4: NL Cancel -> Proposal -> NL Confirmation
    const canConv = `conv-r25-can-${randomUUID()}`;
    const c1 = await adapter.executeTurn(
      makeCommand('Cancela la cita de Carlos del 21 de diciembre por favor.', { convId: canConv }),
    );
    expect(c1.outcome).toBe('SUCCESS');
    expect(getInteraction(c1)?.kind).toBe('PROPOSAL_CONFIRMATION');

    const c2 = await adapter.executeTurn(
      makeCommand('Sí, confirmo la cancelación.', { convId: canConv }),
    );
    expect(c2.outcome).toBe('SUCCESS');
    expect(getInteraction(c2)?.kind).toBe('OPERATION_RESULT');

    expect(ragExecuteFn).not.toHaveBeenCalled();
    expect(
      completedSpy.mock.calls.filter(
        ([call]) => call.operation === 'scheduling.routing.selected_scheduling',
      ).length,
    ).toBeGreaterThanOrEqual(7);
  });

  it('preserves ordinary RAG behavior (citations, abstention, no scheduling execution) and feature-flag compatibility', async () => {
    const ragExecuteFn = jest
      .fn()
      .mockResolvedValueOnce({
        answer: 'La kinesiología respiratoria mejora la ventilación [1].',
        grounded: true,
        sources: [
          {
            documentId: 'doc-1',
            documentTitle: 'Manual',
            chunkId: 'c1',
            chunkIndex: 0,
            similarity: 0.9,
            excerpt: 'Kinesiología respiratoria.',
            visibilityScope: 'CLINICAL',
          },
        ],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 8, finishReason: 'stop' },
      })
      .mockResolvedValueOnce({
        answer: 'No tengo suficiente contexto para responder.',
        grounded: false,
        sources: [],
        metadata: {
          model: 'qwen3:4b',
          retrievalCount: 0,
          latencyMs: 5,
          finishReason: 'INSUFFICIENT_EVIDENCE',
        },
      })
      .mockResolvedValueOnce({
        answer: 'Respuesta RAG con flag deshabilitado.',
        grounded: true,
        sources: [],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 5, finishReason: 'stop' },
      });

    const extractorFn = jest
      .fn()
      .mockResolvedValue(makeExtraction({ intent: 'UNKNOWN', isClear: true }));

    const enabledHarness = await buildHarness({
      extractorFn,
      ragExecuteFn,
      langgraphEnabled: true,
    });
    const groundedRes = await enabledHarness.adapter.executeTurn(
      enabledHarness.makeCommand('¿Para qué sirve la kinesiología respiratoria?'),
    );
    expect(groundedRes.outcome).toBe('SUCCESS');
    expect(groundedRes.isGrounded).toBe(true);
    expect(groundedRes.sources).toHaveLength(1);
    expect(getInteraction(groundedRes)).toBeUndefined();

    const abstainedRes = await enabledHarness.adapter.executeTurn(
      enabledHarness.makeCommand('¿Cuál es la política interna de vacaciones 2029?'),
    );
    expect(abstainedRes.outcome).toBe('ABSTAINED');
    expect(abstainedRes.isGrounded).toBe(false);

    // Feature flag disabled: routes directly to RAG without invoking classifier or scheduling graph
    const disabledHarness = await buildHarness({
      extractorFn,
      ragExecuteFn,
      langgraphEnabled: false,
    });
    const disabledRes = await disabledHarness.adapter.executeTurn(
      disabledHarness.makeCommand('Quiero agendar una cita.'),
    );
    expect(disabledRes.outcome).toBe('SUCCESS');
    expect(ragExecuteFn).toHaveBeenCalledTimes(3);
  });

  it('handles ambiguous, mixed-intent, and failure modes cleanly without cross-pipeline fallback', async () => {
    const extractorFn = jest
      .fn()
      .mockResolvedValueOnce(
        makeExtraction({
          intent: 'CREATE_APPOINTMENT',
          beneficiary: 'Carlos',
          isClear: true,
        }),
      )
      .mockRejectedValueOnce(
        new SchedulingExtractionException('EXTRACTION_TIMEOUT', 'LLM timeout'),
      );

    const { adapter, metrics, ragExecuteFn, makeCommand } = await buildHarness({ extractorFn });
    const completedSpy = jest.spyOn(metrics, 'recordRequestCompleted');
    const failedSpy = jest.spyOn(metrics, 'recordRequestFailed');

    // Mixed-intent scheduling + clinical question -> AMBIGUOUS clarification, no RAG/mutation
    const mixed = await adapter.executeTurn(
      makeCommand(
        'Quiero agendar una cita para Carlos y también saber qué ejercicios puedo hacer.',
      ),
    );
    expect(mixed.outcome).toBe('SUCCESS');
    expect(mixed.metadata.finishReason).toBe('routing_clarification');
    expect(ragExecuteFn).not.toHaveBeenCalled();

    // Classifier failure -> fail closed, no silent fallback to RAG
    const failed = await adapter.executeTurn(makeCommand('Agenda cita con María.'));
    expect(failed.outcome).toBe('FAILED');
    expect(failed.errorCode).toBe('ROUTING_CLASSIFICATION_FAILED');
    expect(ragExecuteFn).not.toHaveBeenCalled();

    // Classifier omitted when scheduling action is sent -> fails closed
    const noRouterHarness = await buildHarness({ extractorFn, omitRouter: true });
    const noRouterRes = await noRouterHarness.adapter.executeTurn(
      noRouterHarness.makeCommand('Confirmar', {
        metadata: {
          schedulingAction: {
            actionType: 'REJECT_OPERATION',
            operationId: 'op-1',
            proposalHash: 'h',
          },
        },
      }),
    );
    expect(noRouterRes.outcome).toBe('FAILED');
    expect(noRouterRes.errorCode).toBe('SCHEDULING_UNAVAILABLE');

    expect(
      completedSpy.mock.calls.some(
        ([call]) => call.operation === 'scheduling.routing.selected_ambiguous',
      ),
    ).toBe(true);
    expect(failedSpy.mock.calls.some(([call]) => call.operation === 'scheduling.routing')).toBe(
      true,
    );
  });
});
