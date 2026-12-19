import {
  AiConversation,
  AppointmentTypeEnum,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import {
  APPROVED_READ_ONLY_TOOL_NAMES,
  CheckAppointmentAvailabilityToolHandler,
  ISchedulingAvailabilityPort,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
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

describe('CheckAppointmentAvailabilityToolHandler & Graph Integration (AI-13.5.3)', () => {
  const receptionistContext: TrustedGraphExecutionContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-1',
    roles: ['Receptionist'],
    permissions: SYSTEM_ROLE_PERMISSIONS['Receptionist'] ?? [],
    conversationId: 'conv-avail-tool-1',
    executionId: 'exec-avail-tool-1',
  };

  const unauthorizedContext: TrustedGraphExecutionContext = {
    actorId: 'user-guest-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-1',
    roles: ['Guest'],
    permissions: [],
    conversationId: 'conv-avail-tool-2',
    executionId: 'exec-avail-tool-2',
  };

  const makeExtractionOutcome = (
    extraction: SchedulingExtractionResult,
  ): SchedulingExtractionOutcome => ({
    extraction,
    modelIdentifier: 'qwen3:4b',
    promptVersion: '1.0.0',
    attempts: 1,
    durationMs: 12,
  });

  const createToolStack = (availabilityOverride?: Partial<ISchedulingAvailabilityPort>) => {
    const checkAvailability = jest.fn(async ({ input }) => ({
      status: 'AVAILABLE' as const,
      slots: [
        {
          startTimeIso: '2026-08-03T13:00:00.000Z',
          endTimeIso: '2026-08-03T14:00:00.000Z',
          timeZone: input.facilityTimeZone,
          localStartTime: `${input.requestedDateIso}T09:00`,
          therapistId: input.therapistId,
          roomId: 'room-1',
          serviceType: input.serviceType,
        },
        {
          startTimeIso: '2026-08-03T14:00:00.000Z',
          endTimeIso: '2026-08-03T15:00:00.000Z',
          timeZone: input.facilityTimeZone,
          localStartTime: `${input.requestedDateIso}T10:00`,
          therapistId: input.therapistId,
          roomId: 'room-1',
          serviceType: input.serviceType,
        },
      ],
      totalFound: 2,
      truncated: false,
      staleNotice:
        'Availability is informational only and does not reserve or hold any appointment slot.',
      message: 'Found 2 available slot(s).',
    }));

    const availabilityPort: ISchedulingAvailabilityPort = {
      checkAvailability,
      ...availabilityOverride,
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
    const trustedContextService = new TrustedExecutionContextService(executionService);
    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    const toolHandler = new CheckAppointmentAvailabilityToolHandler(availabilityPort);
    const toolRegistry = new SchedulingToolRegistryService(
      boundary,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      toolHandler,
    );

    return {
      availabilityPort,
      checkAvailability,
      boundary,
      toolHandler,
      toolRegistry,
      trustedContextService,
      executionService,
      registry,
    };
  };

  it('registers check_appointment_availability as an approved read-only tool with informational description', () => {
    const { toolHandler, toolRegistry } = createToolStack();

    expect(APPROVED_READ_ONLY_TOOL_NAMES).toContain('check_appointment_availability');
    expect(toolRegistry.listAllowlistedToolNames()).toContain('check_appointment_availability');
    expect(toolHandler.definition.accessMode).toBe('READ_ONLY');
    expect(toolHandler.definition.requiredPermissions).toEqual(['appointments.read']);
    expect(toolHandler.definition.requiresConfirmation).toBe(false);
    expect(toolHandler.definition.description.toLowerCase()).toContain('do not reserve or create');
  });

  it('executes a successful availability query through the governed tool boundary', async () => {
    const { boundary, checkAvailability } = createToolStack();

    const result = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: receptionistContext,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.accessMode).toBe('READ_ONLY');
      const data = result.data as { status: string; slots: unknown[]; staleNotice: string };
      expect(data.status).toBe('AVAILABLE');
      expect(data.slots).toHaveLength(2);
      expect(data.staleNotice).toContain('does not reserve');
    }
    expect(checkAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        trustedContext: receptionistContext,
      }),
    );
  });

  it('handles NO_SLOTS cleanly as a valid read-only result distinct from failures', async () => {
    const { boundary } = createToolStack({
      checkAvailability: jest.fn(async () => ({
        status: 'NO_SLOTS' as const,
        slots: [],
        totalFound: 0,
        truncated: false,
        staleNotice: 'Informational only.',
        message: 'No available slots found for the requested date.',
      })),
    });

    const result = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: receptionistContext,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const data = result.data as { status: string; slots: unknown[] };
      expect(data.status).toBe('NO_SLOTS');
      expect(data.slots).toEqual([]);
    }
  });

  it('rejects unauthorized actors, attempted tenant/facility overrides, and unexpected privileged tool arguments', async () => {
    const { boundary, checkAvailability } = createToolStack();

    const unauth = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: unauthorizedContext,
    });

    expect(unauth.ok).toBe(false);
    if (!unauth.ok) {
      expect(unauth.errorCode).toBe('TOOL_UNAUTHORIZED');
    }

    const forgedTenant = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        tenantId: 'tenant-clinic-b',
        facilityId: 'facility-999',
        actorId: 'admin-override',
        permissions: ['*'],
      },
      trustedContext: receptionistContext,
    });

    expect(forgedTenant.ok).toBe(false);
    if (!forgedTenant.ok) {
      expect(forgedTenant.errorCode).toBe('TOOL_INPUT_INVALID');
    }
    expect(checkAvailability).not.toHaveBeenCalled();
  });

  it('rejects invalid temporal input and enforces bounded maxSlots output', async () => {
    const { boundary } = createToolStack({
      checkAvailability: jest.fn(async ({ input }) => ({
        status: 'AVAILABLE' as const,
        slots: [
          {
            startTimeIso: '2026-08-03T13:00:00.000Z',
            endTimeIso: '2026-08-03T14:00:00.000Z',
            timeZone: input.facilityTimeZone,
            localStartTime: `${input.requestedDateIso}T09:00`,
            therapistId: input.therapistId,
            roomId: 'room-1',
            serviceType: input.serviceType,
          },
          {
            startTimeIso: '2026-08-03T14:00:00.000Z',
            endTimeIso: '2026-08-03T15:00:00.000Z',
            timeZone: input.facilityTimeZone,
            localStartTime: `${input.requestedDateIso}T10:00`,
            therapistId: input.therapistId,
            roomId: 'room-1',
            serviceType: input.serviceType,
          },
          {
            startTimeIso: '2026-08-03T15:00:00.000Z',
            endTimeIso: '2026-08-03T16:00:00.000Z',
            timeZone: input.facilityTimeZone,
            localStartTime: `${input.requestedDateIso}T11:00`,
            therapistId: input.therapistId,
            roomId: 'room-1',
            serviceType: input.serviceType,
          },
        ],
        totalFound: 3,
        truncated: false,
        staleNotice: 'Informational only.',
        message: 'Found 3 slots.',
      })),
    });

    const invalidDate = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: 'tomorrow',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      trustedContext: receptionistContext,
    });

    expect(invalidDate.ok).toBe(false);
    if (!invalidDate.ok) {
      expect(invalidDate.errorCode).toBe('TOOL_INPUT_INVALID');
    }

    const bounded = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: 'therapist-maria',
        requestedDateIso: '2026-08-03',
        facilityTimeZone: 'America/La_Paz',
        serviceType: AppointmentTypeEnum.TREATMENT,
        maxSlots: 2,
      },
      trustedContext: receptionistContext,
    });

    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      const data = bounded.data as { slots: unknown[]; truncated: boolean };
      expect(data.slots).toHaveLength(2);
      expect(data.truncated).toBe(true);
    }
  });

  describe('SchedulingClarificationGraph End-to-End Availability Integration', () => {
    const buildGraphFixture = (params?: {
      extractionOutcome?: SchedulingExtractionOutcome;
      availabilityOverride?: Partial<ISchedulingAvailabilityPort>;
      professionals?: { id: string; displayName: string; role: string }[];
      conversations?: Map<string, AiConversation>;
    }) => {
      const { boundary, checkAvailability, executionService, registry } = createToolStack(
        params?.availabilityOverride,
      );

      const clientLookup: ISchedulingClientLookupPort = {
        searchClients: jest.fn(async () => ({ items: [], total: 0 })),
        getClientById: jest.fn(async () => null),
      };

      const profItems = params?.professionals ?? [
        { id: 'prof-maria-1', displayName: 'María López', role: 'Kinesiologist' },
      ];
      const professionalLookup: ISchedulingProfessionalLookupPort = {
        searchProfessionals: jest.fn(async () => ({
          items: profItems,
          total: profItems.length,
        })),
        getProfessionalById: jest.fn(async () => profItems[0] ?? null),
      };

      const extractor: ISchedulingIntentExtractorPort = {
        extract: jest.fn(async () => {
          if (params?.extractionOutcome) {
            return params.extractionOutcome;
          }
          const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
          const extraction: SchedulingExtractionResult = {
            ...base,
            intentClassification: {
              intent: 'CHECK_AVAILABILITY',
              isClear: true,
              ambiguityReason: null,
            },
            entities: {
              ...base.entities,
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
              serviceType: {
                rawMention: 'tratamiento',
                normalizedType: AppointmentTypeEnum.TREATMENT,
                status: 'PRESENT',
                ambiguityNote: null,
              },
            },
          };
          return makeExtractionOutcome(extraction);
        }),
      };

      const searchClientsTool = new SearchClientsToolHandler(clientLookup);
      const searchProfessionalsTool = new SearchProfessionalsToolHandler(professionalLookup);
      boundary.registerTool(searchClientsTool);
      boundary.registerTool(searchProfessionalsTool);

      const identityResolver = new SchedulingIdentityResolverService(boundary);
      const normalizer = new SchedulingEntityNormalizerService();
      const graph = new SchedulingClarificationGraph(
        extractor,
        normalizer,
        identityResolver,
        boundary,
      );

      registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

      const convMap =
        params?.conversations ??
        new Map<string, AiConversation>([
          [
            'conv-avail-tool-1',
            AiConversation.reconstitute({
              id: 'conv-avail-tool-1',
              tenantId: 'tenant-clinic-a',
              userId: 'user-receptionist-1',
              title: 'Availability Check',
              idempotencyKey: null,
              turnCounter: 1,
              messageCounter: 1,
              lastActivityAt: new Date('2026-08-02T10:00:00.000Z'),
              createdAt: new Date('2026-08-02T10:00:00.000Z'),
              updatedAt: new Date('2026-08-02T10:00:00.000Z'),
              deletedAt: null,
            }),
          ],
        ]);

      const convRepo: Partial<IAiConversationRepositoryPort> = {
        findById: jest.fn(async (tenantId: string, id: string) => {
          const c = convMap.get(id);
          return c && c.tenantId === tenantId ? c : null;
        }),
      };

      const trustedContextServiceWithRepo = new TrustedExecutionContextService(
        executionService,
        convRepo as IAiConversationRepositoryPort,
      );

      return {
        graph,
        executionService,
        checkAvailability,
        trustedContextServiceWithRepo,
      };
    };

    it('invokes check_appointment_availability through the graph and propagates results to state', async () => {
      const { executionService, checkAvailability } = buildGraphFixture();

      const res = await executionService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-avail-1',
        trustedContext: receptionistContext,
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability for María on 2026-08-03 for treatment',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      expect(res.status).toBe('COMPLETED');
      const output = res.output as {
        phase: string;
        validatedState: {
          professionalRef: { id: string } | null;
          availabilityResult: { status: string; slots: unknown[] } | null;
        };
      };
      expect(output.phase).toBe('COMPLETED');
      expect(output.validatedState.professionalRef?.id).toBe('prof-maria-1');
      expect(output.validatedState.availabilityResult?.status).toBe('AVAILABLE');
      expect(output.validatedState.availabilityResult?.slots).toHaveLength(2);
      expect(checkAvailability).toHaveBeenCalledTimes(1);
    });

    it('requests clarification when professional identity is missing or unresolved', async () => {
      const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
      const missingProfExtraction: SchedulingExtractionResult = {
        ...base,
        intentClassification: {
          intent: 'CHECK_AVAILABILITY',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: '2026-08-03',
            normalizedIsoDate: '2026-08-03',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          serviceType: {
            rawMention: 'treatment',
            normalizedType: AppointmentTypeEnum.TREATMENT,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      };

      const { executionService: missingProfExec, checkAvailability: missingProfCall } =
        buildGraphFixture({
          extractionOutcome: makeExtractionOutcome(missingProfExtraction),
        });

      const missingRes = await missingProfExec.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-avail-missing-prof',
        trustedContext: receptionistContext,
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability on 2026-08-03 for treatment',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      const missingOut = missingRes.output as {
        phase: string;
        validatedState: { clarification: { field: string } | null };
      };
      expect(missingOut.phase).toBe('NEEDS_CLARIFICATION');
      expect(missingOut.validatedState.clarification?.field).toBe('assignedProfessional');
      expect(missingProfCall).not.toHaveBeenCalled();

      // Unresolved professional (0 matches in lookup)
      const { executionService: unresolvedExec, checkAvailability: unresolvedCall } =
        buildGraphFixture({ professionals: [] });

      const unresolvedRes = await unresolvedExec.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-avail-unresolved-prof',
        trustedContext: receptionistContext,
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability with María on 2026-08-03 for treatment',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      const unresolvedOut = unresolvedRes.output as {
        phase: string;
        validatedState: { clarification: { field: string } | null };
      };
      expect(unresolvedOut.phase).toBe('NEEDS_CLARIFICATION');
      expect(unresolvedOut.validatedState.clarification?.field).toBe('assignedProfessional');
      expect(unresolvedCall).not.toHaveBeenCalled();
    });

    it('requests clarification when serviceType is missing for availability check', async () => {
      const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
      const missingServiceExtraction: SchedulingExtractionResult = {
        ...base,
        intentClassification: {
          intent: 'CHECK_AVAILABILITY',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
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
        },
      };

      const { executionService, checkAvailability } = buildGraphFixture({
        extractionOutcome: makeExtractionOutcome(missingServiceExtraction),
      });

      const res = await executionService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-avail-missing-service',
        trustedContext: receptionistContext,
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability with María on 2026-08-03',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      const out = res.output as {
        phase: string;
        validatedState: { clarification: { field: string } | null };
      };
      expect(out.phase).toBe('NEEDS_CLARIFICATION');
      expect(out.validatedState.clarification?.field).toBe('serviceType');
      expect(checkAvailability).not.toHaveBeenCalled();
    });

    it('handles application service operational failure without leaking internal details', async () => {
      const { executionService } = buildGraphFixture({
        availabilityOverride: {
          checkAvailability: jest.fn(async () => ({
            status: 'OPERATIONAL_FAILURE' as const,
            slots: [],
            totalFound: 0,
            truncated: false,
            staleNotice: 'Informational only.',
            message: 'Unable to retrieve appointment availability right now.',
          })),
        },
      });

      const res = await executionService.execute({
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        threadId: 'thread-avail-op-fail',
        trustedContext: receptionistContext,
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability with María on 2026-08-03 for treatment',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      const out = res.output as {
        phase: string;
        error: { code: string; message: string; recoverable: boolean } | null;
      };
      expect(out.phase).toBe('FAILED');
      expect(out.error?.code).toBe('AVAILABILITY_CHECK_FAILED');
      expect(out.error?.recoverable).toBe(true);
    });

    it('revalidates authorization on checkpoint resume before executing availability check', async () => {
      const { trustedContextServiceWithRepo } = buildGraphFixture();

      // Turn 1: authorized receptionist starts the conversation
      await trustedContextServiceWithRepo.executeAuthorized({
        trustedAuth: {
          actorId: 'user-receptionist-1',
          tenantId: 'tenant-clinic-a',
          roles: ['Receptionist'],
          permissions: [PERMISSIONS.APPOINTMENTS.READ],
        },
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: 'conv-avail-tool-1',
        executionId: 'exec-resume-1',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
        input: {
          conversationRef: {
            conversationId: 'conv-avail-tool-1',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
          },
        },
        turnInput: {
          currentMessage: 'Check availability with María on 2026-08-03 for treatment',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-08-02T12:00:00.000Z',
        },
      });

      // Turn 2: actor's appointments.read permission is revoked on resume
      await expect(
        trustedContextServiceWithRepo.executeAuthorized({
          trustedAuth: {
            actorId: 'user-receptionist-1',
            tenantId: 'tenant-clinic-a',
            roles: ['Guest'],
            permissions: [],
          },
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: 'conv-avail-tool-1',
          executionId: 'exec-resume-2',
          requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
          input: {
            conversationRef: {
              conversationId: 'conv-avail-tool-1',
              lastTurnId: 'turn-2',
              lastUserMessageId: 'msg-2',
            },
          },
          turnInput: {
            currentMessage: 'Check again for tomorrow',
            facilityTimeZone: 'America/La_Paz',
            referenceInstantIso: '2026-08-02T12:00:00.000Z',
          },
        }),
      ).rejects.toThrow();
    });
  });
});
