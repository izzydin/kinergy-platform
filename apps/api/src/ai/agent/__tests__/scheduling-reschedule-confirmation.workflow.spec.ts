import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentType,
  AppointmentTypeEnum,
  BusinessCalendarService,
  ConflictDetectionService,
  FindAppointmentsByRangeHandler,
  FindAppointmentsOptions,
  GetAppointmentByIdHandler,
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
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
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
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  createEmptyUntrustedExtraction,
} from '../state/scheduling-agent-state.types';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

class TestAppointmentRepo implements AppointmentRepository {
  private readonly store = new Map<string, Appointment>();

  async findById(id: AppointmentId | string): Promise<Appointment | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return this.store.get(key) ?? null;
  }

  async findBySeriesId(seriesId: string): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter((a) => a.seriesId === seriesId);
  }

  async findConflictingAppointments(
    therapistId: string,
    roomId: string,
    clientId: string,
    range: TimeRange,
    excludeAppointmentId?: string,
  ): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter(
      (a) =>
        a.id.getValue() !== excludeAppointmentId &&
        a.status !== 'CANCELLED' &&
        (a.therapistId === therapistId || a.roomId === roomId || a.clientId === clientId) &&
        a.timeRange.start < range.end &&
        a.timeRange.end > range.start,
    );
  }

  async findAppointmentsForTherapist(
    therapistId: string,
    range: TimeRange,
  ): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter(
      (a) =>
        a.therapistId === therapistId &&
        a.timeRange.start < range.end &&
        a.timeRange.end > range.start,
    );
  }

  async findAppointmentsForRoom(roomId: string, range: TimeRange): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter(
      (a) => a.roomId === roomId && a.timeRange.start < range.end && a.timeRange.end > range.start,
    );
  }

  async findAppointmentsForClient(clientId: string, range: TimeRange): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter(
      (a) =>
        a.clientId === clientId && a.timeRange.start < range.end && a.timeRange.end > range.start,
    );
  }

  async findAppointmentsByRange(
    range: TimeRange,
    options?: FindAppointmentsOptions,
  ): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter((a) => {
      if (a.timeRange.start >= range.end || a.timeRange.end <= range.start) return false;
      if (options?.clientId && a.clientId !== options.clientId) return false;
      if (options?.therapistId && a.therapistId !== options.therapistId) return false;
      if (options?.roomId && a.roomId !== options.roomId) return false;
      if (options?.status && a.status !== options.status) return false;
      return true;
    });
  }

  async save(appointment: Appointment): Promise<void> {
    this.store.set(appointment.id.getValue(), appointment);
  }
}

class TestRoomRepo implements RoomRepository {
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

function makeContext(
  overrides: Partial<TrustedGraphExecutionContext> = {},
): TrustedGraphExecutionContext {
  return {
    actorId: 'staff-rec-1',
    tenantId: 'tenant-1',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: [...(SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? []), PERMISSIONS.USERS.READ],
    conversationId: 'conv-rs-1',
    executionId: 'exec-rs-1',
    ...overrides,
  };
}

function makeExtraction(
  opts: {
    intent?: SchedulingExtractionResult['intentClassification']['intent'];
    client?: string;
    professional?: string;
    date?: string;
    time?: string;
  } = {},
): SchedulingExtractionResult {
  const base = createEmptySchedulingExtractionResult();
  return {
    ...base,
    intentClassification: {
      ...base.intentClassification,
      intent: opts.intent ?? 'RESCHEDULE_APPOINTMENT',
    },
    entities: {
      ...base.entities,
      beneficiary: opts.client
        ? {
            status: 'PRESENT',
            rawMention: opts.client,
            normalizedName: opts.client,
            ambiguityNote: null,
          }
        : base.entities.beneficiary,
      assignedProfessional: opts.professional
        ? {
            status: 'PRESENT',
            rawMention: opts.professional,
            normalizedName: opts.professional,
            ambiguityNote: null,
          }
        : base.entities.assignedProfessional,
      requestedDate: opts.date
        ? {
            status: 'PRESENT',
            rawMention: opts.date,
            normalizedIsoDate: opts.date,
            ambiguityNote: null,
          }
        : base.entities.requestedDate,
      requestedTime: opts.time
        ? {
            status: 'PRESENT',
            rawMention: opts.time,
            normalizedTime24h: opts.time,
            ambiguityNote: null,
          }
        : base.entities.requestedTime,
    },
  };
}

function makeInitialState(conversationId = 'conv-rs-1') {
  return {
    phase: 'INITIALIZING' as const,
    intent: 'UNKNOWN' as const,
    conversationRef: {
      conversationId,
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
  };
}

describe('Rescheduling Preparation & Confirmation Workflow (AI-13.7.3)', () => {
  const referenceInstantIso = '2026-12-18T12:00:00.000Z';
  const fixedClock = {
    now: () => new Date(referenceInstantIso),
    today: () => new Date('2026-12-18T00:00:00.000Z'),
    timezone: () => 'UTC',
  };

  async function buildHarness(opts: {
    appointments?: Appointment[];
    extractions: SchedulingExtractionResult[];
  }) {
    const apptRepo = new TestAppointmentRepo();
    const roomRepo = new TestRoomRepo();
    await roomRepo.save(Room.create({ id: RoomId.create('room-1'), name: 'Box 1', capacity: 1 }));

    const scheduleRepo: TherapistScheduleRepository = {
      findByTherapistId: async (therapistId: string) =>
        TherapistSchedule.create({
          therapistId,
          workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
          timezone: 'UTC',
        }),
      save: async () => undefined,
    };

    const seedAppts = opts.appointments ?? [
      Appointment.create(
        {
          tenantId: 'tenant-1',
          id: AppointmentId.create('appt-1'),
          clientId: 'client-1',
          therapistId: 'therapist-1',
          roomId: 'room-1',
          type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
          timeRange: TimeRange.create(
            new Date('2026-12-20T14:00:00.000Z'),
            new Date('2026-12-20T15:00:00.000Z'),
          ),
        },
        fixedClock,
      ),
    ];
    for (const a of seedAppts) {
      await apptRepo.save(a);
    }

    const calendar = new BusinessCalendarService();
    const conflictService = new ConflictDetectionService(
      calendar,
      apptRepo,
      scheduleRepo,
      roomRepo,
    );
    const slotFinder = new SlotFinderEngine(conflictService, roomRepo);
    const trustedContextService = new TrustedExecutionContextService({} as never);

    const availabilityService = new SchedulingAvailabilityService(
      trustedContextService,
      slotFinder,
      fixedClock,
    );

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn().mockImplementation(async ({ query }) => {
        if (query.toLowerCase().includes('carlos')) {
          return {
            items: [{ id: 'client-1', fullName: 'Carlos Fernández', status: 'ACTIVE' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      }),
      getClientById: jest.fn().mockImplementation(async ({ clientId }) => {
        if (clientId === 'client-1') {
          return { id: 'client-1', fullName: 'Carlos Fernández', status: 'ACTIVE' };
        }
        return null;
      }),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn().mockImplementation(async ({ query }) => {
        if (query.toLowerCase().includes('maría') || query.toLowerCase().includes('maria')) {
          return {
            items: [{ id: 'therapist-1', displayName: 'María Pérez', role: 'Therapist' }],
            total: 1,
          };
        }
        if (query.toLowerCase().includes('juan')) {
          return {
            items: [{ id: 'therapist-2', displayName: 'Juan López', role: 'Therapist' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      }),
      getProfessionalById: jest.fn().mockImplementation(async ({ professionalId }) => ({
        id: professionalId,
        displayName: professionalId === 'therapist-1' ? 'María Pérez' : 'Juan López',
        role: 'Therapist',
      })),
    };

    const discoveryService = new SchedulingAppointmentDiscoveryService(
      new GetAppointmentByIdHandler(apptRepo),
      new FindAppointmentsByRangeHandler(apptRepo),
      clientLookup,
      professionalLookup,
      fixedClock,
    );

    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new FindAppointmentsToolHandler(discoveryService));
    boundary.registerTool(new CheckAppointmentAvailabilityToolHandler(availabilityService));

    let callIdx = 0;
    const extractor: ISchedulingIntentExtractorPort = {
      extract: jest.fn().mockImplementation(async () => {
        const extraction = opts.extractions[Math.min(callIdx, opts.extractions.length - 1)]!;
        callIdx += 1;
        return { extraction };
      }),
    };

    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      new SchedulingIdentityResolverService(boundary),
      boundary,
    );

    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const compiled = graph.buildAndCompile(checkpointer.getCheckpointer());

    return { compiled, apptRepo };
  }

  it('prepares an immutable before-and-after reschedule proposal and confirms without mutating', async () => {
    const { compiled, apptRepo } = await buildHarness({
      extractions: [
        makeExtraction({ client: 'Carlos', date: '2026-12-20', time: '11:30' }),
        makeExtraction({ intent: 'UNKNOWN' }),
      ],
    });

    const ctx = makeContext();
    const turn1 = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-rs-1',
        trustedContext: ctx,
        turnInput: {
          currentMessage: 'Reprograma la cita de Carlos para el 2026-12-20 a las 11:30',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(turn1.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn1.validatedState.rescheduleOperation?.status).toBe('READY_FOR_CONFIRMATION');
    expect(turn1.validatedState.rescheduleOperation?.originalAppointment.expectedVersion).toBe(1);
    expect(turn1.validatedState.responseMessage).toContain('Cita actual:');
    expect(turn1.validatedState.responseMessage).toContain('Nuevo horario:');

    // Original appointment must remain untouched before execution
    const untouched = await apptRepo.findById('appt-1');
    expect(untouched?.version).toBe(1);
    expect(untouched?.timeRange.start.toISOString()).toBe('2026-12-20T14:00:00.000Z');

    const turn2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-rs-1',
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn2.phase).toBe('READY_FOR_ACTION');
    expect(turn2.validatedState.rescheduleOperation?.status).toBe('CONFIRMED');
    const stillUntouched = await apptRepo.findById('appt-1');
    expect(stillUntouched?.version).toBe(1);
  });

  it('excludes the existing appointment from its own conflict check (appointment-aware availability)', async () => {
    const { compiled } = await buildHarness({
      extractions: [makeExtraction({ client: 'Carlos', date: '2026-12-20', time: '10:30' })],
    });

    const res = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-rs-self-overlap',
        trustedContext: makeContext(),
        turnInput: {
          currentMessage: 'Mueve la cita de Carlos del 2026-12-20 a las 10:30',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(res.phase).toBe('AWAITING_CONFIRMATION');
    expect(res.validatedState.rescheduleOperation?.proposedChanges.newStartTimeIso).toBe(
      '2026-12-20T14:30:00.000Z',
    );
  });

  it('disambiguates multiple matching appointments across turns without auto-selecting', async () => {
    const { compiled } = await buildHarness({
      appointments: [
        Appointment.create(
          {
            tenantId: 'tenant-1',
            id: AppointmentId.create('appt-1'),
            clientId: 'client-1',
            therapistId: 'therapist-1',
            roomId: 'room-1',
            type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
            timeRange: TimeRange.create(
              new Date('2026-12-20T14:00:00.000Z'),
              new Date('2026-12-20T15:00:00.000Z'),
            ),
          },
          fixedClock,
        ),
        Appointment.create(
          {
            tenantId: 'tenant-1',
            id: AppointmentId.create('appt-2'),
            clientId: 'client-1',
            therapistId: 'therapist-1',
            roomId: 'room-1',
            type: AppointmentType.create(AppointmentTypeEnum.FOLLOW_UP),
            timeRange: TimeRange.create(
              new Date('2026-12-21T14:00:00.000Z'),
              new Date('2026-12-21T15:00:00.000Z'),
            ),
          },
          fixedClock,
        ),
      ],
      extractions: [
        makeExtraction({ client: 'Carlos', date: '2026-12-22', time: '10:00' }),
        makeExtraction({}),
      ],
    });

    const turn1 = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-rs-multi',
        trustedContext: makeContext(),
        turnInput: {
          currentMessage: 'Reprograma la cita de Carlos para el 2026-12-22 a las 10:00',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(turn1.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn1.validatedState.discoveredAppointments).toHaveLength(2);
    expect(turn1.validatedState.appointmentRef).toBeNull();

    const turn2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-rs-multi',
          trustedContext: makeContext(),
          turnInput: {
            currentMessage: 'La 2',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn2.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn2.validatedState.rescheduleOperation?.originalAppointment.appointmentId).toBe(
      'appt-2',
    );
  });

  it('rejects unsupported professional change and detects stale appointment version on confirmation', async () => {
    const { compiled } = await buildHarness({
      extractions: [
        makeExtraction({
          client: 'Carlos',
          professional: 'Juan',
          date: '2026-12-20',
          time: '11:30',
        }),
      ],
    });

    const unsupported = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-rs-prof',
        trustedContext: makeContext(),
        turnInput: {
          currentMessage: 'Reprograma la cita de Carlos con Juan',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(unsupported.phase).toBe('NEEDS_CLARIFICATION');
    expect(unsupported.validatedState.clarification?.field).toBe('assignedProfessional');

    const { compiled: compiled2, apptRepo: repo2 } = await buildHarness({
      extractions: [
        makeExtraction({ client: 'Carlos', date: '2026-12-20', time: '11:30' }),
        makeExtraction({ intent: 'UNKNOWN' }),
      ],
    });

    const t1 = await compiled2.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-rs-stale',
        trustedContext: makeContext(),
        turnInput: {
          currentMessage: 'Reprograma la cita de Carlos para el 2026-12-20 a las 11:30',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });
    expect(t1.phase).toBe('AWAITING_CONFIRMATION');

    const existing = await repo2.findById('appt-1');
    existing!.confirm(fixedClock);
    await repo2.save(existing!);

    const t2 = await compiled2.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-rs-stale',
          trustedContext: makeContext(),
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(t2.phase).toBe('NEEDS_CLARIFICATION');
    expect(t2.validatedState.rescheduleOperation?.status).toBe('EXPIRED');
    expect(t2.validatedState.responseMessage).toContain('version changed');
  });
});
