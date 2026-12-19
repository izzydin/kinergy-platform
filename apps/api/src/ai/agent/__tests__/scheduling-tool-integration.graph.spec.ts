import { Test } from '@nestjs/testing';
import {
  AiConversation,
  AppointmentTypeEnum,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import {
  AgentRuntimeModule,
  ClientLookupSummary,
  GetClientByIdToolHandler,
  GetProfessionalByIdToolHandler,
  ILangGraphDefinition,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  ListKinesiologyServiceTypesToolHandler,
  ProfessionalLookupSummary,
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
  TrustedGraphExecutionContext,
  createEmptySchedulingExtractionResult,
} from '../index';

describe('LangGraph Scheduling Tool Integration (AI-13.4.3)', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    roles: ['Receptionist'],
    permissions: ['clients.read', 'appointments.read', 'appointments.create'],
  };

  const makeConv = (id: string): AiConversation =>
    AiConversation.reconstitute({
      id,
      tenantId: 'tenant-1',
      userId: 'staff-1',
      title: 'Tool Integration Chat',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });

  const completeExtraction = (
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

  const buildRegistry = (
    clientLookup: ISchedulingClientLookupPort,
    profLookup: ISchedulingProfessionalLookupPort,
  ) => {
    const trustedCtx = new TrustedExecutionContextService({
      isEnabled: () => true,
      listRegisteredGraphIds: () => [],
      execute: jest.fn(),
      getState: jest.fn(),
    });
    const boundary = new SchedulingToolBoundaryService(trustedCtx);
    const registry = new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientLookup),
      new GetClientByIdToolHandler(clientLookup),
      new SearchProfessionalsToolHandler(profLookup),
      new GetProfessionalByIdToolHandler(profLookup),
      new ListKinesiologyServiceTypesToolHandler(),
    );
    const resolver = new SchedulingIdentityResolverService(boundary);
    return { boundary, registry, resolver };
  };

  it('registers the 5 allowlisted read-only tools, enforces bounded loop limits, and deduplicates identical calls', async () => {
    const searchClientsMock = jest.fn(async () => ({
      items: [{ id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' }],
      total: 1,
    }));

    const { registry } = buildRegistry(
      { searchClients: searchClientsMock, getClientById: jest.fn() },
      { searchProfessionals: jest.fn(), getProfessionalById: jest.fn() },
    );

    expect(registry.listAllowlistedToolNames()).toEqual([
      'search_clients',
      'get_client_by_id',
      'search_professionals',
      'get_professional_by_id',
      'list_kinesiology_service_types',
    ]);

    const trustedContext: TrustedGraphExecutionContext = {
      actorId: 'staff-1',
      tenantId: 'tenant-1',
      facilityId: null,
      roles: ['Receptionist'],
      permissions: ['clients.read', 'appointments.read'],
      conversationId: 'conv-1',
      executionId: 'exec-1',
    };

    const batch = await registry.executeBoundedToolCalls({
      maxToolCalls: 2,
      trustedContext,
      toolCalls: [
        { id: '1', name: 'search_clients', arguments: { query: 'Carlos' } },
        // Duplicate identical call -> deduplicated, not re-executed
        { id: '2', name: 'search_clients', arguments: { query: 'Carlos' } },
        // Distinct 2nd call -> executed
        { id: '3', name: 'list_kinesiology_service_types', arguments: {} },
        // 3rd distinct call -> exceeds maxToolCalls=2
        { id: '4', name: 'search_clients', arguments: { query: 'Ana' } },
      ],
    });

    expect(searchClientsMock).toHaveBeenCalledTimes(1);
    expect(batch.executedCount).toBe(2);
    expect(batch.deduplicatedCount).toBe(1);
    expect(batch.limitReached).toBe(true);
    expect(batch.results[2]).toEqual({
      ok: true,
      toolName: 'list_kinesiology_service_types',
      accessMode: 'READ_ONLY',
      data: { serviceTypes: Object.values(AppointmentTypeEnum) },
    });
    expect(batch.results[3]).toMatchObject({
      ok: false,
      errorCode: 'TOOL_EXECUTION_FAILED',
    });
  });

  it('integrates read-only resolution into SchedulingClarificationGraph across ambiguous -> unique turns', async () => {
    const clientSearchMock = jest.fn(
      async (params: {
        query: string;
      }): Promise<{ items: ClientLookupSummary[]; total: number }> => {
        if (params.query === 'Carlos') {
          return {
            items: [
              { id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' },
              { id: 'cli-2', fullName: 'Carlos Gómez', status: 'ACTIVE' },
            ],
            total: 2,
          };
        }
        if (params.query === 'Carlos Pérez') {
          return {
            items: [{ id: 'cli-1', fullName: 'Carlos Pérez', status: 'ACTIVE' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      },
    );

    const profSearchMock = jest.fn(
      async (params: {
        query: string;
      }): Promise<{ items: ProfessionalLookupSummary[]; total: number }> => {
        if (params.query.toLowerCase().includes('maría')) {
          return {
            items: [{ id: 'prof-1', displayName: 'María López', role: 'THERAPIST' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      },
    );

    const { resolver } = buildRegistry(
      { searchClients: clientSearchMock, getClientById: jest.fn() },
      { searchProfessionals: profSearchMock, getProfessionalById: jest.fn() },
    );

    const extractMock = jest
      .fn()
      // Turn 1: ambiguous "Carlos" -> resolve_entities returns MULTIPLE_MATCHES -> NEEDS_CLARIFICATION
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: completeExtraction('Carlos', 'María'),
      })
      // Turn 2: user specifies "Carlos Pérez" -> unique match + "María" -> READY_FOR_ACTION with canonical refs
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: completeExtraction('Carlos Pérez', 'María'),
      });

    const mockExtractor: ISchedulingIntentExtractorPort = { extract: extractMock };
    const mockRepo: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (_t: string, id: string) => makeConv(id)),
    };

    const graphDef = new SchedulingClarificationGraph(
      mockExtractor,
      new SchedulingEntityNormalizerService(),
      resolver,
    );

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          {
            ...DEFAULT_AI_CONFIG,
            enabled: true,
            langgraphEnabled: true,
            langgraphCheckpointerProvider: 'memory',
          },
          undefined,
          [graphDef as unknown as ILangGraphDefinition<unknown, unknown>],
          mockRepo as IAiConversationRepositoryPort,
        ),
      ],
    })
      .overrideProvider(SCHEDULING_EXTRACTION_PORT)
      .useValue(mockExtractor)
      .overrideProvider(SCHEDULING_CLIENT_LOOKUP_PORT)
      .useValue({ searchClients: clientSearchMock, getClientById: jest.fn() })
      .overrideProvider(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
      .useValue({ searchProfessionals: profSearchMock, getProfessionalById: jest.fn() })
      .compile();

    const continuity = moduleRef.get(SchedulingConversationContinuityService);

    // Turn 1: ambiguous client -> NEEDS_CLARIFICATION with candidateOptions
    const turn1 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-tool-1',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });

    expect(turn1.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn1.executionResult.output?.validatedState.clientRef).toBeNull();
    expect(
      turn1.executionResult.output?.validatedState.clarification?.candidateOptions,
    ).toHaveLength(2);

    // Turn 2: disambiguated "Carlos Pérez" -> READY_FOR_ACTION with canonical clientRef & professionalRef
    const turn2 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-tool-1',
      turnId: 't2',
      userMessageId: 'm2',
      executionId: 'e2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Carlos Pérez',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });

    expect(turn2.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(turn2.executionResult.output?.validatedState.clientRef?.id).toBe('cli-1');
    expect(turn2.executionResult.output?.validatedState.professionalRef?.id).toBe('prof-1');
    expect(turn2.executionResult.output?.validatedState.clarification).toBeNull();

    await moduleRef.close();
  });
});
