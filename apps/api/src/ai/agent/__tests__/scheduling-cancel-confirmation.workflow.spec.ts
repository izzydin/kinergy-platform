import {
  Appointment,
  AppointmentId,
  AppointmentRepository,
  AppointmentType,
  AppointmentTypeEnum,
  FindAppointmentsByRangeHandler,
  FindAppointmentsOptions,
  GetAppointmentByIdHandler,
  TimeRange,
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
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import {
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  createEmptyUntrustedExtraction,
} from '../state/scheduling-agent-state.types';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

class TestCancelAppointmentRepo implements AppointmentRepository {
  private readonly store = new Map<string, Appointment>();

  async findById(id: AppointmentId | string): Promise<Appointment | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    return this.store.get(key) ?? null;
  }

  async findBySeriesId(seriesId: string): Promise<Appointment[]> {
    return Array.from(this.store.values()).filter((a) => a.seriesId === seriesId);
  }

  async findConflictingAppointments(): Promise<Appointment[]> {
    return [];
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
      if (options?.status && a.status !== options.status) return false;
      return true;
    });
  }

  async save(appointment: Appointment): Promise<void> {
    this.store.set(appointment.id.getValue(), appointment);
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
    conversationId: 'conv-cn-1',
    executionId: 'exec-cn-1',
    ...overrides,
  };
}

function makeExtraction(
  opts: {
    intent?: SchedulingExtractionResult['intentClassification']['intent'];
    client?: string;
    reason?: string;
  } = {},
): SchedulingExtractionResult {
  const base = createEmptySchedulingExtractionResult();
  return {
    ...base,
    intentClassification: {
      ...base.intentClassification,
      intent: opts.intent ?? 'CANCEL_APPOINTMENT',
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
      reason: opts.reason
        ? {
            status: 'PRESENT',
            rawMention: opts.reason,
          }
        : base.entities.reason,
    },
  };
}

function makeInitialState(conversationId = 'conv-cn-1') {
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

describe('Cancellation Preparation & Confirmation Workflow (AI-13.7.4)', () => {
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
    const apptRepo = new TestCancelAppointmentRepo();
    const seedAppts = opts.appointments ?? [
      Appointment.create(
        {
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
      searchProfessionals: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      getProfessionalById: jest.fn().mockImplementation(async ({ professionalId }) => ({
        id: professionalId,
        displayName: 'María Pérez',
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

    const trustedContextService = new TrustedExecutionContextService({} as never);
    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    boundary.registerTool(new SearchClientsToolHandler(clientLookup));
    boundary.registerTool(new SearchProfessionalsToolHandler(professionalLookup));
    boundary.registerTool(new FindAppointmentsToolHandler(discoveryService));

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

  it('collects mandatory reason, builds immutable cancel proposal, and confirms without mutating', async () => {
    const { compiled, apptRepo } = await buildHarness({
      extractions: [
        makeExtraction({ client: 'Carlos' }),
        makeExtraction({ intent: 'UNKNOWN', reason: 'El cliente tiene viaje' }),
        makeExtraction({ intent: 'UNKNOWN' }),
      ],
    });

    const ctx = makeContext();
    const turn1 = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-cn-1',
        trustedContext: ctx,
        turnInput: {
          currentMessage: 'Cancela la cita de Carlos',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(turn1.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn1.validatedState.clarification?.field).toBe('cancellationReason');
    expect(turn1.validatedState.appointmentRef?.appointmentId).toBe('appt-1');

    const turn2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-cn-1',
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'El cliente tiene viaje',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn2.phase).toBe('AWAITING_CONFIRMATION');
    expect(turn2.validatedState.cancelOperation?.status).toBe('READY_FOR_CONFIRMATION');
    expect(turn2.validatedState.cancelOperation?.reason).toBe('El cliente tiene viaje');
    expect(turn2.validatedState.responseMessage).toContain(
      '¿Confirmas la cancelación de esta cita?',
    );

    const turn3 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-cn-1',
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(turn3.phase).toBe('READY_FOR_ACTION');
    expect(turn3.validatedState.cancelOperation?.status).toBe('CONFIRMED');
    // Original appointment remains unchanged in AI-13.7.4
    const untouched = await apptRepo.findById('appt-1');
    expect(untouched?.status).toBe('SCHEDULED');
    expect(untouched?.version).toBe(1);
  });

  it('reports already-cancelled appointment and rejects unauthorized actors', async () => {
    const cancelledAppt = Appointment.create(
      {
        id: AppointmentId.create('appt-cancelled'),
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
    );
    cancelledAppt.cancel('Ya cancelada previamente', fixedClock);

    const { compiled } = await buildHarness({
      appointments: [cancelledAppt],
      extractions: [makeExtraction({ client: 'Carlos', reason: 'Motivo cualquiera' })],
    });

    const alreadyCancelled = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-cn-already',
        trustedContext: makeContext(),
        turnInput: {
          currentMessage: 'Cancela la cita de Carlos',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(alreadyCancelled.phase).toBe('NEEDS_CLARIFICATION');
    expect(alreadyCancelled.validatedState.cancelOperation).toBeNull();
    expect(alreadyCancelled.validatedState.responseMessage).toContain('ya se encuentra cancelada');

    const { compiled: compiled2 } = await buildHarness({
      extractions: [makeExtraction({ client: 'Carlos', reason: 'Motivo' })],
    });

    const unauthorized = await compiled2.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-cn-unauth',
        trustedContext: makeContext({
          roles: ['Guest'],
          permissions: [PERMISSIONS.CLIENTS.READ, PERMISSIONS.APPOINTMENTS.READ],
        }),
        turnInput: {
          currentMessage: 'Cancela la cita de Carlos',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    expect(unauthorized.phase).toBe('FAILED');
    expect(unauthorized.error?.code).toBe('TOOL_UNAUTHORIZED');
  });

  it('handles rejection and detects stale appointment state after checkpoint resume', async () => {
    const { compiled, apptRepo } = await buildHarness({
      extractions: [
        makeExtraction({ client: 'Carlos', reason: 'Cambio de agenda' }),
        makeExtraction({ intent: 'UNKNOWN' }),
      ],
    });

    const ctx = makeContext();
    const t1 = await compiled.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-cn-rej',
        trustedContext: ctx,
        turnInput: {
          currentMessage: 'Cancela la cita de Carlos por cambio de agenda',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });
    expect(t1.phase).toBe('AWAITING_CONFIRMATION');

    const t2 = await compiled.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-cn-rej',
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'No',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );
    expect(t2.phase).toBe('NEEDS_CLARIFICATION');
    expect(t2.validatedState.cancelOperation?.status).toBe('REJECTED');
    expect((await apptRepo.findById('appt-1'))?.status).toBe('SCHEDULED');

    // Stale state on checkpoint resume
    const { compiled: compiled2, apptRepo: repo2 } = await buildHarness({
      extractions: [
        makeExtraction({ client: 'Carlos', reason: 'Cambio de agenda' }),
        makeExtraction({ intent: 'UNKNOWN' }),
      ],
    });

    await compiled2.invoke(makeInitialState(), {
      configurable: {
        thread_id: 'thread-cn-stale',
        trustedContext: ctx,
        turnInput: {
          currentMessage: 'Cancela la cita de Carlos por cambio de agenda',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso,
        },
      },
    });

    // Mutate appointment concurrently
    const existing = await repo2.findById('appt-1');
    existing!.confirm(fixedClock);
    await repo2.save(existing!);

    const resumed = await compiled2.invoke(
      {},
      {
        configurable: {
          thread_id: 'thread-cn-stale',
          trustedContext: ctx,
          turnInput: {
            currentMessage: 'Sí, confirmo',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso,
          },
        },
      },
    );

    expect(resumed.phase).toBe('NEEDS_CLARIFICATION');
    expect(resumed.validatedState.cancelOperation?.status).toBe('EXPIRED');
    expect(resumed.validatedState.responseMessage).toContain('version changed');
  });
});
