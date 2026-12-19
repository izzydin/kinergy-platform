import { randomUUID } from 'crypto';
import {
  BusinessCalendarService,
  ConflictDetectionService,
  FindAppointmentsByRangeHandler,
  GetAppointmentByIdHandler,
  Room,
  RoomId,
  RoomRepository,
  SlotFinderEngine,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
  type Appointment,
  type AppointmentId,
  type AppointmentRepository,
  AppointmentTypeEnum,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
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
import { SchedulingAvailabilityService } from '../services/scheduling-availability.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

class BenchApptRepo implements AppointmentRepository {
  async save(): Promise<void> {}
  async findById(_id: AppointmentId | string): Promise<Appointment | null> {
    return null;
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

class BenchRoomRepo implements RoomRepository {
  private readonly room = Room.create({
    id: RoomId.create('room-bench'),
    name: 'Box 1',
    capacity: 1,
  });
  async findById(id: RoomId | string): Promise<Room | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return key === 'room-bench' ? this.room : null;
  }
  async findAll(): Promise<Room[]> {
    return [this.room];
  }
  async findAvailableRooms(): Promise<Room[]> {
    return [this.room];
  }
  async save(): Promise<void> {}
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

describe('AI-13.11.5 — Performance & Resource Validation (In-Process Deterministic Benchmark)', () => {
  it('measures sequential and concurrent scheduling graph orchestration latency and memory delta using AI-11/AI-13.9 instrumentation', async () => {
    const fixedClock = {
      now: () => new Date('2026-12-18T12:00:00.000Z'),
      today: () => new Date('2026-12-18T12:00:00.000Z'),
      timezone: () => 'America/La_Paz',
    };

    const apptRepo = new BenchApptRepo();
    const roomRepo = new BenchRoomRepo();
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
    const findByRange = new FindAppointmentsByRangeHandler(apptRepo);
    const getById = new GetAppointmentByIdHandler(apptRepo);
    void findByRange;
    void getById;

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: async () => ({
        items: [{ id: 'c-bench', fullName: 'Carlos Bench', status: 'ACTIVE' }],
        total: 1,
      }),
      getClientById: async () => ({ id: 'c-bench', fullName: 'Carlos Bench', status: 'ACTIVE' }),
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: async () => ({
        items: [{ id: 'p-bench', displayName: 'Lic. María Bench', role: 'Therapist' }],
        total: 1,
      }),
      getProfessionalById: async () => ({
        id: 'p-bench',
        displayName: 'Lic. María Bench',
        role: 'Therapist',
      }),
    };

    const conversationRepo = {
      findById: async (tenantId: string, conversationId: string) => ({
        id: { value: conversationId },
        tenantId,
        userId: 'staff-bench',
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
    );

    const baseExtraction = createEmptySchedulingExtractionResult();
    const extractor: ISchedulingIntentExtractorPort = {
      extract: async () => ({
        extraction: {
          ...baseExtraction,
          intentClassification: {
            intent: 'CHECK_AVAILABILITY',
            isClear: true,
            ambiguityReason: null,
          },
          entities: {
            ...baseExtraction.entities,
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
            serviceType: {
              rawMention: 'Kinesiología',
              normalizedType: AppointmentTypeEnum.FOLLOW_UP,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
          metadata: { ...baseExtraction.metadata, status: 'COMPLETE' },
        },
        modelIdentifier: 'deterministic-bench',
        promptVersion: '1',
        attempts: 1,
        durationMs: 1,
      }),
    };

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
      new InMemorySchedulingBookingOperationStoreAdapter(),
      metrics,
    );
    const turnRouter = new SchedulingTurnRouterService(continuityService);

    const permissions = [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ];
    const auth: TrustedAiContext = {
      actorId: 'staff-bench',
      tenantId: 'tenant-bench',
      facilityId: 'fac-bench',
      authorizedFacilityIds: ['fac-bench'],
      roles: ['Receptionist'],
      permissions,
    };

    // 1. Sequential baseline (N = 20 conversations)
    const seqDurations: number[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const res = await turnRouter.executeSchedulingTurn({
        tenantId: auth.tenantId,
        conversationId: `conv-seq-${i}-${randomUUID()}`,
        turnId: `t-${i}`,
        userMessageId: `u-${i}`,
        userPrompt: 'Disponibilidad con María el 2026-12-20',
        userMessageMetadata: {
          schedulingAction: {
            actionType: 'SELECT_CANDIDATE',
            entityRole: 'PROFESSIONAL',
            candidateId: 'p-bench',
          },
        },
        canonicalHistory: [],
        attemptId: `att-${i}`,
        attemptNumber: 1,
        actorContext: {
          userId: auth.actorId,
          roles: auth.roles,
          permissions: auth.permissions,
        },
      });
      seqDurations.push(performance.now() - start);
      expect(res.outcome).toBe('SUCCESS');
    }

    // 2. Concurrent burst (N = 10 distinct conversations in parallel)
    const burstStart = performance.now();
    const burstResults = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        continuityService.continueOrStartWorkflow({
          trustedAuth: auth,
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: `conv-burst-${i}-${randomUUID()}`,
          turnId: `bt-${i}`,
          userMessageId: `bu-${i}`,
          executionId: `be-${i}`,
          requiredPermissions: auth.permissions,
          turnInput: {
            currentMessage: 'Disponibilidad con María el 2026-12-20',
            facilityTimeZone: 'America/La_Paz',
          },
        }),
      ),
    );
    const burstTotalMs = performance.now() - burstStart;
    const heapAfter = process.memoryUsage().heapUsed;

    for (const r of burstResults) {
      expect(r.executionResult.status).toBe('COMPLETED');
    }

    const sorted = [...seqDurations].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);

    // Log observed in-process benchmark metrics for report traceability
    console.warn(
      `[AI-13.11.5 BENCHMARK] N=20 sequential p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms | N=10 concurrent burst total=${burstTotalMs.toFixed(2)}ms | heapDelta=${heapDeltaMb.toFixed(2)}MB`,
    );

    expect(p95).toBeLessThan(2000);
    expect(burstTotalMs).toBeLessThan(5000);
  });
});
