import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AiFailureClassifier,
  RAGTurnExecutionCommand,
  RAGTurnExecutionResult,
} from '@kinergy-platform/core';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import {
  SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
  schedulingTurnActionMetadataSchema,
  schedulingUiInteractionSchema,
  type SchedulingTurnActionMetadata,
  type SchedulingUiInteractionDto,
} from '../../conversation/contracts/scheduling-conversation-interaction.contract';
import {
  ForbiddenGraphAccessException,
  GraphThreadBusyException,
  InvalidGraphLifecycleTransitionException,
  LangGraphRuntimeException,
} from '../errors/langgraph-runtime.exceptions';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../graphs/scheduling-clarification.graph';
import type { SchedulingExtractionFailure } from '../contracts/scheduling-routing.contract';
import {
  getRemainingSchedulingBudgetMs,
  isSchedulingCallerCancelled,
  type SchedulingTurnBudget,
} from '../contracts/scheduling-turn-budget';
import type { SchedulingExtractionOutcome } from '../ports/scheduling-extraction.port';
import type { SchedulingAgentState } from '../state/scheduling-agent-state.types';
import {
  SchedulingConversationContinuityService,
  type SchedulingContinuityResult,
} from './scheduling-conversation-continuity.service';

const DEFAULT_FACILITY_TIMEZONE = 'America/La_Paz';

/**
 * Routes structured scheduling conversation turns through
 * `SchedulingConversationContinuityService` and maps the resulting
 * `SchedulingAgentState` into `RAGTurnExecutionResult.metadata.schedulingInteraction`.
 *
 * Guarantees:
 * - Never falls back to ordinary RAG when a scheduling action fails or is invalid.
 * - Derives trusted execution context exclusively from backend-verified command fields.
 * - Validates outbound `schedulingInteraction` against `schedulingUiInteractionSchema`.
 */
@Injectable()
export class SchedulingTurnRouterService {
  private readonly logger = new Logger(SchedulingTurnRouterService.name);

  constructor(
    private readonly continuityService: SchedulingConversationContinuityService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  public isSchedulingEnabled(): boolean {
    return this.continuityService.isWorkflowEnabled();
  }

  public isSchedulingEnabledForContext(context: {
    readonly tenantId?: string | null;
    readonly actorId?: string | null;
  }): boolean {
    if (typeof this.continuityService.isWorkflowEnabledForContext === 'function') {
      return this.continuityService.isWorkflowEnabledForContext(context);
    }
    if (typeof this.continuityService.isWorkflowEnabled === 'function') {
      return this.continuityService.isWorkflowEnabled();
    }
    // Fallback only for minimal unit-test stubs that omit enablement methods
    return true;
  }

  public async inspectActiveWorkflow(
    command: RAGTurnExecutionCommand,
  ): Promise<{ readonly hasActiveWorkflow: boolean; readonly activePhase: string | null }> {
    const trustedAuth: TrustedAiContext = {
      actorId: command.actorContext.userId,
      tenantId: command.tenantId,
      roles: [...command.actorContext.roles],
      permissions: [...command.actorContext.permissions],
      facilityId: null,
      authorizedFacilityIds: [],
    };
    return this.continuityService.inspectActiveWorkflow({
      trustedAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: command.conversationId,
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      correlationId: command.correlationId,
      requestId: command.requestId,
    });
  }

  public async executeSchedulingTurn(
    command: RAGTurnExecutionCommand,
    options?: {
      readonly preExtractedOutcome?: SchedulingExtractionOutcome;
      readonly preExtractedFailure?: SchedulingExtractionFailure;
      readonly turnBudget?: SchedulingTurnBudget;
    },
  ): Promise<RAGTurnExecutionResult> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.executeSchedulingTurnCore(command, options);
    }

    const executionId = `exec_${command.turnId}_${command.attemptNumber}`;
    const triggerCategory =
      command.userMessageMetadata?.['schedulingAction'] !== undefined
        ? 'STRUCTURED_ACTION'
        : 'NATURAL_LANGUAGE';
    return this.runTracer.runInSpan(
      {
        name: SCHEDULING_TRACE_OPERATIONS.ROOT,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'scheduling',
          operation: SCHEDULING_TRACE_OPERATIONS.ROOT,
          graph_id: SCHEDULING_CLARIFICATION_GRAPH_ID,
          trigger_category: triggerCategory,
          ...(command.correlationId ? { correlation_id: command.correlationId } : {}),
          ...(command.requestId ? { request_id: command.requestId } : {}),
          execution_id: executionId,
        },
        tags: ['subsystem:scheduling', `op:${SCHEDULING_TRACE_OPERATIONS.ROOT}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const result = await this.executeSchedulingTurnCore(command, options);
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.ROOT,
            status: result.outcome,
            outcome: result.outcome,
            graph_id: SCHEDULING_CLARIFICATION_GRAPH_ID,
            trigger_category: triggerCategory,
            ...(result.errorCode ? { error_code: result.errorCode } : {}),
            duration_ms: durationMs,
          });
          return result;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.ROOT,
            status: 'FAILED',
            outcome: 'FAILED',
            graph_id: SCHEDULING_CLARIFICATION_GRAPH_ID,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private async executeSchedulingTurnCore(
    command: RAGTurnExecutionCommand,
    options?: {
      readonly preExtractedOutcome?: SchedulingExtractionOutcome;
      readonly preExtractedFailure?: SchedulingExtractionFailure;
      readonly turnBudget?: SchedulingTurnBudget;
    },
  ): Promise<RAGTurnExecutionResult> {
    const startedAt = Date.now();
    const rawAction = command.userMessageMetadata?.['schedulingAction'];
    let action: SchedulingTurnActionMetadata | undefined;

    if (rawAction !== undefined) {
      const parsedAction = schedulingTurnActionMetadataSchema.safeParse(rawAction);
      if (!parsedAction.success) {
        return {
          outcome: 'FAILED',
          content: '',
          isGrounded: false,
          sources: [],
          metadata: {
            model: 'langgraph-scheduling',
            retrievalCount: 0,
            latencyMs: Date.now() - startedAt,
            finishReason: 'invalid_scheduling_action',
          },
          errorCode: 'INVALID_SCHEDULING_ACTION',
          errorMessage: 'La acción de agendamiento enviada no es válida.',
        };
      }
      action = parsedAction.data;
    }

    const trustedAuth: TrustedAiContext = {
      actorId: command.actorContext.userId,
      tenantId: command.tenantId,
      roles: [...command.actorContext.roles],
      permissions: [...command.actorContext.permissions],
      facilityId: null,
      authorizedFacilityIds: [],
    };

    try {
      const budget = options?.turnBudget;
      const callerCancelled = budget
        ? isSchedulingCallerCancelled(budget)
        : Boolean(command.signal?.aborted);
      if (callerCancelled) {
        return {
          outcome: 'CANCELLED',
          content: '',
          isGrounded: false,
          sources: [],
          metadata: {
            model: 'langgraph-scheduling',
            retrievalCount: 0,
            latencyMs: Date.now() - startedAt,
            finishReason: 'cancelled',
          },
          errorMessage: 'Operación de agendamiento cancelada.',
        };
      }

      const remainingBudgetMs = budget ? getRemainingSchedulingBudgetMs(budget) : undefined;
      const isTransientExtractionFailure = Boolean(
        options?.preExtractedFailure &&
        (options.preExtractedFailure.code === 'EXTRACTION_TIMEOUT' ||
          options.preExtractedFailure.code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED' ||
          options.preExtractedFailure.code === 'EXTRACTION_MALFORMED_OUTPUT'),
      );
      const isEligibleClarificationRecovery = Boolean(
        isTransientExtractionFailure && !action && !options?.preExtractedOutcome,
      );

      if (
        remainingBudgetMs !== undefined &&
        remainingBudgetMs <= 0 &&
        !isEligibleClarificationRecovery
      ) {
        return this.buildSchedulingErrorResult(
          'SCHEDULING_TIMEOUT',
          'No se pudo completar la solicitud de agendamiento dentro del tiempo límite.',
          Date.now() - startedAt,
        );
      }

      const effectiveTimeoutMs =
        remainingBudgetMs !== undefined
          ? remainingBudgetMs > 0
            ? remainingBudgetMs
            : 2_000
          : undefined;
      const effectiveSignal =
        budget &&
        remainingBudgetMs !== undefined &&
        remainingBudgetMs <= 0 &&
        isEligibleClarificationRecovery
          ? budget.callerSignal
          : (budget?.deadlineSignal ?? command.signal);

      const continuityResult =
        await this.continuityService.continueOrStartWorkflow<SchedulingAgentState>({
          trustedAuth,
          graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
          conversationId: command.conversationId,
          turnId: command.turnId,
          userMessageId: command.userMessageId,
          executionId: `exec_${command.turnId}_${command.attemptNumber}`,
          requiredPermissions: action
            ? [...command.actorContext.permissions]
            : [PERMISSIONS.APPOINTMENTS.READ],
          correlationId: command.correlationId,
          requestId: command.requestId,
          timeoutMs: effectiveTimeoutMs,
          signal: effectiveSignal,
          turnInput: {
            currentMessage: command.userPrompt,
            facilityTimeZone: DEFAULT_FACILITY_TIMEZONE,
            ...(action ? { schedulingAction: action } : {}),
            ...(options?.preExtractedOutcome
              ? { preExtractedOutcome: options.preExtractedOutcome }
              : {}),
            ...(options?.preExtractedFailure
              ? { preExtractedFailure: options.preExtractedFailure }
              : {}),
            ...(budget
              ? {
                  deadlineMonotonicMs: budget.deadlineMonotonicMs,
                  executionSignal: effectiveSignal,
                }
              : {}),
          },
        });

      return this.mapContinuityResult(continuityResult, action, Date.now() - startedAt);
    } catch (error: unknown) {
      const latencyMs = Date.now() - startedAt;

      if (error instanceof ForbiddenGraphAccessException) {
        return this.buildSchedulingErrorResult(
          'UNAUTHORIZED',
          'No cuentas con autorización para continuar esta operación de agendamiento.',
          latencyMs,
        );
      }

      if (error instanceof GraphThreadBusyException) {
        return this.buildSchedulingErrorResult(
          'GRAPH_THREAD_BUSY',
          'Ya existe una operación de agendamiento en curso para esta conversación.',
          latencyMs,
        );
      }

      if (
        error instanceof InvalidGraphLifecycleTransitionException ||
        error instanceof LangGraphRuntimeException
      ) {
        return this.buildSchedulingErrorResult(
          'SCHEDULING_WORKFLOW_ERROR',
          AiFailureClassifier.sanitizeErrorMessage(error.message),
          latencyMs,
        );
      }

      const sanitized = AiFailureClassifier.sanitizeErrorMessage(
        error instanceof Error ? error.message : 'Unknown scheduling workflow error',
      );
      this.logger.warn(`Scheduling turn '${command.turnId}' failed unexpectedly: ${sanitized}`);

      return this.buildSchedulingErrorResult('SCHEDULING_WORKFLOW_ERROR', sanitized, latencyMs);
    }
  }

  private mapContinuityResult(
    continuityResult: SchedulingContinuityResult<SchedulingAgentState>,
    action: SchedulingTurnActionMetadata | undefined,
    latencyMs: number,
  ): RAGTurnExecutionResult {
    const { executionResult } = continuityResult;

    if (executionResult.lifecycleStatus === 'CANCELLED') {
      return {
        outcome: 'CANCELLED',
        content: '',
        isGrounded: false,
        sources: [],
        metadata: {
          model: 'langgraph-scheduling',
          retrievalCount: 0,
          latencyMs,
          finishReason: 'cancelled',
        },
        errorMessage: 'Operación de agendamiento cancelada.',
      };
    }

    if (executionResult.lifecycleStatus === 'FAILED' || !executionResult.output) {
      return this.buildSchedulingErrorResult(
        'SCHEDULING_WORKFLOW_ERROR',
        'No se pudo completar el flujo de agendamiento.',
        latencyMs,
      );
    }

    const state = executionResult.output;
    const interaction = this.mapStateToUiInteraction(state, action);
    const validatedInteraction = interaction
      ? schedulingUiInteractionSchema.safeParse(interaction)
      : null;

    if (interaction && validatedInteraction && !validatedInteraction.success) {
      this.logger.warn(
        `Outbound scheduling interaction failed schema validation: ${validatedInteraction.error.message}`,
      );
      return this.buildSchedulingErrorResult(
        'INVALID_WORKFLOW_OUTPUT',
        'El flujo de agendamiento produjo una respuesta estructurada inválida.',
        latencyMs,
      );
    }

    const content =
      state.validatedState.responseMessage?.trim() ||
      this.deriveFallbackSummary(validatedInteraction?.data);

    return {
      outcome: 'SUCCESS',
      content,
      isGrounded: false,
      sources: [],
      metadata: {
        model: 'langgraph-scheduling',
        retrievalCount: 0,
        latencyMs,
        finishReason: 'scheduling_turn',
        ...(validatedInteraction?.success
          ? { schedulingInteraction: validatedInteraction.data }
          : {}),
      },
    };
  }

  private mapStateToUiInteraction(
    state: SchedulingAgentState,
    action?: SchedulingTurnActionMetadata,
  ): SchedulingUiInteractionDto | undefined {
    const validated = state.validatedState;

    if (state.error) {
      return {
        kind: 'OPERATION_ERROR',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: this.resolveOperationType(state, action),
        errorCode: this.mapErrorCode(state.error.code),
        message: state.error.message,
        retryable: state.error.recoverable,
        reconcilable: state.error.code === 'OUTCOME_UNKNOWN',
      };
    }

    // 1. Booking operation lifecycle
    if (validated.bookingOperation) {
      const op = validated.bookingOperation;
      if (op.status === 'SUCCEEDED' && op.executionResult?.appointmentId) {
        return {
          kind: 'OPERATION_RESULT',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'BOOK',
          operationId: op.operationId,
          outcome: 'CREATED',
          appointmentId: op.executionResult.appointmentId,
          summary:
            validated.responseMessage?.trim() ||
            `Cita creada para ${op.snapshot.clientDisplayLabel} con ${op.snapshot.therapistDisplayLabel}.`,
        };
      }
      if (op.status === 'OUTCOME_UNKNOWN') {
        return {
          kind: 'OPERATION_ERROR',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'BOOK',
          operationId: op.operationId,
          errorCode: 'OUTCOME_UNKNOWN',
          message: 'El resultado de la reserva está pendiente de verificación.',
          retryable: false,
          reconcilable: true,
        };
      }
      return {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expiresAtIso: op.expiresAtIso,
        summary:
          validated.responseMessage?.trim() ||
          `Cita para ${op.snapshot.clientDisplayLabel} con ${op.snapshot.therapistDisplayLabel}.`,
        status: this.mapOperationStatus(op.status),
        details: {
          beneficiaryLabel: op.snapshot.clientDisplayLabel,
          professionalLabel: op.snapshot.therapistDisplayLabel,
          serviceLabel: String(op.snapshot.serviceType),
          ...(op.snapshot.facilityId ? { facilityLabel: op.snapshot.facilityId } : {}),
          slotLabel: `${op.snapshot.startTimeIso} - ${op.snapshot.endTimeIso}`,
        },
      };
    }

    // 2. Reschedule operation lifecycle
    if (validated.rescheduleOperation) {
      const op = validated.rescheduleOperation;
      if (op.status === 'SUCCEEDED' && op.executionResult?.appointmentId) {
        return {
          kind: 'OPERATION_RESULT',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'RESCHEDULE',
          operationId: op.operationId,
          outcome: 'RESCHEDULED',
          appointmentId: op.executionResult.appointmentId,
          summary:
            validated.responseMessage?.trim() ||
            `Cita reprogramada para ${op.originalAppointment.clientDisplayLabel}.`,
        };
      }
      if (op.status === 'OUTCOME_UNKNOWN') {
        return {
          kind: 'OPERATION_ERROR',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'RESCHEDULE',
          operationId: op.operationId,
          errorCode: 'OUTCOME_UNKNOWN',
          message: 'El resultado de la reprogramación está pendiente de verificación.',
          retryable: false,
          reconcilable: true,
        };
      }
      return {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'RESCHEDULE',
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expiresAtIso: op.expiresAtIso,
        summary:
          validated.responseMessage?.trim() ||
          `Reprogramación de cita para ${op.originalAppointment.clientDisplayLabel}.`,
        status: this.mapOperationStatus(op.status),
        details: {
          existingAppointmentLabel: `${op.originalAppointment.startTimeIso} - ${op.originalAppointment.endTimeIso}`,
          proposedSlotLabel: `${op.proposedChanges.newStartTimeIso} - ${op.proposedChanges.newEndTimeIso}`,
        },
      };
    }

    // 3. Cancel operation lifecycle
    if (validated.cancelOperation) {
      const op = validated.cancelOperation;
      if (op.status === 'SUCCEEDED' && op.executionResult?.appointmentId) {
        return {
          kind: 'OPERATION_RESULT',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'CANCEL',
          operationId: op.operationId,
          outcome: 'CANCELLED',
          appointmentId: op.executionResult.appointmentId,
          summary:
            validated.responseMessage?.trim() ||
            `Cita cancelada para ${op.originalAppointment.clientDisplayLabel}.`,
        };
      }
      if (op.status === 'OUTCOME_UNKNOWN') {
        return {
          kind: 'OPERATION_ERROR',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'CANCEL',
          operationId: op.operationId,
          errorCode: 'OUTCOME_UNKNOWN',
          message: 'El resultado de la cancelación está pendiente de verificación.',
          retryable: false,
          reconcilable: true,
        };
      }
      return {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'CANCEL',
        operationId: op.operationId,
        proposalHash: op.proposalHash,
        expiresAtIso: op.expiresAtIso,
        summary:
          validated.responseMessage?.trim() ||
          `Cancelación de cita para ${op.originalAppointment.clientDisplayLabel}.`,
        status: this.mapOperationStatus(op.status),
        details: {
          existingAppointmentLabel: `${op.originalAppointment.startTimeIso} - ${op.originalAppointment.endTimeIso}`,
        },
      };
    }

    // 4. Availability slots
    if (validated.availabilityResult) {
      const avail = validated.availabilityResult;
      const firstSlot = avail.slots[0];
      return {
        kind: 'AVAILABILITY_SLOTS',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        therapistLabel: validated.professionalRef?.displayLabel ?? 'Profesional asignado',
        dateIso: firstSlot
          ? firstSlot.startTimeIso.slice(0, 10)
          : new Date().toISOString().slice(0, 10),
        facilityTimeZone: firstSlot?.timeZone ?? DEFAULT_FACILITY_TIMEZONE,
        slots: avail.slots.map((slot) => ({
          slotId: `${slot.roomId}::${slot.startTimeIso}`,
          startTimeIso: slot.startTimeIso,
          endTimeIso: slot.endTimeIso,
          roomId: slot.roomId,
          label: `${slot.localStartTime} (${slot.startTimeIso.slice(11, 16)} - ${slot.endTimeIso.slice(11, 16)})`,
        })),
        notice: avail.staleNotice,
      };
    }

    // 5. Clarification or identity disambiguation
    if (validated.clarification) {
      const clar = validated.clarification;
      const isClientDisambig = clar.field === 'client' || clar.field === 'beneficiary';
      const isProfDisambig = clar.field === 'professional' || clar.field === 'assignedProfessional';
      if ((isClientDisambig || isProfDisambig) && clar.candidateOptions.length > 0) {
        return {
          kind: 'IDENTITY_DISAMBIGUATION',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          entityRole: isClientDisambig ? 'CLIENT' : 'PROFESSIONAL',
          candidates: clar.candidateOptions,
        };
      }
      return {
        kind: 'SCHEDULING_CLARIFICATION',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        field: clar.field,
        prompt: clar.prompt,
        candidateOptions: clar.candidateOptions,
      };
    }

    return undefined;
  }

  private mapOperationStatus(
    status: string,
  ):
    | 'AWAITING_CONFIRMATION'
    | 'EXECUTING'
    | 'CONFIRMED'
    | 'SUCCEEDED'
    | 'REJECTED'
    | 'EXPIRED'
    | 'FAILED'
    | 'OUTCOME_UNKNOWN' {
    switch (status) {
      case 'READY_FOR_CONFIRMATION':
      case 'DRAFT':
      case 'VALIDATING':
        return 'AWAITING_CONFIRMATION';
      case 'EXECUTING':
      case 'CONFIRMED':
      case 'SUCCEEDED':
      case 'REJECTED':
      case 'EXPIRED':
      case 'FAILED':
      case 'OUTCOME_UNKNOWN':
        return status;
      default:
        return 'AWAITING_CONFIRMATION';
    }
  }

  private mapErrorCode(
    code: string,
  ):
    | 'UNAUTHORIZED'
    | 'SLOT_CONFLICT'
    | 'STALE_APPOINTMENT_STATE'
    | 'EXPIRED'
    | 'OUTCOME_UNKNOWN'
    | 'VALIDATION_FAILED' {
    switch (code) {
      case 'UNAUTHORIZED':
      case 'TOOL_UNAUTHORIZED':
      case 'FORBIDDEN':
        return 'UNAUTHORIZED';
      case 'SLOT_CONFLICT':
        return 'SLOT_CONFLICT';
      case 'STALE_APPOINTMENT_STATE':
        return 'STALE_APPOINTMENT_STATE';
      case 'EXPIRED':
        return 'EXPIRED';
      case 'OUTCOME_UNKNOWN':
        return 'OUTCOME_UNKNOWN';
      default:
        return 'VALIDATION_FAILED';
    }
  }

  private resolveOperationType(
    state: SchedulingAgentState,
    action?: SchedulingTurnActionMetadata,
  ): 'BOOK' | 'RESCHEDULE' | 'CANCEL' {
    if (state.intent === 'RESCHEDULE_APPOINTMENT') return 'RESCHEDULE';
    if (state.intent === 'CANCEL_APPOINTMENT') return 'CANCEL';
    if (
      action &&
      (action.actionType === 'CONFIRM_OPERATION' || action.actionType === 'REJECT_OPERATION')
    ) {
      if (state.validatedState.rescheduleOperation?.operationId === action.operationId) {
        return 'RESCHEDULE';
      }
      if (state.validatedState.cancelOperation?.operationId === action.operationId) {
        return 'CANCEL';
      }
    }
    return 'BOOK';
  }

  private deriveFallbackSummary(interaction?: SchedulingUiInteractionDto): string {
    if (!interaction) {
      return 'Turno de agendamiento procesado.';
    }
    switch (interaction.kind) {
      case 'PROPOSAL_CONFIRMATION':
      case 'OPERATION_RESULT':
        return interaction.summary;
      case 'OPERATION_ERROR':
        return interaction.message;
      case 'SCHEDULING_CLARIFICATION':
        return interaction.prompt;
      case 'IDENTITY_DISAMBIGUATION':
        return 'Selecciona una opción para continuar.';
      case 'AVAILABILITY_SLOTS':
        return `Horarios disponibles para ${interaction.therapistLabel}.`;
    }
  }

  private buildSchedulingErrorResult(
    errorCode: string,
    errorMessage: string,
    latencyMs: number,
  ): RAGTurnExecutionResult {
    return {
      outcome: 'FAILED',
      content: '',
      isGrounded: false,
      sources: [],
      metadata: {
        model: 'langgraph-scheduling',
        retrievalCount: 0,
        latencyMs,
        finishReason: 'scheduling_error',
      },
      errorCode,
      errorMessage,
    };
  }
}
