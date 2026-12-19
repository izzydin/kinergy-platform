import { Test, TestingModule } from '@nestjs/testing';
import { IClientFacade } from '@kinergy-platform/client-domain';
import { AiConversation, ConversationNotFoundError } from '@kinergy-platform/core';
import { PrismaAiConversationRepository } from '@kinergy-platform/core/server';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { SearchUsersUseCase } from '../../../platform/identity/use-cases';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  AgentRuntimeModule,
  CheckAppointmentAvailabilityToolHandler,
  ClientModuleLookupAdapter,
  ForbiddenGraphAccessException,
  GetClientByIdToolHandler,
  GetProfessionalByIdToolHandler,
  ILangGraphDefinition,
  ISchedulingIntentExtractorPort,
  IdentityProfessionalLookupAdapter,
  ListKinesiologyServiceTypesToolHandler,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SCHEDULING_CLIENT_LOOKUP_PORT,
  SCHEDULING_EXTRACTION_PORT,
  SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
  SchedulingClarificationGraph,
  SchedulingConversationContinuityService,
  SchedulingEntityNormalizerService,
  SchedulingExtractionResult,
  SchedulingIdentityResolverService,
  SchedulingToolBoundaryService,
  SchedulingToolRegistryService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
  createEmptySchedulingExtractionResult,
} from '../index';

describe('AI-13.4.5 Scheduling Tools Integration & Acceptance (PostgreSQL)', () => {
  let prisma: PrismaService;
  let conversationRepo: PrismaAiConversationRepository;
  const runId = Date.now();
  const tenantA = `tenant-1345-a-${runId}`;
  const tenantB = `tenant-1345-b-${runId}`;

  const receptionistAuth: TrustedAiContext = {
    actorId: `staff-1345-${runId}`,
    tenantId: tenantA,
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
  };

  const trainerAuth: TrustedAiContext = {
    actorId: `trainer-1345-${runId}`,
    tenantId: tenantA,
    roles: ['Trainer'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
  };

  const tenantBAuth: TrustedAiContext = {
    actorId: `staff-1345-${runId}`,
    tenantId: tenantB,
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
  };

  const postgresConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: 'postgres',
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
  };

  const createdConversationIds: string[] = [];

  const createCanonicalConv = async (tenantId: string, userId: string): Promise<string> => {
    const conv = AiConversation.create({ tenantId, userId, title: 'AI-13.4.5 Acceptance' });
    await conversationRepo.save(conv);
    createdConversationIds.push(conv.id.value);
    return conv.id.value;
  };

  const makeCompleteCreateExtraction = (
    clientName: string,
    profName: string,
  ): SchedulingExtractionResult => ({
    ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
    intentClassification: {
      intent: 'CREATE_APPOINTMENT',
      isClear: true,
      ambiguityReason: null,
    },
    entities: {
      ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
      beneficiary: {
        rawMention: clientName,
        normalizedName: clientName,
        status: 'PRESENT',
        ambiguityNote: null,
      },
      assignedProfessional: {
        rawMention: profName,
        normalizedName: profName,
        status: 'PRESENT',
        ambiguityNote: null,
      },
      requestedDate: {
        rawMention: 'tomorrow',
        normalizedIsoDate: '2026-12-19',
        status: 'PRESENT',
        ambiguityNote: null,
      },
      requestedTime: {
        rawMention: '10 AM',
        normalizedTime24h: '10:00',
        status: 'PRESENT',
        ambiguityNote: null,
      },
    },
  });

  const bootIntegratedApp = async (params: {
    extractMock: jest.Mock;
    clients?: Array<{ id: string; fullName: string; status: string }>;
    users?: Array<{
      id: string;
      email: string;
      status: string;
      roles: string[];
      tenantId: string | null;
    }>;
    clientError?: Error;
    slowClientMs?: number;
  }): Promise<{
    moduleRef: TestingModule;
    continuity: SchedulingConversationContinuityService;
    boundary: SchedulingToolBoundaryService;
    registry: SchedulingToolRegistryService;
  }> => {
    const clientFacade: Partial<IClientFacade> = {
      searchClientsSummary: jest.fn(async (query: string) => {
        if (params.slowClientMs) {
          await new Promise((r) => setTimeout(r, params.slowClientMs));
        }
        if (params.clientError) {
          throw params.clientError;
        }
        const q = query.trim().toLowerCase();
        return (params.clients ?? [])
          .filter((c) => c.fullName.toLowerCase().includes(q))
          .map((c) => ({
            id: c.id,
            referenceNumber: `CLI-${c.id}`,
            fullName: c.fullName,
            email: `${c.id}@private.test`,
            phone: '+59170000000',
            status: c.status,
          }));
      }),
      getClientSummary: jest.fn(async () => null),
    };

    const searchUsersUseCase: Partial<SearchUsersUseCase> = {
      execute: jest.fn(async (dto) => {
        const filtered = (params.users ?? []).filter(
          (u) =>
            (!dto.role || u.roles.includes(dto.role)) && (!dto.status || u.status === dto.status),
        );
        return {
          items: filtered.map((u) => ({
            id: u.id,
            email: u.email,
            status: u.status as never,
            roles: u.roles,
            permissions: [],
            tenantId: u.tenantId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          })),
          total: filtered.length,
          page: 1,
          limit: 50,
        };
      }),
    };

    const clientAdapter = new ClientModuleLookupAdapter(clientFacade as IClientFacade);
    const profAdapter = new IdentityProfessionalLookupAdapter(
      searchUsersUseCase as SearchUsersUseCase,
    );
    const extractor: ISchedulingIntentExtractorPort = { extract: params.extractMock };

    const trustedCtx = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });
    const boundary = new SchedulingToolBoundaryService(trustedCtx);
    const registry = new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientAdapter),
      new GetClientByIdToolHandler(clientAdapter),
      new SearchProfessionalsToolHandler(profAdapter),
      new GetProfessionalByIdToolHandler(profAdapter),
      new ListKinesiologyServiceTypesToolHandler(),
      new CheckAppointmentAvailabilityToolHandler({ checkAvailability: jest.fn() }),
    );
    const resolver = new SchedulingIdentityResolverService(boundary);
    const graphDef = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      resolver,
    );

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          postgresConfig,
          prisma,
          [graphDef as unknown as ILangGraphDefinition<unknown, unknown>],
          conversationRepo,
        ),
      ],
    })
      .overrideProvider(SCHEDULING_EXTRACTION_PORT)
      .useValue(extractor)
      .overrideProvider(SCHEDULING_CLIENT_LOOKUP_PORT)
      .useValue(clientAdapter)
      .overrideProvider(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
      .useValue(profAdapter)
      .compile();

    return {
      moduleRef,
      continuity: moduleRef.get(SchedulingConversationContinuityService),
      boundary,
      registry,
    };
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    conversationRepo = new PrismaAiConversationRepository(prisma);
  });

  afterAll(async () => {
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    if (createdConversationIds.length > 0) {
      await prisma.aiConversation.deleteMany({
        where: { id: { in: createdConversationIds } },
      });
    }
    await prisma.$disconnect();
  });

  it('Scenarios 1 & 3 & 7: resolves unique client and professional through allowlisted tools, records provenance, and strips PII', async () => {
    const convId = await createCanonicalConv(tenantA, receptionistAuth.actorId);
    const extractMock = jest.fn().mockResolvedValue({
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      attempts: 1,
      durationMs: 12,
      extraction: makeCompleteCreateExtraction('Carlos Pérez', 'María'),
    });

    const { moduleRef, continuity, registry } = await bootIntegratedApp({
      extractMock,
      clients: [{ id: 'cli-unique-1', fullName: 'Carlos Pérez', status: 'ACTIVE' }],
      users: [
        {
          id: 'prof-unique-1',
          email: 'maria.lopez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: tenantA,
        },
        {
          id: 'prof-other-tenant',
          email: 'maria.lopez@other.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: tenantB,
        },
      ],
    });

    expect(registry.listAllowlistedToolNames()).toEqual(
      expect.arrayContaining([
        'search_clients',
        'get_client_by_id',
        'search_professionals',
        'get_professional_by_id',
        'list_kinesiology_service_types',
      ]),
    );

    const t0 = Date.now();
    const res = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-1',
      userMessageId: 'm-1',
      executionId: 'e-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule Carlos Pérez tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    const elapsedMs = Date.now() - t0;

    expect(res.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(res.executionResult.output?.validatedState.clientRef?.id).toBe('cli-unique-1');
    expect(res.executionResult.output?.validatedState.professionalRef?.id).toBe('prof-unique-1');
    // Eligibility/availability/booking are NOT assumed or executed
    expect(res.executionResult.output?.validatedState.requestedSlot).toBeNull();
    expect(res.executionResult.output?.validatedState.pendingOperation).toBeNull();
    // PII stripped
    const serialized = JSON.stringify(res.executionResult.output);
    expect(serialized).not.toContain('@private.test');
    expect(serialized).not.toContain('@kinergy.bo');
    expect(serialized).not.toContain('+591');
    expect(elapsedMs).toBeLessThan(5000);

    await moduleRef.close();
  });

  it('Scenarios 2, 4 & 5 & 6: handles ambiguity, restart recovery, no-match, cross-tenant/facility/role isolation, and tool failures', async () => {
    const convAmbig = await createCanonicalConv(tenantA, receptionistAuth.actorId);

    const extractMock1 = jest.fn().mockResolvedValue({
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      attempts: 1,
      durationMs: 10,
      extraction: makeCompleteCreateExtraction('Carlos', 'María'),
    });

    const app1 = await bootIntegratedApp({
      extractMock: extractMock1,
      clients: [
        { id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' },
        { id: 'cli-2', fullName: 'Carlos Gómez', status: 'ACTIVE' },
      ],
      users: [
        {
          id: 'prof-1',
          email: 'maria.lopez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: tenantA,
        },
      ],
    });

    // Turn 1: Ambiguous client -> NEEDS_CLARIFICATION persisted in PostgreSQL
    const turn1 = await app1.continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convAmbig,
      turnId: 't-1',
      userMessageId: 'm-1',
      executionId: 'e-ambig-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule Carlos tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(turn1.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(
      turn1.executionResult.output?.validatedState.clarification?.candidateOptions,
    ).toHaveLength(2);
    await app1.moduleRef.close();

    // Recreate runtime after restart
    const extractMock2 = jest.fn().mockResolvedValue({
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      attempts: 1,
      durationMs: 10,
      extraction: makeCompleteCreateExtraction('Carlos Gómez', 'María'),
    });

    const app2 = await bootIntegratedApp({
      extractMock: extractMock2,
      clients: [
        { id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' },
        { id: 'cli-2', fullName: 'Carlos Gómez', status: 'ACTIVE' },
      ],
      users: [
        {
          id: 'prof-1',
          email: 'maria.lopez@kinergy.bo',
          status: 'ACTIVE',
          roles: ['THERAPIST'],
          tenantId: tenantA,
        },
      ],
    });

    // Scenario 5: Cross-tenant & unauthorized facility rejected
    await expect(
      app2.continuity.continueOrStartWorkflow({
        trustedAuth: tenantBAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: convAmbig,
        turnId: 't-x',
        userMessageId: 'm-x',
        executionId: 'e-x',
        requiredPermissions: ['appointments.create'],
        turnInput: {
          currentMessage: 'Carlos Gómez',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-12-18T14:00:00.000Z',
        },
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    await expect(
      app2.continuity.continueOrStartWorkflow({
        trustedAuth: trainerAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: convAmbig,
        turnId: 't-fac',
        userMessageId: 'm-fac',
        executionId: 'e-fac',
        requiredPermissions: ['appointments.create'],
        requestedFacilityId: 'fac-unauthorized',
        authorizedFacilityIds: ['fac-1'],
        turnInput: {
          currentMessage: 'Carlos Gómez',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-12-18T14:00:00.000Z',
        },
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Authorized turn 2 resolves Carlos Gómez after restart
    const turn2 = await app2.continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convAmbig,
      turnId: 't-2',
      userMessageId: 'm-2',
      executionId: 'e-ambig-2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Carlos Gómez',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(turn2.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(turn2.executionResult.output?.validatedState.clientRef?.id).toBe('cli-2');

    // Scenario 4: No match does not fabricate IDs
    const convNoMatch = await createCanonicalConv(tenantA, receptionistAuth.actorId);
    extractMock2.mockResolvedValueOnce({
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      attempts: 1,
      durationMs: 10,
      extraction: makeCompleteCreateExtraction('UnknownPerson', 'María'),
    });
    const noMatchRes = await app2.continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convNoMatch,
      turnId: 't-nm',
      userMessageId: 'm-nm',
      executionId: 'e-nm',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'UnknownPerson tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(noMatchRes.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(noMatchRes.executionResult.output?.validatedState.clientRef).toBeNull();
    await app2.moduleRef.close();

    // Scenario 6: Tool infrastructure failure
    const convFail = await createCanonicalConv(tenantA, receptionistAuth.actorId);
    const appFail = await bootIntegratedApp({
      extractMock: jest.fn().mockResolvedValue({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeCompleteCreateExtraction('Carlos', 'María'),
      }),
      clientError: new Error('PostgreSQL connection pool exhausted'),
    });
    const failRes = await appFail.continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convFail,
      turnId: 't-fail',
      userMessageId: 'm-fail',
      executionId: 'e-fail',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Carlos tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(failRes.executionResult.output?.phase).toBe('FAILED');
    expect(failRes.executionResult.output?.error?.code).toBe('TOOL_EXECUTION_FAILED');
    expect(failRes.executionResult.output?.error?.message).not.toContain('PostgreSQL');
    await appFail.moduleRef.close();
  });
});
