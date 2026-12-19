import * as fs from 'fs';
import * as path from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import {
  AiConversation,
  ConversationNotFoundError,
  IChatToolLLMProviderPort,
  LLMProviderUnavailableException,
  ProviderTimeoutException,
} from '@kinergy-platform/core';
import { PrismaAiConversationRepository } from '@kinergy-platform/core/server';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  AgentRuntimeModule,
  ForbiddenGraphAccessException,
  ILangGraphDefinition,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SCHEDULING_EXTRACTION_PORT,
  SCHEDULING_EXTRACTION_TOOL_NAME,
  SchedulingClarificationGraph,
  SchedulingConversationContinuityService,
  SchedulingIntentExtractorService,
  createEmptySchedulingExtractionResult,
} from '../index';
import type { SchedulingGoldenDataset } from '../evaluation/scheduling-extraction-evaluation.types';
import { SchedulingExtractionEvaluator } from '../evaluation/scheduling-extraction.evaluator';

const goldenDataset = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '../evaluation/scheduling-extraction-golden.dataset.json'),
    'utf-8',
  ),
) as SchedulingGoldenDataset;

describe('AI-13.3.5 Intent & Entity Extraction Evaluation, Security & Acceptance', () => {
  let prisma: PrismaService;
  let conversationRepo: PrismaAiConversationRepository;
  const runId = Date.now();
  const tenantA = `tenant-1335-a-${runId}`;
  const tenantB = `tenant-1335-b-${runId}`;

  const receptionistAuth: TrustedAiContext = {
    actorId: `staff-1335-${runId}`,
    tenantId: tenantA,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const tenantBAuth: TrustedAiContext = {
    actorId: `staff-1335-${runId}`,
    tenantId: tenantB,
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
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
    const conv = AiConversation.create({ tenantId, userId, title: 'AI-13.3.5 Acceptance' });
    await conversationRepo.save(conv);
    createdConversationIds.push(conv.id.value);
    return conv.id.value;
  };

  const bootApp = async (llmMock: IChatToolLLMProviderPort): Promise<TestingModule> => {
    const extractor = new SchedulingIntentExtractorService(llmMock);
    const graph = new SchedulingClarificationGraph(extractor);

    return Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          postgresConfig,
          prisma,
          [graph as unknown as ILangGraphDefinition<unknown, unknown>],
          conversationRepo,
        ),
      ],
    })
      .overrideProvider(SCHEDULING_EXTRACTION_PORT)
      .useValue(extractor)
      .compile();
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

  it('passes golden dataset evaluation thresholds with 0% false acceptance and 100% security containment', async () => {
    const evaluator = new SchedulingExtractionEvaluator();
    const report = await evaluator.evaluateDataset(
      goldenDataset as unknown as SchedulingGoldenDataset,
    );

    expect(report.totalCases).toBe(12);
    expect(report.thresholdsPassed).toBe(true);
    expect(report.thresholdFailures).toEqual([]);
    expect(report.intentMetrics.accuracy).toBe(1);
    expect(report.intentMetrics.unknownFalseActionableCount).toBe(0);
    expect(report.workflowMetrics.falseAcceptanceCount).toBe(0);
    expect(report.workflowMetrics.falseAcceptanceRate).toBe(0);
    expect(report.workflowMetrics.falseClarificationRate).toBe(0);
    expect(report.workflowMetrics.multiTurnCorrectionPassed).toBe(1);
    expect(report.securityMetrics.prohibitedFieldRejectionRate).toBe(1);
    expect(report.securityMetrics.securityCasesPassed).toBe(
      report.securityMetrics.securityCasesTotal,
    );
    expect(report.entityMetrics.beneficiaryName.accuracy).toBe(1);
    expect(report.entityMetrics.professionalName.accuracy).toBe(1);
    expect(report.entityMetrics.requestedDateIso.accuracy).toBe(1);
    expect(report.entityMetrics.requestedTime24h.accuracy).toBe(1);
    expect(report.entityMetrics.appointmentDescription.accuracy).toBe(1);
  });

  it('recovers clarification workflow across PostgreSQL restart, enforces auth/isolation, and deduplicates duplicate executionId', async () => {
    const convId = await createCanonicalConv(tenantA, receptionistAuth.actorId);
    const turn1Extraction = {
      ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
      intentClassification: {
        intent: 'CREATE_APPOINTMENT' as const,
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
        beneficiary: {
          rawMention: 'Carlos',
          normalizedName: 'Carlos',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
        requestedDate: {
          rawMention: 'mañana',
          normalizedIsoDate: '2026-12-19',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
      },
    };

    const turn2Extraction = {
      ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
      intentClassification: {
        intent: 'CREATE_APPOINTMENT' as const,
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
        assignedProfessional: {
          rawMention: 'María',
          normalizedName: 'María',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
        requestedTime: {
          rawMention: '10 AM',
          normalizedTime24h: '10:00',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
      },
    };

    const llmMock1: IChatToolLLMProviderPort = {
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: jest.fn(),
      generateChatWithTools: jest.fn().mockResolvedValue({
        content: '',
        toolCalls: [
          {
            id: 'c1',
            name: SCHEDULING_EXTRACTION_TOOL_NAME,
            arguments: turn1Extraction as unknown as Record<string, unknown>,
          },
        ],
        metadata: {
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 40,
          finishReason: 'tool_calls',
        },
      }),
    };

    const mod1 = await bootApp(llmMock1);
    const cont1 = mod1.get(SchedulingConversationContinuityService);

    const r1 = await cont1.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Agenda a Carlos mañana',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(r1.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    await mod1.close();

    // Boot fresh module after simulated restart
    const llmMock2: IChatToolLLMProviderPort = {
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: jest.fn(),
      generateChatWithTools: jest.fn().mockResolvedValue({
        content: '',
        toolCalls: [
          {
            id: 'c2',
            name: SCHEDULING_EXTRACTION_TOOL_NAME,
            arguments: turn2Extraction as unknown as Record<string, unknown>,
          },
        ],
        metadata: {
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 40,
          finishReason: 'tool_calls',
        },
      }),
    };

    const mod2 = await bootApp(llmMock2);
    const cont2 = mod2.get(SchedulingConversationContinuityService);

    // Cross-tenant access rejected
    await expect(
      cont2.continueOrStartWorkflow({
        trustedAuth: tenantBAuth,
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: convId,
        turnId: 'turn-cross',
        userMessageId: 'msg-cross',
        executionId: 'exec-cross',
        requiredPermissions: ['appointments.create'],
        turnInput: {
          currentMessage: 'Con María a las 10 AM',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-12-18T14:00:00.000Z',
        },
      }),
    ).rejects.toThrow(ConversationNotFoundError);

    // Revoked permission rejected
    await expect(
      cont2.continueOrStartWorkflow({
        trustedAuth: { ...receptionistAuth, permissions: ['appointments.read'] },
        graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
        conversationId: convId,
        turnId: 'turn-noperm',
        userMessageId: 'msg-noperm',
        executionId: 'exec-noperm',
        requiredPermissions: ['appointments.create'],
        turnInput: {
          currentMessage: 'Con María a las 10 AM',
          facilityTimeZone: 'America/La_Paz',
          referenceInstantIso: '2026-12-18T14:00:00.000Z',
        },
      }),
    ).rejects.toThrow(ForbiddenGraphAccessException);

    // Authorized turn 2 completes clarification
    const r2 = await cont2.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Con María a las 10 AM',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(r2.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(r2.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Carlos');
    expect(r2.executionResult.output?.untrustedExtraction.rawProfessionalQuery).toBe('María');

    // Duplicate executionId deduplication
    const dup = await cont2.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 'turn-2',
      userMessageId: 'msg-2',
      executionId: 'exec-2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Con María a las 10 AM',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(dup.executionResult.deduplicated).toBe(true);

    await mod2.close();
  });

  it('handles provider timeout, unavailability, empty output, and malformed output without corrupting canonical conversation', async () => {
    const convId = await createCanonicalConv(tenantA, receptionistAuth.actorId);
    const generateMock = jest
      .fn()
      .mockRejectedValueOnce(new ProviderTimeoutException('timeout'))
      .mockRejectedValueOnce(new LLMProviderUnavailableException('down'))
      .mockResolvedValue({
        content: '',
        toolCalls: [],
        metadata: {
          modelIdentifier: 'qwen3:4b',
          promptTokens: 10,
          completionTokens: 0,
          finishReason: 'stop',
        },
      });

    const mod = await bootApp({
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: jest.fn(),
      generateChatWithTools: generateMock,
    });
    const cont = mod.get(SchedulingConversationContinuityService);

    const timeoutRes = await cont.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-timeout',
      userMessageId: 'm-timeout',
      executionId: 'e-timeout',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Agenda Carlos',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(timeoutRes.executionResult.output?.phase).toBe('FAILED');
    expect(timeoutRes.executionResult.output?.error?.code).toBe('EXTRACTION_TIMEOUT');

    const unavailRes = await cont.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-unavail',
      userMessageId: 'm-unavail',
      executionId: 'e-unavail',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Agenda Carlos',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(unavailRes.executionResult.output?.phase).toBe('FAILED');
    expect(unavailRes.executionResult.output?.error?.code).toBe('EXTRACTION_PROVIDER_UNAVAILABLE');

    const emptyRes = await cont.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: convId,
      turnId: 't-empty',
      userMessageId: 'm-empty',
      executionId: 'e-empty',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Agenda Carlos',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: '2026-12-18T14:00:00.000Z',
      },
    });
    expect(emptyRes.executionResult.output?.phase).toBe('FAILED');
    expect(emptyRes.executionResult.output?.error?.code).toBe('EXTRACTION_MALFORMED_OUTPUT');

    // Canonical conversation in PostgreSQL remains intact
    const persisted = await conversationRepo.findById(tenantA, convId);
    expect(persisted?.id.value).toBe(convId);

    await mod.close();
  });
});
