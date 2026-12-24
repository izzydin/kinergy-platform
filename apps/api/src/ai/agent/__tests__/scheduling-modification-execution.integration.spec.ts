import { randomUUID } from 'crypto';
import {
  Appointment,
  AppointmentId,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  CancellationPolicy,
  CancelAppointmentHandler,
  ConflictDetectionService,
  GetAppointmentByIdHandler,
  RescheduleAppointmentHandler,
  ReschedulePolicy,
  Room,
  RoomId,
  RoomRepository,
  TherapistSchedule,
  TherapistScheduleRepository,
  TimeRange,
  WorkingHours,
} from '@kinergy-platform/core';
import { PrismaAppointmentRepository } from '@kinergy-platform/core/server';
import { PrismaClient } from '@prisma/client';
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
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import { RescheduleAppointmentToolHandler } from '../tools/reschedule-appointment.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

function makeContext(
  overrides: Partial<TrustedGraphExecutionContext> = {},
): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-rec-mod-1',
    tenantId: 'tenant-mod-test',
    facilityId: 'facility-mod-test',
    roles: ['Receptionist'],
    permissions: [...(SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? []), PERMISSIONS.USERS.READ],
    conversationId: `conv-mod-${Date.now()}`,
    executionId: `exec-mod-${Date.now()}`,
    ...overrides,
  };
}

class InMemoryRoomRepo implements RoomRepository {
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

describe('AI-13.7.5 Mutation Execution, Idempotency & Recovery (PostgreSQL)', () => {
  jest.setTimeout(30000);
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
        tenantId: 'tenant-mod-test',
        id: AppointmentId.create(id),
        clientId: 'client-mod-1',
        therapistId: 'therapist-mod-1',
        roomId: 'room-mod-1',
        type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
        timeRange: TimeRange.create(start, end),
      },
      fixedClock,
    );
    await apptRepo.save(appt);
    createdAppointmentIds.push(id);
    return { apptRepo, id };
  }

  async function buildServices(apptRepo: PrismaAppointmentRepository) {
    const roomRepo = new InMemoryRoomRepo();
    await roomRepo.save(
      Room.create({ id: RoomId.create('room-mod-1'), name: 'Box 1', capacity: 1 }),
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
    const getByIdHandler = new GetAppointmentByIdHandler(apptRepo);
    const operationStore = new PrismaSchedulingBookingOperationStoreAdapter(prismaService);

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn().mockResolvedValue({
        items: [{ id: 'client-mod-1', fullName: 'Carlos Mod', status: 'ACTIVE' }],
        total: 1,
      }),
      getClientById: jest
        .fn()
        .mockImplementation(async ({ clientId }) =>
          clientId === 'client-mod-1'
            ? { id: 'client-mod-1', fullName: 'Carlos Mod', status: 'ACTIVE' }
            : null,
        ),
    };
    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      getProfessionalById: jest.fn().mockResolvedValue({
        id: 'therapist-mod-1',
        displayName: 'María Mod',
        role: 'Therapist',
      }),
    };

    const executionService = new SchedulingModificationExecutionService(
      rescheduleHandler,
      cancelHandler,
      getByIdHandler,
      clientLookup,
      fixedClock,
      operationStore,
    );

    const trustedContextService = new TrustedExecutionContextService({} as never);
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
      undefined,
      undefined,
      undefined,
      rescheduleTool,
      cancelTool,
    );

    return {
      executionService,
      operationStore,
      boundary,
      registry,
      getByIdHandler,
      clientLookup,
      professionalLookup,
      conflictService,
      roomRepo,
    };
  }

  it('executes confirmed reschedule & cancel via real handlers, enforces idempotency, and blocks direct LLM tool calls', async () => {
    const { apptRepo, id: apptId } = await seedAppointment();
    const { executionService, boundary, registry } = await buildServices(apptRepo);
    const lifecycle = new SchedulingModificationOperationLifecycle();
    const ctx = makeContext();

    // LLM cannot discover or invoke mutating tools directly
    const llmTools = registry.getChatToolDefinitions().map((d) => d.name);
    expect(llmTools).not.toContain('reschedule_appointment');
    expect(llmTools).not.toContain('cancel_appointment');

    const directBlocked = await boundary.invoke({
      toolName: 'reschedule_appointment',
      rawArguments: {},
      trustedContext: ctx,
    });
    expect(directBlocked.ok).toBe(false);

    // 1. Confirmed Reschedule
    const rsProposal = lifecycle.createRescheduleProposal({
      originalAppointment: {
        appointmentId: apptId,
        expectedVersion: 1,
        status: 'SCHEDULED',
        clientId: 'client-mod-1',
        clientDisplayLabel: 'Carlos Mod',
        therapistId: 'therapist-mod-1',
        therapistDisplayLabel: 'María Mod',
        roomId: 'room-mod-1',
        serviceType: AppointmentTypeEnum.FOLLOW_UP,
        facilityId: ctx.facilityId ?? null,
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T15:00:00.000Z',
        durationMinutes: 60,
      },
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-mod-1',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    createdOperationIds.push(rsProposal.operationId);

    const confirmedRs = lifecycle.confirmRescheduleOperation({
      operation: rsProposal,
      confirmation: {
        operationId: rsProposal.operationId,
        proposalHash: rsProposal.proposalHash,
        expectedVersion: 1,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    expect(confirmedRs.ok).toBe(true);
    if (!confirmedRs.ok) return;

    const rsResult = await executionService.executeConfirmedReschedule({
      operation: confirmedRs.operation,
      trustedContext: ctx,
    });
    expect(rsResult.status).toBe('RESCHEDULED');
    expect(rsResult.appointmentVersion).toBe(2);
    expect(rsResult.appointmentStatus).toBe('RESCHEDULED');

    // Duplicate reschedule returns ALREADY_COMPLETED without incrementing version
    const rsDup = await executionService.executeConfirmedReschedule({
      operation: confirmedRs.operation,
      trustedContext: ctx,
    });
    expect(rsDup.status).toBe('ALREADY_COMPLETED');
    expect((await apptRepo.findById(apptId))?.version).toBe(2);

    // 2. Confirmed Cancel on version 2
    const cnProposal = lifecycle.createCancelProposal({
      originalAppointment: {
        ...rsProposal.originalAppointment,
        expectedVersion: 2,
        status: 'RESCHEDULED',
        startTimeIso: '2026-12-21T15:00:00.000Z',
        endTimeIso: '2026-12-21T16:00:00.000Z',
      },
      reason: 'Cliente canceló',
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    createdOperationIds.push(cnProposal.operationId);

    const confirmedCn = lifecycle.confirmCancelOperation({
      operation: cnProposal,
      confirmation: {
        operationId: cnProposal.operationId,
        proposalHash: cnProposal.proposalHash,
        expectedVersion: 2,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    expect(confirmedCn.ok).toBe(true);
    if (!confirmedCn.ok) return;

    const cnResult = await executionService.executeConfirmedCancel({
      operation: confirmedCn.operation,
      trustedContext: ctx,
    });
    expect(cnResult.status).toBe('CANCELLED');
    expect(cnResult.appointmentStatus).toBe('CANCELLED');
    const persisted = await apptRepo.findById(apptId);
    expect(persisted?.status).toBe('CANCELLED');
    expect(persisted?.cancellationReason).toBe('Cliente canceló');
  });

  it('prevents race between concurrent reschedule & cancel and reconciles OUTCOME_UNKNOWN', async () => {
    const { apptRepo, id: apptId } = await seedAppointment();
    const { executionService } = await buildServices(apptRepo);
    const lifecycle = new SchedulingModificationOperationLifecycle();
    const ctx = makeContext();

    const baseSnap = {
      appointmentId: apptId,
      expectedVersion: 1,
      status: 'SCHEDULED' as const,
      clientId: 'client-mod-1',
      clientDisplayLabel: 'Carlos Mod',
      therapistId: 'therapist-mod-1',
      therapistDisplayLabel: 'María Mod',
      roomId: 'room-mod-1',
      serviceType: AppointmentTypeEnum.FOLLOW_UP,
      facilityId: ctx.facilityId ?? null,
      facilityTimeZone: 'America/La_Paz',
      startTimeIso: '2026-12-20T14:00:00.000Z',
      endTimeIso: '2026-12-20T15:00:00.000Z',
      durationMinutes: 60,
    };

    const rsOp = lifecycle.createRescheduleProposal({
      originalAppointment: baseSnap,
      proposedChanges: {
        newStartTimeIso: '2026-12-21T15:00:00.000Z',
        newEndTimeIso: '2026-12-21T16:00:00.000Z',
        newRoomId: 'room-mod-1',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    const cnOp = lifecycle.createCancelProposal({
      originalAppointment: baseSnap,
      reason: 'Carrera concurrente',
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    createdOperationIds.push(rsOp.operationId, cnOp.operationId);

    const confRs = lifecycle.confirmRescheduleOperation({
      operation: rsOp,
      confirmation: {
        operationId: rsOp.operationId,
        proposalHash: rsOp.proposalHash,
        expectedVersion: 1,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    const confCn = lifecycle.confirmCancelOperation({
      operation: cnOp,
      confirmation: {
        operationId: cnOp.operationId,
        proposalHash: cnOp.proposalHash,
        expectedVersion: 1,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    if (!confRs.ok || !confCn.ok) throw new Error('Expected valid confirmations');

    const [r1, r2] = await Promise.all([
      executionService.executeConfirmedReschedule({
        operation: confRs.operation,
        trustedContext: ctx,
      }),
      executionService.executeConfirmedCancel({
        operation: confCn.operation,
        trustedContext: ctx,
      }),
    ]);

    const statuses = [r1.status, r2.status];
    // Exactly one succeeded and the other saw stale/ineligible/already-cancelled state
    expect(statuses.filter((s) => s === 'RESCHEDULED' || s === 'CANCELLED').length).toBe(1);
    expect(
      statuses.some(
        (s) =>
          s === 'STALE_APPOINTMENT_STATE' ||
          s === 'ALREADY_CANCELLED' ||
          s === 'APPOINTMENT_NOT_ELIGIBLE',
      ),
    ).toBe(true);

    // Reconciliation of OUTCOME_UNKNOWN after appointment was already updated
    const { id: appt2Id } = await seedAppointment();
    const { executionService: exec2 } = await buildServices(apptRepo);
    const rs2 = lifecycle.createRescheduleProposal({
      originalAppointment: { ...baseSnap, appointmentId: appt2Id },
      proposedChanges: {
        newStartTimeIso: '2026-12-21T16:00:00.000Z',
        newEndTimeIso: '2026-12-21T17:00:00.000Z',
        newRoomId: 'room-mod-1',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    createdOperationIds.push(rs2.operationId);
    const confRs2 = lifecycle.confirmRescheduleOperation({
      operation: rs2,
      confirmation: {
        operationId: rs2.operationId,
        proposalHash: rs2.proposalHash,
        expectedVersion: 1,
        actorId: ctx.actorId,
        tenantId: ctx.tenantId,
        facilityId: ctx.facilityId ?? null,
        confirmedAtIso: referenceInstantIso,
        utterance: 'Sí',
      },
      trustedContext: ctx,
      now: new Date(referenceInstantIso),
    });
    if (!confRs2.ok) throw new Error('Expected valid confirmation');
    await exec2.executeConfirmedReschedule({ operation: confRs2.operation, trustedContext: ctx });

    const reconciled = await exec2.reconcileRescheduleOperation({
      operation: { ...confRs2.operation, status: 'OUTCOME_UNKNOWN' },
      trustedContext: ctx,
    });
    expect(reconciled.status).toBe('ALREADY_COMPLETED');
  });

  it('executes full 2-turn PostgreSQL-checkpointed cancellation through SchedulingClarificationGraph', async () => {
    const { apptRepo, id: apptId } = await seedAppointment();
    const { boundary, getByIdHandler, clientLookup, professionalLookup } =
      await buildServices(apptRepo);

    const discoveryService = new SchedulingAppointmentDiscoveryService(
      getByIdHandler,
      { execute: jest.fn().mockResolvedValue({ isSuccess: true, getValue: () => [] }) } as never,
      clientLookup,
      professionalLookup,
      fixedClock,
    );
    boundary.registerTool(new FindAppointmentsToolHandler(discoveryService));

    const base = createEmptySchedulingExtractionResult();
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest
        .fn()
        .mockResolvedValueOnce({
          extraction: {
            ...base,
            intentClassification: { ...base.intentClassification, intent: 'CANCEL_APPOINTMENT' },
            entities: {
              ...base.entities,
              beneficiary: {
                status: 'PRESENT',
                rawMention: 'Carlos',
                normalizedName: 'Carlos',
                ambiguityNote: null,
              },
              reason: { status: 'PRESENT', rawMention: 'Viaje de trabajo' },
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

    // Mock find_appointments by clientId to return our seeded PostgreSQL appointment
    jest.spyOn(discoveryService, 'discoverAppointments').mockImplementation(async () => ({
      outcome: 'UNIQUE_MATCH',
      appointments: [
        {
          appointmentId: apptId,
          status: 'SCHEDULED',
          serviceType: AppointmentTypeEnum.FOLLOW_UP,
          serviceDisplayLabel: 'Sesión de Seguimiento',
          clientId: 'client-mod-1',
          clientDisplayLabel: 'Carlos Mod',
          therapistId: 'therapist-mod-1',
          therapistDisplayLabel: 'María Mod',
          roomId: 'room-mod-1',
          facilityId: 'facility-mod-test',
          facilityTimeZone: 'America/La_Paz',
          startTimeIso: '2026-12-20T14:00:00.000Z',
          endTimeIso: '2026-12-20T15:00:00.000Z',
          durationMinutes: 60,
          version: (await apptRepo.findById(apptId))?.version ?? 1,
        },
      ],
      totalMatched: 1,
      truncated: false,
      hasMore: false,
      message: 'Found 1 matching appointment.',
    }));

    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      new SchedulingIdentityResolverService(boundary),
      boundary,
    );

    const checkpointer = new PrismaLangGraphCheckpointerAdapter(prismaService);
    const compiled = graph.buildAndCompile(checkpointer.getCheckpointer());
    const threadId = `thread-mod-e2e-${Date.now()}`;
    createdThreadIds.push(threadId);
    const ctx = makeContext({ conversationId: threadId });

    const turn1 = await compiled.invoke(
      {
        phase: 'INITIALIZING',
        intent: 'UNKNOWN',
        conversationRef: { conversationId: threadId, lastTurnId: null, lastUserMessageId: null },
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
          thread_id: threadId,
          tenantId: ctx.tenantId,
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'Cancela la cita de Carlos por viaje de trabajo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn1.phase).toBe('AWAITING_CONFIRMATION');
    if (turn1.validatedState.cancelOperation?.operationId) {
      createdOperationIds.push(turn1.validatedState.cancelOperation.operationId);
    }

    const turn2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: threadId,
          tenantId: ctx.tenantId,
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn2.phase).toBe('COMPLETED');
    expect(turn2.validatedState.cancelOperation?.status).toBe('SUCCEEDED');
    const finalAppt = await apptRepo.findById(apptId);
    expect(finalAppt?.status).toBe('CANCELLED');
    expect(finalAppt?.cancellationReason).toBe('Viaje de trabajo');
  });
});
