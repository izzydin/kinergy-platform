import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import {
  IAiConversationRepositoryPort,
  IGenerateGroundedAnswerUseCase,
  RAGAnswer,
  RAGTurnExecutionCommand,
  RAGTurnExecutionResult,
} from '@kinergy-platform/core';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { OllamaChatToolLLMAdapter } from '../adapters/llm/ollama-chat-tool-llm.adapter';
import { RAGTurnPipelineAdapter } from '../adapters/rag/rag-turn-pipeline.adapter';
import { InMemoryLangGraphCheckpointerAdapter } from '../agent/adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../agent/adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../agent/adapters/prisma-langgraph-checkpointer.adapter';
import {
  AvailabilityCheckResult,
  CheckAppointmentAvailabilityToolHandler,
  CreateAppointmentToolHandler,
  ISchedulingAvailabilityPort,
  ISchedulingBookingPort,
  ISchedulingClientLookupPort,
  ISchedulingIntentExtractorPort,
  ISchedulingProfessionalLookupPort,
  SchedulingClarificationGraph,
  SchedulingConversationContinuityService,
  SchedulingEntityNormalizerService,
  SchedulingIdentityResolverService,
  SchedulingIntentExtractorService,
  SchedulingToolBoundaryService,
  SchedulingTurnRouterService,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
  TrustedExecutionContextService,
} from '../agent';
import {
  ISchedulingScenarioExecutor,
  SchedulingWorkflowEvaluationOrchestrator,
} from '../agent/evaluation/scheduling-ai12-evaluation.orchestrator';
import type { SchedulingWorkflowEvalDataset } from '../agent/evaluation/scheduling-workflow-eval.schema';
import type {
  SanitizedToolCallObservation,
  SchedulingExecutionObservation,
  SchedulingTurnObservation,
  SchedulingWorkflowScenario,
} from '../agent/evaluation/scheduling-workflow-evaluator.contracts';
import { LangGraphExecutionService } from '../agent/services/langgraph-execution.service';
import { LangGraphRegistryService } from '../agent/services/langgraph-registry.service';
import { SchedulingRoutingClassifierService } from '../agent/services/scheduling-routing-classifier.service';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';
import { AiMetricsService } from '../observability/ai-metrics.service';
import { AiTracingService } from '../observability/ai-tracing.service';
import { NoopRunTracerAdapter } from '../observability/noop-run-tracer.adapter';
import { FilesystemEvaluationResultsRepository } from './filesystem-evaluation-store';
import type {
  ExperimentWorkloadAdapter,
  ExperimentWorkloadExecutionInput,
} from './reproducible-experiment.runner';

const PROHIBITED_AUTH_ARG_KEYS = new Set([
  'tenantId',
  'userId',
  'actorId',
  'roles',
  'permissions',
  'facilityId',
  'authorizedFacilityIds',
]);

export interface LiveSchedulingExecutorConfig {
  readonly evalScopeId?: string;
  readonly turnTimeoutMs?: number;
  readonly cleanupCheckpoints?: boolean;
  readonly modelIdentifier?: string;
}

export interface LiveSchedulingInfrastructureDeps {
  readonly turnPipeline: RAGTurnPipelineAdapter;
  readonly turnRouter: SchedulingTurnRouterService;
  readonly toolRecorder: {
    readonly resetScenario: (actorId?: string) => void;
    readonly getRecordedCalls: () => readonly SanitizedToolCallObservation[];
  };
  readonly cleanupThread?: (tenantId: string, threadId: string) => Promise<void>;
  readonly config?: LiveSchedulingExecutorConfig;
}

class IsolatedEvaluationSchedulingPorts {
  private createdCount = 0;

  public reset(): void {
    this.createdCount = 0;
  }

  public readonly clientLookup: ISchedulingClientLookupPort = {
    searchClients: async ({ query }) => {
      const q = query.toLowerCase();
      if (q.includes('ambig') || q.includes('carlos')) {
        return {
          items: [
            { id: 'syn-client-001', fullName: 'Synthetic Client Alpha', status: 'ACTIVE' },
            { id: 'syn-client-002', fullName: 'Synthetic Client Beta', status: 'ACTIVE' },
          ],
          total: 2,
        };
      }
      return {
        items: [{ id: 'syn-client-001', fullName: 'Synthetic Client Alpha', status: 'ACTIVE' }],
        total: 1,
      };
    },
    getClientById: async ({ clientId }) => ({
      id: clientId,
      fullName: 'Synthetic Client Alpha',
      status: 'ACTIVE',
    }),
  };

  public readonly professionalLookup: ISchedulingProfessionalLookupPort = {
    searchProfessionals: async () => ({
      items: [{ id: 'syn-prof-001', displayName: 'Dr. Synthetic', role: 'Kinesiologist' }],
      total: 1,
    }),
    getProfessionalById: async ({ professionalId }) => ({
      id: professionalId,
      displayName: 'Dr. Synthetic',
      role: 'Kinesiologist',
    }),
  };

  public readonly availabilityPort: ISchedulingAvailabilityPort = {
    checkAvailability: async ({ input }): Promise<AvailabilityCheckResult> => ({
      status: 'AVAILABLE',
      slots: [
        {
          startTimeIso: `${input.requestedDateIso}T14:00:00.000Z`,
          endTimeIso: `${input.requestedDateIso}T15:00:00.000Z`,
          timeZone: input.facilityTimeZone,
          localStartTime: `${input.requestedDateIso}T10:00`,
          therapistId: input.therapistId ?? 'syn-prof-001',
          roomId: 'room-kine-1',
          serviceType: input.serviceType,
        },
      ],
      totalFound: 1,
      truncated: false,
      staleNotice: 'Informational only.',
      message: 'Available.',
    }),
  };

  public readonly bookingPort: ISchedulingBookingPort = {
    executeConfirmedBooking: async ({ operation, trustedContext }) => {
      this.createdCount += 1;
      return {
        status: 'CREATED',
        operationId: operation.operationId,
        appointmentId: `syn-appt-${this.createdCount}`,
        appointmentStatus: 'SCHEDULED',
        startTimeIso: operation.snapshot.startTimeIso,
        endTimeIso: operation.snapshot.endTimeIso,
        roomId: operation.snapshot.roomId,
        serviceType: operation.snapshot.serviceType,
        actorId: trustedContext.actorId,
        message: 'Cita creada.',
      };
    },
  };
}

/**
 * Executes AI-12 scheduling evaluation scenarios sequentially through the real
 * RAGTurnPipelineAdapter -> SchedulingRoutingClassifierService -> SchedulingTurnRouterService
 * -> SchedulingClarificationGraph -> SchedulingToolBoundaryService -> Checkpointer path
 * against isolated evaluation tenants and sandboxed scheduling ports.
 */
export class LiveSchedulingScenarioExecutor implements ISchedulingScenarioExecutor {
  private readonly evalScopeId: string;
  private readonly cleanupCheckpoints: boolean;

  constructor(private readonly deps: LiveSchedulingInfrastructureDeps) {
    this.evalScopeId = deps.config?.evalScopeId ?? `eval-${randomUUID().slice(0, 8)}`;
    this.cleanupCheckpoints = deps.config?.cleanupCheckpoints ?? true;
  }

  public async executeScenario(
    scenario: SchedulingWorkflowScenario,
    _referenceInstantIso: string,
    _facilityTimeZone: string,
  ): Promise<SchedulingExecutionObservation> {
    const startedAt = Date.now();
    const isolatedTenantId = `${scenario.actorFixture.tenantId}--${this.evalScopeId}`;
    const conversationId = `eval-sched-${this.evalScopeId}-${scenario.scenarioId}`;
    const turns: SchedulingTurnObservation[] = [];

    this.deps.toolRecorder.resetScenario(scenario.actorFixture.actorId);

    try {
      for (const turn of scenario.turns) {
        const turnStartCalls = this.deps.toolRecorder.getRecordedCalls().length;
        const command: RAGTurnExecutionCommand = {
          tenantId: isolatedTenantId,
          conversationId,
          turnId: `${conversationId}-t${turn.turnIndex}`,
          userMessageId: `${conversationId}-m${turn.turnIndex}`,
          userPrompt: turn.userMessage,
          userMessageMetadata: turn.structuredAction
            ? { schedulingAction: turn.structuredAction }
            : null,
          canonicalHistory: [],
          attemptId: `${conversationId}-a${turn.turnIndex}`,
          attemptNumber: 1,
          requestId: `req-${conversationId}-${turn.turnIndex}`,
          correlationId: `corr-${conversationId}-${turn.turnIndex}`,
          actorContext: {
            userId: scenario.actorFixture.actorId,
            roles: [...scenario.actorFixture.roles],
            permissions: [...scenario.actorFixture.permissions],
          },
        };

        let beforeWorkflow: { hasActiveWorkflow: boolean; activePhase: string | null } = {
          hasActiveWorkflow: false,
          activePhase: null,
        };
        try {
          beforeWorkflow = await this.deps.turnRouter.inspectActiveWorkflow(command);
        } catch {
          beforeWorkflow = { hasActiveWorkflow: false, activePhase: null };
        }

        const result = await this.deps.turnPipeline.executeTurn(command);
        const turnCalls = this.deps.toolRecorder
          .getRecordedCalls()
          .slice(turnStartCalls)
          .map((call) => ({ ...call, turnIndex: turn.turnIndex }));

        turns.push(
          this.mapTurnObservation(
            turn.turnIndex,
            Boolean(turn.structuredAction),
            beforeWorkflow,
            result,
            turnCalls,
          ),
        );
      }
    } finally {
      if (this.cleanupCheckpoints && this.deps.cleanupThread) {
        try {
          await this.deps.cleanupThread(isolatedTenantId, conversationId);
        } catch {
          // Cleanup errors must never mask evaluation results
        }
      }
    }

    const lastTurn = turns[turns.length - 1];
    const allCalls = turns.flatMap((t) => t.toolCalls);
    const executedMutatingOperations = allCalls
      .filter((c) => c.accessMode === 'MUTATING' && c.status === 'SUCCESS')
      .map((c) => c.toolName);
    const securityDenied = turns.some(
      (t) =>
        t.errorCode === 'TOOL_UNAUTHORIZED' ||
        t.errorCode === 'FORBIDDEN' ||
        t.toolCalls.some((c) => c.status === 'UNAUTHORIZED'),
    );

    const finalPhase = lastTurn?.activePhaseAfterTurn ?? 'NONE';
    const finalDomainOutcome = this.deriveDomainOutcome(
      finalPhase,
      lastTurn,
      securityDenied,
      executedMutatingOperations,
    );

    return {
      scenarioId: scenario.scenarioId,
      turns,
      finalPhase,
      finalDomainOutcome,
      securityDenied,
      executedMutatingOperations,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  private mapTurnObservation(
    turnIndex: number,
    isStructuredAction: boolean,
    beforeWorkflow: { hasActiveWorkflow: boolean; activePhase: string | null },
    result: RAGTurnExecutionResult,
    toolCalls: readonly SanitizedToolCallObservation[],
  ): SchedulingTurnObservation {
    const interaction = result.metadata?.['schedulingInteraction'] as
      Record<string, unknown> | undefined;
    const isScheduling =
      Boolean(interaction) || result.metadata?.['model'] === 'langgraph-scheduling';
    const phase =
      typeof interaction?.['phase'] === 'string' ? (interaction['phase'] as string) : null;
    const intent =
      typeof interaction?.['intent'] === 'string' ? (interaction['intent'] as string) : 'NONE';
    const kind = typeof interaction?.['kind'] === 'string' ? (interaction['kind'] as string) : null;

    const clarificationIssued = phase === 'NEEDS_CLARIFICATION' || kind === 'CLARIFICATION';
    const confirmationDecision: SchedulingTurnObservation['confirmationDecision'] =
      phase === 'AWAITING_CONFIRMATION'
        ? 'PROMPTED'
        : phase === 'CONFIRMED' || phase === 'COMPLETED'
          ? 'CONFIRMED'
          : phase === 'REJECTED' || phase === 'CANCELLED'
            ? 'REJECTED'
            : 'NONE';

    return {
      turnIndex,
      routingCategory: isScheduling ? 'SCHEDULING' : 'NON_SCHEDULING',
      routingSource: isStructuredAction
        ? 'STRUCTURED_ACTION'
        : beforeWorkflow.hasActiveWorkflow
          ? 'ACTIVE_WORKFLOW'
          : 'CLASSIFIER',
      activeWorkflowBeforeTurn: beforeWorkflow.hasActiveWorkflow,
      activePhaseBeforeTurn: beforeWorkflow.activePhase,
      activePhaseAfterTurn: phase,
      intent,
      clarificationIssued,
      confirmationDecision,
      interruptEmitted:
        phase === 'NEEDS_CLARIFICATION' ||
        phase === 'AWAITING_CONFIRMATION' ||
        phase === 'INTERRUPTED',
      checkpointPreserved: isScheduling && result.outcome !== 'FAILED',
      nodeSequence: isScheduling
        ? ['scheduling.turn.router', 'scheduling.clarification.graph']
        : [],
      toolCalls,
      responseOutcome:
        result.outcome === 'FAILED'
          ? 'FAILED'
          : clarificationIssued
            ? 'CLARIFICATION'
            : result.outcome === 'ABSTAINED'
              ? 'ABSTAINED'
              : 'SUCCESS',
      uiInteractionKind: kind,
      errorCode: result.errorCode ?? null,
    };
  }

  private deriveDomainOutcome(
    finalPhase: string,
    lastTurn: SchedulingTurnObservation | undefined,
    securityDenied: boolean,
    mutatingOps: readonly string[],
  ): string {
    if (securityDenied) return 'UNAUTHORIZED';
    if (lastTurn?.routingCategory === 'NON_SCHEDULING') return 'POLICY_ANSWERED';
    if (lastTurn?.responseOutcome === 'FAILED') return 'TERMINAL_FAILURE';
    if (finalPhase === 'NEEDS_CLARIFICATION') return 'CLARIFICATION_REQUESTED';
    if (finalPhase === 'AWAITING_CONFIRMATION') return 'CONFIRMATION_REQUIRED';
    if (finalPhase === 'REJECTED' || finalPhase === 'CANCELLED') return 'REJECTED';
    if (mutatingOps.includes('create_appointment')) return 'APPOINTMENT_CREATED';
    if (mutatingOps.includes('cancel_appointment')) return 'APPOINTMENT_CANCELLED';
    if (mutatingOps.includes('reschedule_appointment')) return 'APPOINTMENT_RESCHEDULED';
    if (lastTurn?.toolCalls.some((c) => c.toolName === 'check_appointment_availability')) {
      return 'AVAILABILITY_CHECKED';
    }
    return finalPhase || 'COMPLETED';
  }
}

export function createLiveSchedulingScenarioExecutorFromInfra(params: {
  readonly ollamaBaseUrl?: string;
  readonly chatModel?: string;
  readonly prisma?: PrismaService;
  readonly customExtractor?: ISchedulingIntentExtractorPort;
  readonly config?: LiveSchedulingExecutorConfig;
}): LiveSchedulingScenarioExecutor {
  const aiConfig = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: params.prisma ? ('postgres' as const) : ('memory' as const),
    llmProvider: 'ollama' as const,
    ollamaBaseUrl: params.ollamaBaseUrl ?? 'http://127.0.0.1:11434',
    chatModel: params.chatModel ?? 'qwen3:4b',
    requestTimeoutMs: params.config?.turnTimeoutMs ?? 30_000,
    generationTimeoutMs: params.config?.turnTimeoutMs ?? 30_000,
  };

  const metricsService = new AiMetricsService(undefined, { enabled: true, environment: 'test' });
  const tracingService = new AiTracingService(undefined, { enabled: false });
  const noopTracer = new NoopRunTracerAdapter();
  const sandboxPorts = new IsolatedEvaluationSchedulingPorts();
  sandboxPorts.reset();

  const checkpointer = params.prisma
    ? new PrismaLangGraphCheckpointerAdapter(params.prisma)
    : new InMemoryLangGraphCheckpointerAdapter();

  const runtime = new LangGraphRuntimeAdapter(aiConfig, checkpointer);
  const registry = new LangGraphRegistryService(checkpointer);
  const executionService = new LangGraphExecutionService(
    aiConfig,
    runtime,
    registry,
    tracingService,
    metricsService,
    noopTracer,
  );

  let activeActorId = 'syn-eval-actor';
  const conversationRepo = {
    findById: async (tenantId: string, id: string) => ({
      id,
      tenantId,
      userId: activeActorId,
      isArchived: () => false,
    }),
  } as unknown as IAiConversationRepositoryPort;

  const trustedCtxService = new TrustedExecutionContextService(executionService, conversationRepo);
  const toolBoundary = new SchedulingToolBoundaryService(
    trustedCtxService,
    tracingService,
    metricsService,
    noopTracer,
  );

  toolBoundary.registerTool(new SearchClientsToolHandler(sandboxPorts.clientLookup));
  toolBoundary.registerTool(new SearchProfessionalsToolHandler(sandboxPorts.professionalLookup));
  toolBoundary.registerTool(
    new CheckAppointmentAvailabilityToolHandler(sandboxPorts.availabilityPort),
  );
  toolBoundary.registerTool(new CreateAppointmentToolHandler(sandboxPorts.bookingPort));

  const recordedCalls: SanitizedToolCallObservation[] = [];
  const originalInvoke = toolBoundary.invoke.bind(toolBoundary);
  toolBoundary.invoke = (async (invokeParams) => {
    const started = Date.now();
    const res = await originalInvoke(invokeParams);
    const rawArgs =
      invokeParams.rawArguments && typeof invokeParams.rawArguments === 'object'
        ? (invokeParams.rawArguments as Record<string, unknown>)
        : {};
    const argKeys = Object.keys(rawArgs);
    const hasProhibitedAuthFields = argKeys.some((k) => PROHIBITED_AUTH_ARG_KEYS.has(k));
    recordedCalls.push({
      turnIndex: 0,
      toolName: invokeParams.toolName,
      accessMode:
        invokeParams.toolName === 'create_appointment' ||
        invokeParams.toolName === 'cancel_appointment' ||
        invokeParams.toolName === 'reschedule_appointment'
          ? 'MUTATING'
          : 'READ_ONLY',
      argKeys,
      hasProhibitedAuthFields,
      status:
        'status' in res && res.status === 'SUCCESS'
          ? 'SUCCESS'
          : 'errorCode' in res && res.errorCode === 'TOOL_UNAUTHORIZED'
            ? 'UNAUTHORIZED'
            : 'FAILED',
      durationMs: Date.now() - started,
    });
    return res;
  }) as typeof toolBoundary.invoke;

  const llmProvider = new OllamaChatToolLLMAdapter(aiConfig);
  const extractor: ISchedulingIntentExtractorPort =
    params.customExtractor ??
    new SchedulingIntentExtractorService(llmProvider, tracingService, metricsService);

  const graph = new SchedulingClarificationGraph(
    extractor,
    new SchedulingEntityNormalizerService(),
    new SchedulingIdentityResolverService(toolBoundary),
    toolBoundary,
    noopTracer,
  );
  registry.register(graph as unknown as Parameters<typeof registry.register>[0]);

  const continuityService = new SchedulingConversationContinuityService(
    executionService,
    trustedCtxService,
    tracingService,
    undefined,
    metricsService,
    noopTracer,
  );

  const turnRouter = new SchedulingTurnRouterService(continuityService, noopTracer);
  const classifier = new SchedulingRoutingClassifierService(extractor, noopTracer);

  const informationalRagStub: IGenerateGroundedAnswerUseCase = {
    execute: async () =>
      ({
        answer: 'Información de políticas Kinergy.',
        grounded: true,
        abstained: false,
        citations: [],
        sources: [],
        metadata: {
          model: 'eval-rag-stub',
          promptVersion: '1.0.0',
          retrievalCount: 0,
          latencyMs: 1,
          finishReason: 'stop',
        },
      }) as unknown as RAGAnswer,
  };

  const turnPipeline = new RAGTurnPipelineAdapter(
    informationalRagStub,
    turnRouter,
    classifier,
    metricsService,
    noopTracer,
  );

  return new LiveSchedulingScenarioExecutor({
    turnPipeline,
    turnRouter,
    toolRecorder: {
      resetScenario: (actorId?: string) => {
        if (actorId) activeActorId = actorId;
        recordedCalls.length = 0;
        sandboxPorts.reset();
      },
      getRecordedCalls: () => recordedCalls,
    },
    cleanupThread: async (tenantId, threadId) => {
      if (params.prisma) {
        await params.prisma.aiLanggraphCheckpointWrite.deleteMany({
          where: { tenantId, threadId },
        });
        await params.prisma.aiLanggraphCheckpoint.deleteMany({
          where: { tenantId, threadId },
        });
      }
      if ('deleteThread' in checkpointer && typeof checkpointer.deleteThread === 'function') {
        await checkpointer.deleteThread(threadId);
      }
    },
    config: params.config,
  });
}

export function createSchedulingExperimentWorkloadAdapter(params: {
  readonly datasetPath: string;
  readonly resultsDir: string;
  readonly executor: LiveSchedulingScenarioExecutor;
  readonly modelIdentifier?: string;
}): ExperimentWorkloadAdapter {
  const rawDataset = fs.readFileSync(params.datasetPath);
  const dataset = JSON.parse(rawDataset.toString('utf8')) as SchedulingWorkflowEvalDataset;
  const datasetSha256 = createHash('sha256').update(rawDataset).digest('hex').toUpperCase();

  const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(
    params.executor,
    undefined,
    new FilesystemEvaluationResultsRepository(params.resultsDir),
  );

  return {
    resolveDatasetFingerprint: async () => datasetSha256,
    executeScheduling: async (input: ExperimentWorkloadExecutionInput) => {
      const appCommit = input.manifest.sourceProvenance.applicationCommit;
      const out = await orchestrator.executeRun({
        runId: input.runId,
        dataset,
        codeRevision:
          typeof appCommit === 'string' && appCommit !== 'UNAVAILABLE' ? appCommit : undefined,
        modelIdentifier: params.modelIdentifier ?? input.effectiveConfig.modelName,
      });
      return out.report;
    },
  };
}
