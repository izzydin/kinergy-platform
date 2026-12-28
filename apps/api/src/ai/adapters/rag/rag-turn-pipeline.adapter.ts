import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import {
  IRAGTurnPipelinePort,
  RAGTurnExecutionCommand,
  RAGTurnExecutionResult,
  RAGTurnExecutionOutcome,
  IGenerateGroundedAnswerUseCase,
  GENERATE_GROUNDED_ANSWER_USE_CASE_PORT,
  GenerationCancelledException,
  ProviderTimeoutException,
  VisibilityScope,
  AiFailureClassifier,
} from '@kinergy-platform/core';
import { SchedulingTurnRouterService } from '../../agent/services/scheduling-turn-router.service';
import {
  createSchedulingTurnBudget,
  DEFAULT_SCHEDULING_TURN_BUDGET_MS,
} from '../../agent/contracts/scheduling-turn-budget';
import { SchedulingRoutingClassifierService } from '../../agent/services/scheduling-routing-classifier.service';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';

/**
 * Adapter bridging AI-09.3 conversation turn execution to the AI-08 RAG grounded generation pipeline.
 *
 * Guarantees:
 * 1. AI-08 is invoked through the canonical IGenerateGroundedAnswerUseCase port.
 * 2. Canonical conversation history is supplied directly to AI-08 without creating a secondary store.
 * 3. Does NOT pass conversationId to AI-08 so AI-08 never writes to in-memory or duplicate tables.
 * 4. Catches and translates pipeline cancellations, abstentions, and errors into typed outcomes.
 * 5. Returns verifiable source citations and telemetry metadata for AI-09.3 persistence.
 */
@Injectable()
export class RAGTurnPipelineAdapter implements IRAGTurnPipelinePort {
  private readonly logger = new Logger(RAGTurnPipelineAdapter.name);

  constructor(
    @Inject(GENERATE_GROUNDED_ANSWER_USE_CASE_PORT)
    private readonly ragOrchestrator: IGenerateGroundedAnswerUseCase,
    @Optional()
    private readonly schedulingTurnRouter?: SchedulingTurnRouterService,
    @Optional()
    private readonly schedulingRoutingClassifier?: SchedulingRoutingClassifierService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  public async executeTurn(command: RAGTurnExecutionCommand): Promise<RAGTurnExecutionResult> {
    const isCanaryEligible = this.schedulingTurnRouter
      ? typeof this.schedulingTurnRouter.isSchedulingEnabledForContext === 'function'
        ? this.schedulingTurnRouter.isSchedulingEnabledForContext({
            tenantId: command.tenantId,
            actorId: command.actorContext.userId,
          })
        : this.schedulingTurnRouter.isSchedulingEnabled()
      : false;

    if (
      command.userMessageMetadata &&
      'schedulingAction' in command.userMessageMetadata &&
      command.userMessageMetadata['schedulingAction'] !== undefined
    ) {
      if (!this.schedulingTurnRouter || !isCanaryEligible) {
        return {
          outcome: 'FAILED',
          content: '',
          isGrounded: false,
          sources: [],
          metadata: {
            model: 'langgraph-scheduling',
            retrievalCount: 0,
            latencyMs: 0,
            finishReason: 'scheduling_unavailable',
          },
          errorCode: 'SCHEDULING_UNAVAILABLE',
          errorMessage: 'El servicio de agendamiento no está disponible en este momento.',
        };
      }
      this.logger.log(
        `Routing turn '${command.turnId}' to scheduling (STRUCTURED_ACTION) correlationId=${command.correlationId ?? 'none'}`,
      );
      const { budget, dispose } = createSchedulingTurnBudget(
        DEFAULT_SCHEDULING_TURN_BUDGET_MS,
        command.signal,
      );
      try {
        return await this.schedulingTurnRouter.executeSchedulingTurn(command, {
          turnBudget: budget,
        });
      } finally {
        dispose();
      }
    }

    if (this.schedulingTurnRouter && this.schedulingRoutingClassifier && isCanaryEligible) {
      const { budget, dispose } = createSchedulingTurnBudget(
        DEFAULT_SCHEDULING_TURN_BUDGET_MS,
        command.signal,
      );
      try {
        const routingStartedAt = Date.now();
        const routingDecision = await this.runRoutingDecisionSpan(
          command,
          budget,
          routingStartedAt,
        );
        if ('earlyFailure' in routingDecision) {
          return routingDecision.earlyFailure;
        }
        const { classification, hasActiveWorkflow } = routingDecision;

        if (classification.errorCode) {
          this.metricsService?.recordRequestFailed({
            operation: 'scheduling.routing',
            provider: 'ollama',
            model: 'routing-classifier',
            errorCategory: 'ROUTING_ERROR',
            errorCode: classification.errorCode,
            durationMs: Date.now() - routingStartedAt,
          });
          this.logger.warn(
            `Routing classification failed for turn '${command.turnId}': code=${classification.errorCode} correlationId=${command.correlationId ?? 'none'}`,
          );
          return {
            outcome: 'FAILED',
            content: '',
            isGrounded: false,
            sources: [],
            metadata: {
              model: 'langgraph-scheduling-router',
              retrievalCount: 0,
              latencyMs: Date.now() - routingStartedAt,
              finishReason: 'routing_classification_failed',
            },
            errorCode: 'ROUTING_CLASSIFICATION_FAILED',
            errorMessage:
              'No se pudo interpretar la solicitud en este momento. Por favor intenta nuevamente.',
          };
        }

        if (classification.category === 'SCHEDULING') {
          this.metricsService?.recordRequestCompleted({
            operation: 'scheduling.routing.selected_scheduling',
            provider: 'langgraph',
            model: 'langgraph-scheduling',
            status: 'SUCCESS',
            durationMs: Date.now() - routingStartedAt,
          });
          this.logger.log(
            `Routing turn '${command.turnId}' to scheduling (intent=${classification.intent}, source=${classification.source}) correlationId=${command.correlationId ?? 'none'}`,
          );
          return await this.schedulingTurnRouter.executeSchedulingTurn(command, {
            preExtractedOutcome: classification.extractionOutcome,
            preExtractedFailure: classification.extractionFailure,
            turnBudget: budget,
          });
        }

        if (classification.category === 'AMBIGUOUS') {
          this.metricsService?.recordRequestCompleted({
            operation: 'scheduling.routing.selected_ambiguous',
            provider: 'langgraph',
            model: 'langgraph-scheduling-router',
            status: 'SUCCESS',
            durationMs: Date.now() - routingStartedAt,
          });
          this.logger.log(
            `Routing turn '${command.turnId}' to ambiguous clarification (intent=${classification.intent}) correlationId=${command.correlationId ?? 'none'}`,
          );
          return {
            outcome: 'SUCCESS',
            content:
              classification.ambiguityReason ??
              '¿Deseas gestionar una cita de kinesiología o hacer una consulta clínica general?',
            isGrounded: false,
            sources: [],
            metadata: {
              model: 'langgraph-scheduling-router',
              retrievalCount: 0,
              latencyMs: Date.now() - routingStartedAt,
              finishReason: 'routing_clarification',
            },
          };
        }

        this.metricsService?.recordRequestCompleted({
          operation: 'scheduling.routing.selected_rag',
          provider: 'rag',
          model: 'ai-08-rag',
          status: 'SUCCESS',
          durationMs: Date.now() - routingStartedAt,
        });
        this.logger.log(
          `Routing turn '${command.turnId}' to RAG (category=${classification.category}, hasActiveWorkflow=${hasActiveWorkflow}) correlationId=${command.correlationId ?? 'none'}`,
        );
      } finally {
        dispose();
      }
    }

    try {
      const ragAnswer = await this.ragOrchestrator.execute({
        query: command.userPrompt,
        authContext: {
          tenantId: command.tenantId,
          userId: command.actorContext.userId,
          roles: [...command.actorContext.roles],
          allowedVisibilityScopes: this.resolveVisibilityScopes(command.actorContext.roles),
        },
        // We pass the canonical history directly as ChatMessage objects.
        // Omit conversationId so AI-08 does not maintain a second in-memory/duplicate store.
        conversationHistory: command.canonicalHistory,
        signal: command.signal,
        searchMode: command.executionConfig?.searchMode,
        topK: command.executionConfig?.topK,
        minSimilarity: command.executionConfig?.minSimilarity,
        documentIds: command.executionConfig?.documentIds
          ? [...command.executionConfig.documentIds]
          : undefined,
        requestId: command.requestId,
        correlationId: command.correlationId,
      });

      const finishReason = ragAnswer.metadata?.finishReason;
      const isAbstention =
        !ragAnswer.grounded &&
        (finishReason === 'insufficient_context' ||
          finishReason === 'LOW_SIMILARITY' ||
          finishReason === 'CONTEXT_BUDGET_EXCEEDED' ||
          finishReason === 'INSUFFICIENT_EVIDENCE' ||
          finishReason === 'EMPTY_CHUNK_CONTENT');

      const outcome: RAGTurnExecutionOutcome = isAbstention ? 'ABSTAINED' : 'SUCCESS';

      return {
        outcome,
        content: ragAnswer.answer,
        isGrounded: ragAnswer.grounded,
        sources: ragAnswer.sources,
        metadata: {
          ...ragAnswer.metadata,
        },
      };
    } catch (error: unknown) {
      const partialContent =
        typeof (error as { partialContent?: unknown })?.partialContent === 'string'
          ? (error as { partialContent: string }).partialContent
          : '';

      if (
        error instanceof GenerationCancelledException ||
        (error instanceof Error && error.name === 'AbortError') ||
        (command.signal && command.signal.aborted)
      ) {
        this.logger.log(`Turn '${command.turnId}' execution was cancelled.`);
        return {
          outcome: 'CANCELLED',
          content: partialContent,
          isGrounded: false,
          sources: [],
          metadata: {
            model: 'none',
            retrievalCount: 0,
            latencyMs: 0,
            finishReason: 'cancelled',
          },
          errorMessage: 'Generation was cancelled.',
        };
      }

      if (
        error instanceof ProviderTimeoutException ||
        (error instanceof Error && error.name === 'TimeoutError')
      ) {
        const sanitizedTimeout = AiFailureClassifier.sanitizeErrorMessage((error as Error).message);
        this.logger.warn(`Turn '${command.turnId}' execution timed out: ${sanitizedTimeout}`);
        return {
          outcome: 'FAILED',
          content: partialContent,
          isGrounded: false,
          sources: [],
          metadata: {
            model: 'none',
            retrievalCount: 0,
            latencyMs: 0,
            finishReason: 'timeout',
          },
          errorCode: 'PROVIDER_TIMEOUT',
          errorMessage: sanitizedTimeout,
        };
      }

      const rawErrorMessage = error instanceof Error ? error.message : 'Unknown generation error';
      const safeErrorMessage = AiFailureClassifier.sanitizeErrorMessage(rawErrorMessage);
      const errorCode =
        (error as { code?: string })?.code ??
        (error as { errorCode?: string })?.errorCode ??
        'RAG_GENERATION_FAILED';

      this.logger.error(
        `Turn '${command.turnId}' execution failed [${errorCode}]: ${safeErrorMessage}`,
      );

      return {
        outcome: 'FAILED',
        content: partialContent,
        isGrounded: false,
        sources: [],
        metadata: {
          model: 'none',
          retrievalCount: 0,
          latencyMs: 0,
          finishReason: 'error',
        },
        errorCode,
        errorMessage: safeErrorMessage,
      };
    }
  }

  private resolveVisibilityScopes(roles: readonly string[]): VisibilityScope[] {
    if (!roles || roles.length === 0) {
      return [];
    }
    const scopes = new Set<VisibilityScope>([VisibilityScope.ALL_STAFF]);
    for (const r of roles) {
      const lower = r.toLowerCase();
      if (['owner', 'superadmin', 'admin', 'management', 'manager'].includes(lower)) {
        scopes.add(VisibilityScope.CLINICAL_STAFF);
        scopes.add(VisibilityScope.MANAGEMENT);
      } else if (['doctor', 'physiotherapist', 'therapist', 'clinical'].includes(lower)) {
        scopes.add(VisibilityScope.CLINICAL_STAFF);
      }
    }
    return Array.from(scopes);
  }

  private async runRoutingDecisionSpan(
    command: RAGTurnExecutionCommand,
    budget: ReturnType<typeof createSchedulingTurnBudget>['budget'],
    routingStartedAt: number,
  ): Promise<
    | { readonly earlyFailure: RAGTurnExecutionResult }
    | {
        readonly classification: Awaited<
          ReturnType<SchedulingRoutingClassifierService['classifyTurn']>
        >;
        readonly hasActiveWorkflow: boolean;
      }
  > {
    const executeRouting = async (): Promise<
      | { readonly earlyFailure: RAGTurnExecutionResult }
      | {
          readonly classification: Awaited<
            ReturnType<SchedulingRoutingClassifierService['classifyTurn']>
          >;
          readonly hasActiveWorkflow: boolean;
          readonly activePhase: string | null;
        }
    > => {
      let hasActiveWorkflow: boolean;
      let activePhase: string | null;
      try {
        const inspected = await this.schedulingTurnRouter!.inspectActiveWorkflow(command);
        hasActiveWorkflow = inspected.hasActiveWorkflow;
        activePhase = inspected.activePhase;
      } catch (inspectError: unknown) {
        const sanitized = AiFailureClassifier.sanitizeErrorMessage(
          inspectError instanceof Error ? inspectError.message : 'Workflow inspection failed',
        );
        this.logger.warn(
          `Scheduling workflow inspection failed for turn '${command.turnId}': ${sanitized}`,
        );
        return {
          earlyFailure: {
            outcome: 'FAILED' as const,
            content: '',
            isGrounded: false,
            sources: [],
            metadata: {
              model: 'langgraph-scheduling-router',
              retrievalCount: 0,
              latencyMs: Date.now() - routingStartedAt,
              finishReason: 'routing_inspection_failed',
            },
            errorCode: 'ROUTING_INSPECTION_FAILED',
            errorMessage: 'No se pudo verificar el estado de la conversación de agendamiento.',
          },
        };
      }

      const recentContext = command.canonicalHistory.slice(-4).map((m) => ({
        role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
        content: m.content,
      }));

      const classification = await this.schedulingRoutingClassifier!.classifyTurn({
        currentMessage: command.userPrompt,
        recentContext,
        hasActiveWorkflow,
        activePhase,
        correlationId: command.correlationId,
        executionId: command.turnId,
        signal: command.signal,
        turnBudget: budget,
      });

      return { classification, hasActiveWorkflow, activePhase };
    };

    if (!this.runTracer || !this.runTracer.isEnabled()) {
      const res = await executeRouting();
      return 'earlyFailure' in res
        ? { earlyFailure: res.earlyFailure }
        : { classification: res.classification, hasActiveWorkflow: res.hasActiveWorkflow };
    }

    return this.runTracer.runInSpan(
      {
        name: SCHEDULING_TRACE_OPERATIONS.ROUTE,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'scheduling',
          operation: SCHEDULING_TRACE_OPERATIONS.ROUTE,
          ...(command.correlationId ? { correlation_id: command.correlationId } : {}),
          ...(command.requestId ? { request_id: command.requestId } : {}),
          execution_id: command.turnId,
        },
        tags: ['subsystem:scheduling', `op:${SCHEDULING_TRACE_OPERATIONS.ROUTE}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const res = await executeRouting();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          if ('earlyFailure' in res) {
            run.setOutputs({
              operation: SCHEDULING_TRACE_OPERATIONS.ROUTE,
              status: 'FAILED',
              outcome: 'FAILED',
              error_code: res.earlyFailure.errorCode,
              duration_ms: durationMs,
            });
            return { earlyFailure: res.earlyFailure };
          }
          const c = res.classification;
          const status = c.errorCode ? 'FAILED' : 'SUCCESS';
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.ROUTE,
            status,
            outcome: status,
            has_active_workflow: res.hasActiveWorkflow,
            ...(res.activePhase ? { active_phase: res.activePhase } : {}),
            awaiting_confirmation: res.activePhase === 'AWAITING_CONFIRMATION',
            routing_category: c.category,
            intent: c.intent,
            routing_source: c.source,
            needs_clarification: c.needsClarification,
            ...(c.errorCode ? { error_code: c.errorCode } : {}),
            duration_ms: durationMs,
          });
          return {
            classification: c,
            hasActiveWorkflow: res.hasActiveWorkflow,
          };
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.ROUTE,
            status: 'FAILED',
            outcome: 'FAILED',
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }
}
