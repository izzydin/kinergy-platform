import { randomUUID } from 'crypto';
import type {
  IGenerateGroundedAnswerUseCase,
  RAGTurnExecutionCommand,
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
import {
  createEmptySchedulingExtractionResult,
  type SchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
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
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from '../services/scheduling-tool-registry.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';
import type { SchedulingAgentState } from '../state/scheduling-agent-state.types';
import {
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';

function makeExtraction(opts: {
  intent?: SchedulingExtractionResult['intentClassification']['intent'];
  client?: string;
  professional?: string;
  date?: string;
  time?: string;
}): SchedulingExtractionResult {
  const base = createEmptySchedulingExtractionResult(opts.intent ?? 'CREATE_APPOINTMENT');
  return {
    ...base,
    intentClassification: {
      intent: opts.intent ?? 'CREATE_APPOINTMENT',
      isClear: true,
      ambiguityReason: null,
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
    metadata: {
      ...base.metadata,
      status: 'COMPLETE',
    },
  };
}

describe('DEMO-04.2.2-R5.6.2-R2 — Extraction Failure Propagation & Clarification Recovery', () => {
  const FIXED_NOW = new Date('2026-12-29T12:00:00.000Z');
  const tenantId = 'tenant-kinergy-main';
  const userId = 'staff-rec-1';
  const defaultPermissions = [
    ...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []),
    PERMISSIONS.USERS.READ,
  ];

  beforeEach(() => {
    jest.useFakeTimers({ advanceTimers: true });
    jest.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function buildHarness(extractor: ISchedulingIntentExtractorPort) {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const operationStore = new InMemorySchedulingBookingOperationStoreAdapter();

    const clientLookup: ISchedulingClientLookupPort = {
      searchClients: jest.fn().mockImplementation(async ({ query }: { query: string }) => {
        if (query.toLowerCase().includes('joan')) {
          return {
            items: [{ id: 'client-joan', fullName: 'Joan Peterson', status: 'ACTIVE' }],
            total: 1,
          };
        }
        if (query.toLowerCase().includes('carlos')) {
          return {
            items: [{ id: 'client-carlos', fullName: 'Carlos Díaz', status: 'ACTIVE' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      }),
      getClientById: jest.fn().mockResolvedValue(null),
    };

    const professionalLookup: ISchedulingProfessionalLookupPort = {
      searchProfessionals: jest.fn().mockImplementation(async ({ query }: { query: string }) => {
        if (query.toLowerCase().includes('therapist')) {
          return {
            items: [{ id: 'prof-1', displayName: 'Therapist Demo', role: 'Therapist' }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      }),
      getProfessionalById: jest.fn().mockResolvedValue(null),
    };

    const conversationRepo = {
      findById: async (tId: string, cId: string) => ({
        id: { value: cId },
        tenantId: tId,
        userId,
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

    const boundary = new SchedulingToolBoundaryService(trustedContextService);
    const identityResolver = new SchedulingIdentityResolverService(boundary);
    new SchedulingToolRegistryService(
      boundary,
      new SearchClientsToolHandler(clientLookup),
      undefined,
      new SearchProfessionalsToolHandler(professionalLookup),
    );

    const graph = new SchedulingClarificationGraph(
      extractor,
      new SchedulingEntityNormalizerService(),
      identityResolver,
      boundary,
    );

    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphExecutionTimeoutMs: 25_000,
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

    const ragOrchestrator: IGenerateGroundedAnswerUseCase = {
      execute: jest.fn().mockResolvedValue({
        answer: 'El gimnasio es para acondicionamiento y la kinesiología para rehabilitación.',
        grounded: true,
        sources: [],
        metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 5, finishReason: 'stop' },
      }),
    };

    const adapter = new RAGTurnPipelineAdapter(
      ragOrchestrator,
      turnRouter,
      routingClassifier,
      metrics,
    );
    return {
      adapter,
      executionService: executionServiceRef.current,
      trustedContextService,
      clientLookup,
      professionalLookup,
    };
  }

  function makeCommand(
    conversationId: string,
    turnId: string,
    userPrompt: string,
    attemptNumber = 1,
  ): RAGTurnExecutionCommand {
    return {
      conversationId,
      turnId,
      attemptId: `att-${turnId}`,
      userMessageId: `msg-${turnId}`,
      attemptNumber,
      tenantId,
      userPrompt,
      canonicalHistory: [],
      actorContext: {
        userId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      correlationId: `corr-${turnId}`,
    };
  }

  function getInteractionKind(result: { metadata: Record<string, unknown> }): string | undefined {
    const interaction = result.metadata['schedulingInteraction'] as { kind?: string } | undefined;
    return interaction?.kind;
  }

  it('prevents duplicate extraction on EXTRACTION_TIMEOUT and preserves NEEDS_CLARIFICATION + prior state', async () => {
    const extractMock = jest
      .fn()
      .mockResolvedValueOnce({
        extraction: makeExtraction({ client: 'Joan Peterson', date: '2026-12-29', time: '10:00' }),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 100,
      })
      // Turn 2 (RAG interruption): classifier runs extract, returns UNKNOWN, routed to NON_SCHEDULING
      .mockResolvedValueOnce({
        extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 50,
      })
      // Turn 3: classifier extraction times out — graph MUST NOT call extract() again!
      .mockRejectedValueOnce(
        new SchedulingExtractionException(
          'EXTRACTION_TIMEOUT',
          'Scheduling extraction timed out waiting for the LLM provider.',
        ),
      )
      .mockResolvedValueOnce({
        extraction: makeExtraction({
          client: 'Carlos Díaz',
          professional: 'Therapist Demo',
          date: '2026-12-29',
          time: '10:00',
        }),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 100,
      });

    const { adapter, executionService, trustedContextService } = buildHarness({
      extract: extractMock,
    });
    const convId = `conv-${randomUUID()}`;
    const trustedCtx = trustedContextService.buildTrustedContext({
      trustedAuth: {
        actorId: userId,
        tenantId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      conversationId: convId,
      executionId: 'exec-read',
    });

    // Turn 1: establishes NEEDS_CLARIFICATION with Joan Peterson
    const res1 = await adapter.executeTurn(
      makeCommand(convId, 't1', 'Quiero agendar una cita para Joan Peterson el 2026-12-29'),
    );
    expect(res1.outcome).toBe('SUCCESS');
    expect(extractMock).toHaveBeenCalledTimes(1);

    // Turn 2: RAG interruption still works
    const ragRes = await adapter.executeTurn(
      makeCommand(
        convId,
        't2-rag',
        '¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?',
      ),
    );
    expect(ragRes.outcome).toBe('SUCCESS');
    expect(ragRes.isGrounded).toBe(true);

    // Turn 3: Follow-up hits EXTRACTION_TIMEOUT in classifier -> MUST call extract() ONLY ONCE
    const callsBeforeTimeoutTurn = extractMock.mock.calls.length;
    const resTimeout = await adapter.executeTurn(
      makeCommand(convId, 't3', 'Para Joan Peterson con Therapist Demo el 2026-12-29'),
    );
    expect(extractMock).toHaveBeenCalledTimes(callsBeforeTimeoutTurn + 1);
    expect(resTimeout.outcome).toBe('SUCCESS');
    expect(getInteractionKind(resTimeout)).toBe('SCHEDULING_CLARIFICATION');

    // Checkpoint must remain in NEEDS_CLARIFICATION with Joan Peterson preserved
    const snapshotAfterTimeout = await executionService.getState<SchedulingAgentState>({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
    });
    expect(snapshotAfterTimeout?.values.phase).toBe('NEEDS_CLARIFICATION');
    expect(snapshotAfterTimeout?.values.error).toBeNull();
    expect(snapshotAfterTimeout?.values.untrustedExtraction.rawClientQuery).toBe('Joan Peterson');
    expect(snapshotAfterTimeout?.values.untrustedExtraction.rawDateText).toBe('2026-12-29');

    // Turn 4: User corrects client to Carlos Díaz -> overrides prior untrusted value
    const resRecovered = await adapter.executeTurn(
      makeCommand(convId, 't4', 'Mejor para Carlos Díaz con Therapist Demo el 2026-12-29'),
    );
    expect(resRecovered.outcome).toBe('SUCCESS');
    const snapshotAfterRecovery = await executionService.getState<SchedulingAgentState>({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
    });
    expect(snapshotAfterRecovery?.values.validatedState.clientRef?.displayLabel).toBe(
      'Carlos Díaz',
    );
    expect(snapshotAfterRecovery?.values.validatedState.professionalRef?.displayLabel).toBe(
      'Therapist Demo',
    );
  });

  it('prevents duplicate extraction on EXTRACTION_SCHEMA_VALIDATION_FAILED and preserves NEEDS_CLARIFICATION', async () => {
    const extractMock = jest
      .fn()
      .mockResolvedValueOnce({
        extraction: makeExtraction({ client: 'Joan Peterson', date: '2026-12-29', time: '10:00' }),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 100,
      })
      // Turn 2: classifier extraction fails schema validation — graph MUST NOT call extract() again!
      .mockRejectedValueOnce(
        new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          'Extraction output failed schema validation.',
        ),
      );

    const { adapter, executionService, trustedContextService } = buildHarness({
      extract: extractMock,
    });
    const convId = `conv-${randomUUID()}`;
    const trustedCtx = trustedContextService.buildTrustedContext({
      trustedAuth: {
        actorId: userId,
        tenantId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      conversationId: convId,
      executionId: 'exec-read',
    });

    await adapter.executeTurn(
      makeCommand(convId, 't1', 'Quiero agendar una cita para Joan Peterson el 2026-12-29'),
    );
    expect(extractMock).toHaveBeenCalledTimes(1);

    const res = await adapter.executeTurn(makeCommand(convId, 't2', 'Con Therapist Demo'));
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(res.outcome).toBe('SUCCESS');
    expect(getInteractionKind(res)).toBe('SCHEDULING_CLARIFICATION');

    const snapshot = await executionService.getState<SchedulingAgentState>({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
    });
    expect(snapshot?.values.phase).toBe('NEEDS_CLARIFICATION');
    expect(snapshot?.values.error).toBeNull();
  });

  it('prevents duplicate extraction on EXTRACTION_MALFORMED_OUTPUT and preserves NEEDS_CLARIFICATION without entity lookup or mutation', async () => {
    const extractMock = jest
      .fn()
      .mockResolvedValueOnce({
        extraction: makeExtraction({ client: 'Joan Peterson', date: '2026-12-29', time: '10:00' }),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1',
        attempts: 1,
        durationMs: 100,
      })
      .mockRejectedValueOnce(
        new SchedulingExtractionException(
          'EXTRACTION_MALFORMED_OUTPUT',
          'LLM response content is not valid JSON.',
        ),
      );

    const { adapter, executionService, trustedContextService, clientLookup, professionalLookup } =
      buildHarness({
        extract: extractMock,
      });
    const convId = `conv-${randomUUID()}`;
    const trustedCtx = trustedContextService.buildTrustedContext({
      trustedAuth: {
        actorId: userId,
        tenantId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      conversationId: convId,
      executionId: 'exec-read',
    });

    await adapter.executeTurn(
      makeCommand(convId, 't1', 'Quiero agendar una cita para Joan Peterson el 2026-12-29'),
    );
    expect(extractMock).toHaveBeenCalledTimes(1);
    const clientCallsAfterT1 = (clientLookup.searchClients as jest.Mock).mock.calls.length;
    const profCallsAfterT1 = (professionalLookup.searchProfessionals as jest.Mock).mock.calls
      .length;

    const res = await adapter.executeTurn(makeCommand(convId, 't2', 'Con Therapist Demo'));
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(res.outcome).toBe('SUCCESS');
    expect(getInteractionKind(res)).toBe('SCHEDULING_CLARIFICATION');
    // Recovery path MUST NOT execute entity resolution or availability/mutation tools
    expect(clientLookup.searchClients).toHaveBeenCalledTimes(clientCallsAfterT1);
    expect(professionalLookup.searchProfessionals).toHaveBeenCalledTimes(profCallsAfterT1);

    const snapshot = await executionService.getState<SchedulingAgentState>({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
    });
    expect(snapshot?.values.phase).toBe('NEEDS_CLARIFICATION');
    expect(snapshot?.values.error).toBeNull();
    expect(snapshot?.values.untrustedExtraction.rawClientQuery).toBe('Joan Peterson');
    expect(snapshot?.values.validatedState.bookingOperation).toBeNull();
    expect(snapshot?.values.validatedState.cancelOperation).toBeNull();
    expect(snapshot?.values.validatedState.rescheduleOperation).toBeNull();
  });

  it('preserves FAILED terminal behavior when EXTRACTION_TIMEOUT occurs during INITIALIZING (no active clarification)', async () => {
    const extractMock = jest
      .fn()
      .mockRejectedValueOnce(
        new SchedulingExtractionException(
          'EXTRACTION_TIMEOUT',
          'Scheduling extraction timed out waiting for the LLM provider.',
        ),
      );
    const { executionService, trustedContextService } = buildHarness({ extract: extractMock });
    const convId = `conv-${randomUUID()}`;
    const trustedCtx = trustedContextService.buildTrustedContext({
      trustedAuth: {
        actorId: userId,
        tenantId,
        roles: ['Receptionist'],
        permissions: defaultPermissions,
      },
      conversationId: convId,
      executionId: 'exec-read',
    });

    const result = await executionService.execute<
      Partial<SchedulingAgentState>,
      SchedulingAgentState
    >({
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      threadId: convId,
      trustedContext: trustedCtx,
      input: {
        phase: 'INITIALIZING',
        intent: 'UNKNOWN',
      },
      turnInput: {
        currentMessage: 'Agendar cita',
        facilityTimeZone: 'America/La_Paz',
      },
    });
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(result.output?.phase).toBe('FAILED');
    expect(result.output?.error?.code).toBe('EXTRACTION_TIMEOUT');
  });
});
