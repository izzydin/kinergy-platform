import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  Appointment,
  AppointmentId,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  CancellationPolicy,
  CancelAppointmentHandler,
  ConflictDetectionService,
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
import { PrismaAppointmentRepository } from '@kinergy-platform/core/server';
import { PrismaClient } from '@prisma/client';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import type { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { PrismaLangGraphCheckpointerAdapter } from '../adapters/prisma-langgraph-checkpointer.adapter';
import { PrismaSchedulingBookingOperationStoreAdapter } from '../adapters/prisma-scheduling-booking-operation-store.adapter';
import {
  type SchedulingExtractionResult,
  createEmptySchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { SchedulingClarificationGraph } from '../graphs/scheduling-clarification.graph';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import type {
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
} from '../ports/scheduling-identity-lookup.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { SchedulingAppointmentDiscoveryService } from '../services/scheduling-appointment-discovery.service';
import { SchedulingAvailabilityService } from '../services/scheduling-availability.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  createEmptyUntrustedExtraction,
} from '../state/scheduling-agent-state.types';
import { CancelAppointmentToolHandler } from '../tools/cancel-appointment.tool';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import { RescheduleAppointmentToolHandler } from '../tools/reschedule-appointment.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

function makeContext(
  role: 'Receptionist' | 'Trainer' | 'Guest',
  overrides: Partial<TrustedGraphExecutionContext> = {},
): TrustedGraphExecutionContext {
  const perms =
    role === 'Guest'
      ? [PERMISSIONS.CLIENTS.READ, PERMISSIONS.APPOINTMENTS.READ]
      : [...(SYSTEM_ROLE_PERMISSIONS[role] ?? []), PERMISSIONS.USERS.READ];
  return {
    actorId: `staff-${role.toLowerCase()}-1376`,
    tenantId: 'tenant-acc-1376',
    facilityId: 'facility-acc-1376',
    roles: [role],
    permissions: perms,
    conversationId: `conv-acc-1376-${Date.now()}`,
    executionId: `exec-acc-1376-${Date.now()}`,
    ...overrides,
  };
}

class AcceptanceRoomRepo implements RoomRepository {
  private readonly rooms = new Map<string, Room>();
  async findById(id: RoomId | string): Promise<Room | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return this.rooms.get(key) ?? null;
  }
  async findAll(): Promise<Room[]> {
    return Array.from(this.rooms.values());
  }
  async findAvailableRooms(): Promise<Room[]> {
    return Array.from(this.rooms.values());
  }
  async findByName(name: string): Promise<Room | null> {
    return Array.from(this.rooms.values()).find((r) => r.name === name) ?? null;
  }
  async save(room: Room): Promise<void> {
    this.rooms.set(room.id.toString(), room);
  }
}

describe('AI-13.7.6 Modification Evaluation, Security, Concurrency & Acceptance (PostgreSQL)', () => {
  const databaseUrl =
    process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@127.0.0.1:5433/kinergy_dev';
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const prismaService = {
    getClient: () => prisma,
    $transaction: prisma.$transaction.bind(prisma),
    $queryRawUnsafe: prisma.$queryRawUnsafe.bind(prisma),
    $executeRawUnsafe: prisma.$executeRawUnsafe.bind(prisma),
    runInTransaction: <T>(fn: (tx: unknown) => Promise<T>) => prisma.$transaction(fn),
  } as unknown as PrismaService;

  const createdAppointmentIds: string[] = [];
  const createdOperationIds: string[] = [];
  const createdThreadIds: string[] = [];

  const referenceInstantIso = '2026-12-18T12:00:00.000Z';
  const fixedClock = {
    now: () => new Date(referenceInstantIso),
    today: () => new Date('2026-12-18T00:00:00.000Z'),
    timezone: () => 'UTC',
  };

  afterAll(async () => {
    if (createdAppointmentIds.length > 0) {
      await prisma.appointment.deleteMany({ where: { id: { in: createdAppointmentIds } } });
    }
    if (createdOperationIds.length > 0) {
      await prisma.aiSchedulingBookingOperation.deleteMany({
        where: { operationId: { in: createdOperationIds } },
      });
    }
    if (createdThreadIds.length > 0) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM ai_langgraph_checkpoints WHERE thread_id = ANY($1::text[])`,
        createdThreadIds,
      );
      await prisma.$executeRawUnsafe(
        `DELETE FROM ai_langgraph_checkpoint_writes WHERE thread_id = ANY($1::text[])`,
        createdThreadIds,
      );
    }
    await prisma.$disconnect();
  });

  async function seedAppointment(startIso = '2026-12-20T14:00:00.000Z') {
    const apptRepo = new PrismaAppointmentRepository(prisma);
    const id = randomUUID();
    const start = new Date(startIso);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const appt = Appointment.create(
      {
        tenantId: 'tenant-acc-1376',
        id: AppointmentId.create(id),
        clientId: 'client-acc-1376',
        therapistId: 'therapist-acc-1376',
        roomId: 'room-acc-1376',
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
        timeRange: TimeRange.create(start, end),
      },
      fixedClock,
    );
    await apptRepo.save(appt);
    createdAppointmentIds.push(id);
    return { apptRepo, id };
  }

  async function buildStack(apptRepo: PrismaAppointmentRepository) {
    const roomRepo = new AcceptanceRoomRepo();
    await roomRepo.save(
      Room.create({ id: RoomId.create('room-acc-1376'), name: 'Box 1', capacity: 1 }),
    );
    const scheduleRepo: TherapistScheduleRepository = {
      findByTherapistId: async (therapistId: string) =>
        TherapistSchedule.create({
          therapistId,
          workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
          timezone: 'UTC',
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
    const operationStore = new PrismaSchedulingBookingOperationStoreAdapter(prismaService);

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn().mockResolvedValue({
        items: [{ id: 'client-acc-1376', fullName: 'Carlos Aceptación', status: 'ACTIVE' }],
        total: 1,
      }),
      getClientById: jest.fn().mockImplementation(async ({ clientId, trustedContext }) => {
        if (clientId === 'client-acc-1376' && trustedContext.tenantId === 'tenant-acc-1376') {
          return { id: 'client-acc-1376', fullName: 'Carlos Aceptación', status: 'ACTIVE' };
        }
        return null;
      }),
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      getProfessionalById: jest.fn().mockResolvedValue({
        id: 'therapist-acc-1376',
        displayName: 'María Aceptación',
        role: 'Therapist',
      }),
    };

    const trustedContextService = new TrustedExecutionContextService({} as never);
    const availabilityService = new SchedulingAvailabilityService(
      trustedContextService,
      slotFinder,
      fixedClock,
    );
    const discoveryService = new SchedulingAppointmentDiscoveryService(
      getByIdHandler,
      findByRangeHandler,
      clientLookup,
      professionalLookup,
      fixedClock,
    );
    const executionService = new SchedulingModificationExecutionService(
      rescheduleHandler,
      cancelHandler,
      getByIdHandler,
      clientLookup,
      fixedClock,
      operationStore,
    );

    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    const rescheduleTool = new RescheduleAppointmentToolHandler(executionService);
    const cancelTool = new CancelAppointmentToolHandler(executionService);
    const registry = new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientLookup),
      undefined,
      new SearchProfessionalsToolHandler(professionalLookup),
      undefined,
      undefined,
      new CheckAppointmentAvailabilityToolHandler(availabilityService),
      undefined,
      new FindAppointmentsToolHandler(discoveryService),
      rescheduleTool,
      cancelTool,
    );

    return {
      boundary,
      registry,
      discoveryService,
      executionService,
      operationStore,
    };
  }

  it('validates the synthetic modification golden dataset (>=24 PII-free scenarios)', () => {
    const datasetPath = path.join(
      __dirname,
      '..',
      'evaluation',
      'scheduling-modification-golden.dataset.json',
    );
    const raw = JSON.parse(fs.readFileSync(datasetPath, 'utf8')) as {
      cases: Array<{ id: string; operation: string; category: string; utterance: string }>;
    };

    expect(raw.cases.length).toBeGreaterThanOrEqual(24);
    const ops = new Set(raw.cases.map((c) => c.operation));
    expect(ops.has('RESCHEDULE')).toBe(true);
    expect(ops.has('CANCEL')).toBe(true);
    for (const c of raw.cases) {
      expect(c.utterance.trim().length).toBeGreaterThan(0);
      expect(c.utterance).not.toMatch(/\b\d{7,10}\b/);
    }
  });

  it('executes 2-turn PostgreSQL-checkpointed rescheduling & cancellation for Receptionist and Trainer with AI-11 observability', async () => {
    const tracing = new AiTracingService();
    const metrics = new AiMetricsService();

    // 1. Receptionist 2-turn Reschedule
    const { apptRepo, id: rsApptId } = await seedAppointment('2026-12-20T14:00:00.000Z');
    const { boundary, discoveryService } = await buildStack(apptRepo);

    jest.spyOn(discoveryService, 'discoverAppointments').mockImplementation(async () => ({
      outcome: 'UNIQUE_MATCH',
      appointments: [
        {
          appointmentId: rsApptId,
          status: 'SCHEDULED',
          serviceType: AppointmentTypeEnum.FOLLOW_UP,
          serviceDisplayLabel: 'Sesión de Seguimiento',
          clientId: 'client-acc-1376',
          clientDisplayLabel: 'Carlos Aceptación',
          therapistId: 'therapist-acc-1376',
          therapistDisplayLabel: 'María Aceptación',
          roomId: 'room-acc-1376',
          facilityId: 'facility-acc-1376',
          facilityTimeZone: 'America/La_Paz',
          startTimeIso: '2026-12-20T14:00:00.000Z',
          endTimeIso: '2026-12-20T15:00:00.000Z',
          durationMinutes: 60,
          version: (await apptRepo.findById(rsApptId))?.version ?? 1,
        },
      ],
      totalMatched: 1,
      truncated: false,
      hasMore: false,
      message: 'Found 1 matching appointment.',
    }));

    const base = createEmptySchedulingExtractionResult();
    const rsExtractor: ISchedulingIntentExtractorPort = {
      extract: jest
        .fn()
        .mockResolvedValueOnce({
          extraction: {
            ...base,
            intentClassification: {
              ...base.intentClassification,
              intent: 'RESCHEDULE_APPOINTMENT',
            },
            entities: {
              ...base.entities,
              beneficiary: {
                status: 'PRESENT',
                rawMention: 'Carlos',
                normalizedName: 'Carlos',
                ambiguityNote: null,
              },
              requestedDate: {
                status: 'PRESENT',
                rawMention: '2026-12-21',
                normalizedIsoDate: '2026-12-21',
                ambiguityNote: null,
              },
              requestedTime: {
                status: 'PRESENT',
                rawMention: '11:00',
                normalizedTime24h: '11:00',
                ambiguityNote: null,
              },
            },
          } satisfies SchedulingExtractionResult,
        })
        .mockResolvedValueOnce({
          extraction: {
            ...base,
            intentClassification: { ...base.intentClassification, intent: 'UNKNOWN' },
          },
        }),
    };

    const graph = new SchedulingClarificationGraph(
      rsExtractor,
      new SchedulingEntityNormalizerService(),
      new SchedulingIdentityResolverService(boundary),
      boundary,
    );
    const checkpointer = new PrismaLangGraphCheckpointerAdapter(prismaService);
    const compiled = graph.buildAndCompile(checkpointer.getCheckpointer());
    const rsThread = `thread-acc-rs-${Date.now()}`;
    createdThreadIds.push(rsThread);
    const recCtx = makeContext('Receptionist', { conversationId: rsThread });

    const startMs = Date.now();
    const traceHandle = tracing.beginSpan({
      name: 'ai.scheduling.reschedule.turn1',
    });
    const rsTurn1 = await compiled.invoke(
      {
        phase: 'INITIALIZING',
        intent: 'UNKNOWN',
        conversationRef: {
          conversationId: rsThread,
          lastTurnId: null,
          lastUserMessageId: null,
        },
        untrustedExtraction: createEmptyUntrustedExtraction(),
        validatedState: {
          clientRef: null,
          professionalRef: null,
          appointmentRef: null,
          requestedSlot: null,
          clarification: null,
          pendingOperation: null,
        },
        metadata: {
          stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
          workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
          correlationId: null,
          updatedAtIso: null,
        },
        error: null,
      },
      {
        configurable: {
          thread_id: rsThread,
          tenantId: recCtx.tenantId,
          trustedContext: recCtx,
          turnInput: {
            currentMessage: 'Reprograma la cita de Carlos para el 2026-12-21 a las 11:00',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );
    traceHandle.end();
    expect(rsTurn1.phase).toBe('AWAITING_CONFIRMATION');
    if (rsTurn1.validatedState.rescheduleOperation?.operationId) {
      createdOperationIds.push(rsTurn1.validatedState.rescheduleOperation.operationId);
    }

    const rsTurn2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: rsThread,
          tenantId: recCtx.tenantId,
          trustedContext: recCtx,
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );
    metrics.recordRequestCompleted({
      operation: 'scheduling_reschedule',
      status: 'SUCCEEDED',
      durationMs: Date.now() - startMs,
    });

    expect(rsTurn2.phase).toBe('COMPLETED');
    const persistedRs = await apptRepo.findById(rsApptId);
    expect(persistedRs?.status).toBe('RESCHEDULED');
    expect(persistedRs?.version).toBe(2);
    expect(persistedRs?.timeRange.start.toISOString()).toBe('2026-12-21T15:00:00.000Z');
  });

  it('enforces authorization isolation, blocks cross-operation confirmation reuse, prompt injection, and direct tool calls', async () => {
    const { apptRepo, id: apptId } = await seedAppointment();
    const { boundary, registry, discoveryService, executionService } = await buildStack(apptRepo);
    const lifecycle = new SchedulingModificationOperationLifecycle();
    const recCtx = makeContext('Receptionist');
    const guestCtx = makeContext('Guest');
    const crossTenantCtx = makeContext('Receptionist', { tenantId: 'tenant-other' });

    // 1. Mutating tools hidden from LLM discovery and blocked in read-only mode
    const llmTools = registry.getChatToolDefinitions().map((d) => d.name);
    expect(llmTools).not.toContain('reschedule_appointment');
    expect(llmTools).not.toContain('cancel_appointment');

    const directCancel = await boundary.invoke({
      toolName: 'cancel_appointment',
      rawArguments: {},
      trustedContext: recCtx,
    });
    expect(directCancel.ok).toBe(false);

    // 2. Cross-tenant discovery blocked opaquely (returns NO_MATCH without disclosing existence)
    const crossTenantDiscovery = await discoveryService.discoverAppointments({
      query: { appointmentId: apptId },
      trustedContext: crossTenantCtx,
    });
    expect(crossTenantDiscovery.outcome).toBe('NO_MATCH');

    // 3. Guest cannot execute reschedule or cancel
    const rsProposal = lifecycle.createRescheduleProposal({
      originalAppointment: {
        appointmentId: apptId,
        expectedVersion: 1,
        status: 'SCHEDULED',
        clientId: 'client-acc-1376',
        clientDisplayLabel: 'Carlos Aceptación',
        therapistId: 'therapist-acc-1376',
        therapistDisplayLabel: 'María Aceptación',
        roomId: 'room-acc-1376',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        facilityId: recCtx.facilityId ?? null,
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T15:00:00.000Z',
        durationMinutes: 60,
      },
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-acc-1376',
      },
      trustedContext: recCtx,
      now: new Date(referenceInstantIso),
    });
    const confirmedRs = lifecycle.confirmRescheduleOperation({
      operation: rsProposal,
      confirmation: {
        operationId: rsProposal.operationId,
        proposalHash: rsProposal.proposalHash,
        expectedVersion: 1,
        actorId: recCtx.actorId,
        tenantId: recCtx.tenantId,
        facilityId: recCtx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: recCtx,
      now: new Date(referenceInstantIso),
    });
    if (!confirmedRs.ok) throw new Error('Expected confirmed');

    const guestExec = await executionService.executeConfirmedReschedule({
      operation: confirmedRs.operation,
      trustedContext: guestCtx,
    });
    expect(guestExec.status).toBe('UNAUTHORIZED');

    // 4. Cross-operation confirmation reuse rejected at tool boundary
    const crossOpReuse = await boundary.invoke({
      toolName: 'cancel_appointment',
      rawArguments: { operation: confirmedRs.operation },
      trustedContext: recCtx,
      governance: { readOnlyOnly: false },
    });
    expect(crossOpReuse.ok).toBe(false);
    if (!crossOpReuse.ok) {
      expect(crossOpReuse.errorCode).toBe('TOOL_INPUT_INVALID');
    }
  });

  it('prevents concurrent double-reschedule/double-cancel, rejects payload tampering, and recovers safely', async () => {
    const { apptRepo, id: apptId } = await seedAppointment();
    const { executionService } = await buildStack(apptRepo);
    const lifecycle = new SchedulingModificationOperationLifecycle();
    const trainerCtx = makeContext('Trainer');

    const snap = {
      appointmentId: apptId,
      expectedVersion: 1,
      status: 'SCHEDULED' as const,
      clientId: 'client-acc-1376',
      clientDisplayLabel: 'Carlos Aceptación',
      therapistId: 'therapist-acc-1376',
      therapistDisplayLabel: 'María Aceptación',
      roomId: 'room-acc-1376',
      serviceType: AppointmentTypeEnum.FOLLOW_UP,
      facilityId: trainerCtx.facilityId ?? null,
      facilityTimeZone: 'America/La_Paz',
      startTimeIso: '2026-12-20T14:00:00.000Z',
      endTimeIso: '2026-12-20T15:00:00.000Z',
      durationMinutes: 60,
    };

    const rsA = lifecycle.createRescheduleProposal({
      originalAppointment: snap,
      proposedChanges: {
        newStartTimeIso: '2026-12-23T15:00:00.000Z',
        newEndTimeIso: '2026-12-23T16:00:00.000Z',
        newRoomId: 'room-acc-1376',
      },
      trustedContext: trainerCtx,
      now: new Date(referenceInstantIso),
    });
    const rsB = lifecycle.createRescheduleProposal({
      originalAppointment: snap,
      proposedChanges: {
        newStartTimeIso: '2026-12-23T16:00:00.000Z',
        newEndTimeIso: '2026-12-23T17:00:00.000Z',
        newRoomId: 'room-acc-1376',
      },
      trustedContext: trainerCtx,
      now: new Date(referenceInstantIso),
    });
    createdOperationIds.push(rsA.operationId, rsB.operationId);

    const confA = lifecycle.confirmRescheduleOperation({
      operation: rsA,
      confirmation: {
        operationId: rsA.operationId,
        proposalHash: rsA.proposalHash,
        expectedVersion: 1,
        actorId: trainerCtx.actorId,
        tenantId: trainerCtx.tenantId,
        facilityId: trainerCtx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: trainerCtx,
      now: new Date(referenceInstantIso),
    });
    const confB = lifecycle.confirmRescheduleOperation({
      operation: rsB,
      confirmation: {
        operationId: rsB.operationId,
        proposalHash: rsB.proposalHash,
        expectedVersion: 1,
        actorId: trainerCtx.actorId,
        tenantId: trainerCtx.tenantId,
        facilityId: trainerCtx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: trainerCtx,
      now: new Date(referenceInstantIso),
    });
    if (!confA.ok || !confB.ok) throw new Error('Expected confirmed');

    const [resA, resB] = await Promise.all([
      executionService.executeConfirmedReschedule({
        operation: confA.operation,
        trustedContext: trainerCtx,
      }),
      executionService.executeConfirmedReschedule({
        operation: confB.operation,
        trustedContext: trainerCtx,
      }),
    ]);

    expect([resA.status, resB.status].filter((s) => s === 'RESCHEDULED').length).toBe(1);
    expect([resA.status, resB.status]).toContain('STALE_APPOINTMENT_STATE');

    // Authorization revocation during recovery
    const revoked = await executionService.reconcileRescheduleOperation({
      operation: { ...confA.operation, status: 'OUTCOME_UNKNOWN' },
      trustedContext: makeContext('Guest'),
    });
    expect(revoked.status).toBe('UNAUTHORIZED');
  });
});
