import { AppointmentTypeEnum, ReschedulePolicy } from '@kinergy-platform/core';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import {
  ALL_APPOINTMENT_STATUSES,
  type AppointmentDiscoveryResult,
  type DiscoveredAppointmentSummary,
} from '../contracts/scheduling-appointment-discovery.contract';
import type { AvailabilityCheckResult } from '../contracts/scheduling-availability.contract';
import type { BookingExecutionResult } from '../contracts/scheduling-booking.contract';
import type {
  CancelExecutionResult,
  RescheduleExecutionResult,
} from '../contracts/scheduling-modification-execution.contract';
import type { SchedulingExtractionFailure } from '../contracts/scheduling-routing.contract';
import type { SchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import type { SchedulingIntent } from '../contracts/scheduling-intent.taxonomy';
import type {
  NormalizationOverallStatus,
  SchedulingNormalizationResult,
} from '../contracts/scheduling-normalization.contract';
import type { EntityResolutionOutcome } from '../contracts/scheduling-resolution.contract';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import type { CompiledGraphHandle, ILangGraphDefinition } from '../ports/langgraph-definition.port';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  type ConversationContextTurn,
  type ISchedulingIntentExtractorPort,
  SCHEDULING_EXTRACTION_PORT,
  type SchedulingExtractionOutcome,
} from '../ports/scheduling-extraction.port';
import {
  type ParsedAvailabilityTimePreference,
  SchedulingAvailabilityPreferenceParser,
} from '../services/scheduling-availability-preference.parser';
import { SchedulingAvailabilityPresenter } from '../services/scheduling-availability-presenter';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import {
  type ConfirmationOperationType,
  type OperationConfirmationInterpretation,
  SchedulingConfirmationRecognizer,
} from '../services/scheduling-confirmation.recognizer';
import { SchedulingBookingPresenter } from '../services/scheduling-booking-presenter';
import { SchedulingClarificationBuilder } from '../services/scheduling-clarification-builder';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingIdentityResolverService } from '../services/scheduling-identity-resolver.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import { SchedulingModificationPresenter } from '../services/scheduling-modification-presenter';
import { SchedulingSlotSelectionResolver } from '../services/scheduling-slot-selection.resolver';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import {
  schedulingTurnActionMetadataSchema,
  type SchedulingTurnActionMetadata,
} from '../../conversation/contracts/scheduling-conversation-interaction.contract';
import { SchedulingAgentAnnotation } from '../state/scheduling-agent.state';
import {
  type SchedulingAgentState,
  type SchedulingClarificationPrompt,
  type UntrustedSchedulingExtraction,
  type ValidatedAppointmentReference,
  type ValidatedEntityReference,
  type ValidatedProfessionalPreference,
  createEmptyValidatedWorkingState,
  resolveEffectiveProfessionalPreference,
  toUntrustedSchedulingExtraction,
} from '../state/scheduling-agent-state.types';

export const SCHEDULING_CLARIFICATION_GRAPH_ID = 'scheduling.clarification' as const;

export interface SchedulingClarificationTurnInput {
  readonly currentMessage: string;
  readonly recentContext?: readonly ConversationContextTurn[];
  readonly facilityTimeZone: string;
  readonly referenceInstantIso?: string;
  readonly schedulingAction?: unknown;
  readonly preExtractedOutcome?: SchedulingExtractionOutcome;
  readonly preExtractedFailure?: SchedulingExtractionFailure;
  readonly deadlineMonotonicMs?: number;
  readonly executionSignal?: AbortSignal;
}

interface TransientTurnArtifacts {
  extraction?: SchedulingExtractionResult;
  normalization?: SchedulingNormalizationResult;
  availabilityTimePref?: ParsedAvailabilityTimePreference;
  confirmationAttempt?: 'CONFIRM' | 'REJECT' | 'AMBIGUOUS';
  mismatchedConfirmation?: {
    expectedOperationType: ConfirmationOperationType;
    recognizedOperationType: ConfirmationOperationType;
  };
  structuredAction?: SchedulingTurnActionMetadata;
  resolutionClarification?: SchedulingClarificationPrompt;
  resolvedClientRef?: ValidatedEntityReference | null;
  resolvedProfessionalRef?: ValidatedEntityReference | null;
}

/**
 * LangGraph workflow for conversational intent extraction, deterministic normalization,
 * read-only identity resolution (when configured), and clarification routing (AI-13.3.4 + AI-13.4.3).
 *
 * Does NOT execute availability checks or appointment mutations.
 */
@Injectable()
export class SchedulingClarificationGraph implements ILangGraphDefinition<
  Partial<SchedulingAgentState>,
  SchedulingAgentState
> {
  public readonly graphId = SCHEDULING_CLARIFICATION_GRAPH_ID;
  public readonly description =
    'Kinesiology scheduling intent extraction, normalization, read-only resolution, and clarification graph.';
  public readonly requiresCheckpointer = true;

  private readonly clarificationBuilder = new SchedulingClarificationBuilder();
  private readonly preferenceParser = new SchedulingAvailabilityPreferenceParser();
  private readonly availabilityPresenter = new SchedulingAvailabilityPresenter();
  private readonly bookingLifecycle = new SchedulingBookingOperationLifecycle();
  private readonly bookingPresenter = new SchedulingBookingPresenter();
  private readonly modificationLifecycle = new SchedulingModificationOperationLifecycle();
  private readonly modificationPresenter = new SchedulingModificationPresenter();
  private readonly confirmationRecognizer = new SchedulingConfirmationRecognizer();
  private readonly slotSelectionResolver = new SchedulingSlotSelectionResolver();
  private readonly reschedulePolicy = new ReschedulePolicy();
  private readonly transientByExecution = new Map<string, TransientTurnArtifacts>();

  constructor(
    @Optional()
    @Inject(SCHEDULING_EXTRACTION_PORT)
    private readonly extractor?: ISchedulingIntentExtractorPort,
    @Optional()
    private readonly normalizer: SchedulingEntityNormalizerService = new SchedulingEntityNormalizerService(),
    @Optional()
    private readonly identityResolver?: SchedulingIdentityResolverService,
    @Optional()
    private readonly toolBoundary?: SchedulingToolBoundaryService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  public buildAndCompile(
    checkpointer?: BaseCheckpointSaver,
  ): CompiledGraphHandle<Partial<SchedulingAgentState>, SchedulingAgentState> {
    const workflow = new StateGraph(SchedulingAgentAnnotation)
      .addNode('extract', (state, config) =>
        this.runNodeSpan('extract', state, config, () => this.extractNode(state, config)),
      )
      .addNode('normalize', (state, config) =>
        this.runNodeSpan('normalize', state, config, () => this.normalizeNode(state, config)),
      )
      .addNode('resolve_entities', (state, config) =>
        this.runNodeSpan('resolve_entities', state, config, () =>
          this.resolveEntitiesNode(state, config),
        ),
      )
      .addNode('check_availability', (state, config) =>
        this.runNodeSpan('check_availability', state, config, () =>
          this.checkAvailabilityNode(state, config),
        ),
      )
      .addNode('prepare_booking', (state, config) =>
        this.runNodeSpan('prepare_booking', state, config, () =>
          this.prepareBookingNode(state, config),
        ),
      )
      .addNode('prepare_reschedule', (state, config) =>
        this.runNodeSpan('prepare_reschedule', state, config, () =>
          this.prepareRescheduleNode(state, config),
        ),
      )
      .addNode('prepare_cancel', (state, config) =>
        this.runNodeSpan('prepare_cancel', state, config, () =>
          this.prepareCancelNode(state, config),
        ),
      )
      .addNode('handle_confirmation', (state, config) =>
        this.runNodeSpan('handle_confirmation', state, config, () =>
          this.handleConfirmationNode(state, config),
        ),
      )
      .addNode('execute_booking', (state, config) =>
        this.runNodeSpan('execute_booking', state, config, () =>
          this.executeBookingNode(state, config),
        ),
      )
      .addNode('execute_reschedule', (state, config) =>
        this.runNodeSpan('execute_reschedule', state, config, () =>
          this.executeRescheduleNode(state, config),
        ),
      )
      .addNode('execute_cancel', (state, config) =>
        this.runNodeSpan('execute_cancel', state, config, () =>
          this.executeCancelNode(state, config),
        ),
      )
      .addNode('request_clarification', (state, config) =>
        this.runNodeSpan('request_clarification', state, config, () =>
          this.requestClarificationNode(state, config),
        ),
      )
      .addNode('mark_ready', (state, config) =>
        this.runNodeSpan('mark_ready', state, config, () => this.markReadyNode(state, config)),
      )
      .addNode('handle_failure', (state, config) =>
        this.runNodeSpan('handle_failure', state, config, () => this.handleFailureNode(config)),
      )
      .addEdge(START, 'extract')
      .addConditionalEdges('extract', (state, config) => this.routeAfterExtract(state, config), {
        fail: 'handle_failure',
        clarify: 'request_clarification',
        confirm: 'handle_confirmation',
        normalize: 'normalize',
      })
      .addConditionalEdges(
        'normalize',
        (state, config) => this.routeAfterNormalize(state, config),
        {
          fail: 'handle_failure',
          clarify: 'request_clarification',
          resolve: 'resolve_entities',
          check_availability: 'check_availability',
          prepare_booking: 'prepare_booking',
          prepare_reschedule: 'prepare_reschedule',
          prepare_cancel: 'prepare_cancel',
          ready: 'mark_ready',
        },
      )
      .addConditionalEdges(
        'resolve_entities',
        (state, config) => this.routeAfterResolve(state, config),
        {
          fail: 'handle_failure',
          clarify: 'request_clarification',
          check_availability: 'check_availability',
          prepare_booking: 'prepare_booking',
          prepare_reschedule: 'prepare_reschedule',
          prepare_cancel: 'prepare_cancel',
          ready: 'mark_ready',
        },
      )
      .addEdge('check_availability', END)
      .addEdge('prepare_booking', END)
      .addEdge('prepare_reschedule', END)
      .addEdge('prepare_cancel', END)
      .addConditionalEdges('handle_confirmation', (state) => this.routeAfterConfirmation(state), {
        execute: 'execute_booking',
        execute_reschedule: 'execute_reschedule',
        execute_cancel: 'execute_cancel',
        end: END,
      })
      .addEdge('execute_booking', END)
      .addEdge('execute_reschedule', END)
      .addEdge('execute_cancel', END)
      .addEdge('request_clarification', END)
      .addEdge('mark_ready', END)
      .addEdge('handle_failure', END);

    return workflow.compile({ checkpointer }) as unknown as CompiledGraphHandle<
      Partial<SchedulingAgentState>,
      SchedulingAgentState
    >;
  }

  private async runNodeSpan(
    nodeName: string,
    state: SchedulingAgentState,
    config: unknown,
    fn: () => Partial<SchedulingAgentState> | Promise<Partial<SchedulingAgentState>>,
  ): Promise<Partial<SchedulingAgentState>> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return fn();
    }

    const opName = SCHEDULING_TRACE_OPERATIONS.node(nodeName);
    const trusted = this.getTrustedContext(config);
    const previousPhase = state.phase;

    return this.runTracer.runInSpan(
      {
        name: opName,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'scheduling',
          operation: opName,
          graph_id: this.graphId,
          graph_node: nodeName,
          ...(trusted?.executionId ? { execution_id: trusted.executionId } : {}),
          ...(trusted?.correlationId ? { correlation_id: trusted.correlationId } : {}),
          ...(trusted?.requestId ? { request_id: trusted.requestId } : {}),
        },
        tags: ['subsystem:scheduling', `op:${opName}`, `node:${nodeName}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const update = await fn();
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const nextPhase = update.phase ?? previousPhase;
          const transitionCategory =
            nextPhase !== previousPhase ? 'PHASE_CHANGED' : 'PHASE_UNCHANGED';
          const intent = update.intent ?? state.intent ?? 'UNKNOWN';
          const status =
            nextPhase === 'INTERRUPTED'
              ? 'INTERRUPTED'
              : nextPhase === 'FAILED'
                ? 'FAILED'
                : 'SUCCESS';

          const opStatus =
            update.validatedState?.bookingOperation?.status ??
            update.validatedState?.rescheduleOperation?.status ??
            update.validatedState?.cancelOperation?.status;
          const confirmationOutcome =
            nodeName === 'handle_confirmation'
              ? opStatus === 'CONFIRMED'
                ? 'CONFIRMED'
                : opStatus === 'REJECTED'
                  ? 'REJECTED'
                  : nextPhase === 'AWAITING_CONFIRMATION'
                    ? 'AMBIGUOUS'
                    : nextPhase === 'NEEDS_CLARIFICATION'
                      ? 'CLARIFICATION_REQUIRED'
                      : undefined
              : undefined;
          const operationCategory =
            nodeName === 'execute_booking'
              ? 'CREATE'
              : nodeName === 'execute_reschedule'
                ? 'RESCHEDULE'
                : nodeName === 'execute_cancel'
                  ? 'CANCEL'
                  : nodeName === 'check_availability'
                    ? 'CHECK_AVAILABILITY'
                    : undefined;

          run.setOutputs({
            operation: opName,
            status,
            outcome: status,
            graph_id: this.graphId,
            graph_node: nodeName,
            previous_phase: previousPhase,
            next_phase: nextPhase,
            transition_category: transitionCategory,
            intent,
            duration_ms: durationMs,
            ...(confirmationOutcome ? { confirmation_outcome: confirmationOutcome } : {}),
            ...(operationCategory ? { operation_category: operationCategory } : {}),
          });
          return update;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: opName,
            status: 'FAILED',
            outcome: 'FAILED',
            graph_id: this.graphId,
            graph_node: nodeName,
            previous_phase: previousPhase,
            error_category: classified.errorCategory,
            error_code: classified.errorCode,
            duration_ms: durationMs,
          });
          throw err;
        }
      },
    );
  }

  private getExecutionKey(config: unknown): string {
    const configurable = (config as { configurable?: Record<string, unknown> } | undefined)
      ?.configurable;
    const trusted = configurable?.['trustedContext'] as TrustedGraphExecutionContext | undefined;
    if (trusted?.executionId) {
      return `${trusted.tenantId}::${trusted.executionId}`;
    }
    const threadId =
      typeof configurable?.['thread_id'] === 'string' ? configurable['thread_id'] : '';
    return `default::${threadId}`;
  }

  private getTrustedContext(config: unknown): TrustedGraphExecutionContext | undefined {
    return (
      config as { configurable?: { trustedContext?: TrustedGraphExecutionContext } } | undefined
    )?.configurable?.trustedContext;
  }

  private getTurnInput(config: unknown): SchedulingClarificationTurnInput {
    const configurable = (config as { configurable?: Record<string, unknown> } | undefined)
      ?.configurable;
    const turnInput = configurable?.['turnInput'] as SchedulingClarificationTurnInput | undefined;
    return {
      currentMessage: turnInput?.currentMessage ?? '',
      recentContext: turnInput?.recentContext,
      facilityTimeZone: turnInput?.facilityTimeZone ?? '',
      referenceInstantIso: turnInput?.referenceInstantIso,
      schedulingAction: turnInput?.schedulingAction,
      preExtractedOutcome: turnInput?.preExtractedOutcome,
      preExtractedFailure: turnInput?.preExtractedFailure,
      deadlineMonotonicMs: turnInput?.deadlineMonotonicMs,
      executionSignal: turnInput?.executionSignal,
    };
  }

  private handleStructuredActionExtract(
    state: SchedulingAgentState,
    execKey: string,
    turnInput: SchedulingClarificationTurnInput,
  ): Partial<SchedulingAgentState> {
    const parsed = schedulingTurnActionMetadataSchema.safeParse(turnInput.schedulingAction);
    if (!parsed.success) {
      this.transientByExecution.delete(execKey);
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_SCHEDULING_ACTION',
          message: 'La acción estructurada de agendamiento no es válida.',
          recoverable: false,
        },
      };
    }

    const action = parsed.data;
    const nowIso = (
      turnInput.referenceInstantIso ? new Date(turnInput.referenceInstantIso) : new Date()
    ).toISOString();

    if (action.actionType === 'CONFIRM_OPERATION' || action.actionType === 'REJECT_OPERATION') {
      const textRecognition = this.confirmationRecognizer.recognize(turnInput.currentMessage);
      const targetType: ConfirmationOperationType | null =
        state.validatedState.bookingOperation?.operationId === action.operationId
          ? 'BOOK'
          : state.validatedState.rescheduleOperation?.operationId === action.operationId
            ? 'RESCHEDULE'
            : state.validatedState.cancelOperation?.operationId === action.operationId
              ? 'CANCEL'
              : null;

      const isConflictingConfirm =
        action.actionType === 'CONFIRM_OPERATION' &&
        (textRecognition.kind === 'REJECT' ||
          textRecognition.kind === 'AMBIGUOUS_OR_CONDITIONAL' ||
          (targetType !== null &&
            textRecognition.targetOperationType !== null &&
            textRecognition.targetOperationType !== targetType));

      const isConflictingReject =
        action.actionType === 'REJECT_OPERATION' &&
        (textRecognition.kind === 'CONFIRM_BOOKING' ||
          textRecognition.kind === 'CONFIRM_RESCHEDULE' ||
          textRecognition.kind === 'CONFIRM_CANCEL' ||
          textRecognition.kind === 'CONFIRM_GENERIC');

      if (isConflictingConfirm || isConflictingReject) {
        this.transientByExecution.delete(execKey);
        return {
          phase: 'AWAITING_CONFIRMATION',
          error: {
            code: 'CONFLICTING_CONFIRMATION_INPUT',
            message:
              'La acción estructurada y el texto del mensaje se contradicen. Por favor confirma o rechaza de forma inequívoca.',
            recoverable: true,
          },
        };
      }

      this.transientByExecution.set(execKey, {
        confirmationAttempt: action.actionType === 'CONFIRM_OPERATION' ? 'CONFIRM' : 'REJECT',
        structuredAction: action,
      });
      return { error: null };
    }

    if (action.actionType === 'SELECT_CANDIDATE') {
      const clar = state.validatedState.clarification;
      const expectedRole =
        clar?.field === 'beneficiary' || clar?.field === 'client'
          ? 'CLIENT'
          : clar?.field === 'assignedProfessional' || clar?.field === 'professional'
            ? 'PROFESSIONAL'
            : null;
      const matched = clar?.candidateOptions.find((opt) => opt.id === action.candidateId);

      if (!clar || !expectedRole || expectedRole !== action.entityRole || !matched) {
        this.transientByExecution.delete(execKey);
        return {
          phase: 'NEEDS_CLARIFICATION',
          error: {
            code: 'INVALID_CANDIDATE_SELECTION',
            message: 'La opción seleccionada no corresponde a los candidatos vigentes.',
            recoverable: true,
          },
        };
      }

      const updatedUntrusted = {
        ...state.untrustedExtraction,
        ...(action.entityRole === 'CLIENT'
          ? { rawClientQuery: matched.label }
          : { rawProfessionalQuery: matched.label }),
      };
      const reconstructed = this.reconstructExtractionFromState({
        ...state,
        untrustedExtraction: updatedUntrusted,
      });
      this.transientByExecution.set(execKey, {
        extraction: {
          ...reconstructed,
          metadata: { ...reconstructed.metadata, status: 'COMPLETE' },
        },
      });

      return {
        untrustedExtraction: updatedUntrusted,
        validatedState: {
          ...state.validatedState,
          ...(action.entityRole === 'CLIENT'
            ? {
                clientRef: {
                  id: matched.id,
                  displayLabel: matched.label,
                  validatedAtIso: nowIso,
                },
                appointmentRef: null,
                discoveredAppointments: null,
              }
            : {
                professionalRef: {
                  id: matched.id,
                  displayLabel: matched.label,
                  validatedAtIso: nowIso,
                },
                availabilityResult: null,
                availabilityQuerySignature: null,
              }),
          requestedSlot: null,
          clarification: null,
          bookingOperation: null,
          rescheduleOperation: null,
          cancelOperation: null,
          pendingOperation: null,
          responseMessage: null,
        },
        error: null,
      };
    }

    // SELECT_SLOT
    if (action.actionType !== 'SELECT_SLOT') {
      this.transientByExecution.delete(execKey);
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_SCHEDULING_ACTION',
          message: 'La acción estructurada de agendamiento no es válida.',
          recoverable: false,
        },
      };
    }

    const avail = state.validatedState.availabilityResult;
    const matchedSlot = avail?.slots.find(
      (s) =>
        s.startTimeIso === action.startTimeIso &&
        s.endTimeIso === action.endTimeIso &&
        s.roomId === action.roomId,
    );
    if (!avail || !matchedSlot) {
      this.transientByExecution.delete(execKey);
      return {
        phase: 'NEEDS_CLARIFICATION',
        error: {
          code: 'INVALID_SLOT_SELECTION',
          message: 'El horario seleccionado no pertenece a la disponibilidad vigente.',
          recoverable: true,
        },
      };
    }

    const localParts = matchedSlot.localStartTime.split('T');
    const dateIso =
      localParts.length === 2 && localParts[0]
        ? localParts[0]
        : matchedSlot.startTimeIso.slice(0, 10);
    const localTime24h =
      localParts.length === 2 && localParts[1] ? localParts[1] : matchedSlot.localStartTime;
    const nextIntent = state.intent === 'CHECK_AVAILABILITY' ? 'CREATE_APPOINTMENT' : state.intent;
    const updatedUntrusted = {
      ...state.untrustedExtraction,
      rawDateText: dateIso,
      rawTimeText: localTime24h,
      ...(matchedSlot.serviceType ? { rawServiceTypeText: String(matchedSlot.serviceType) } : {}),
    };
    const reconstructed = this.reconstructExtractionFromState({
      ...state,
      intent: nextIntent,
      untrustedExtraction: updatedUntrusted,
    });
    this.transientByExecution.set(execKey, {
      extraction: {
        ...reconstructed,
        intentClassification: {
          intent: nextIntent,
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...reconstructed.entities,
          requestedDate: {
            rawMention: dateIso,
            normalizedIsoDate: dateIso,
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedTime: {
            rawMention: localTime24h,
            normalizedTime24h: localTime24h,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
        metadata: { ...reconstructed.metadata, status: 'COMPLETE' },
      },
    });

    return {
      intent: nextIntent,
      untrustedExtraction: updatedUntrusted,
      validatedState: {
        ...state.validatedState,
        requestedSlot: {
          startTimeIso: matchedSlot.startTimeIso,
          endTimeIso: matchedSlot.endTimeIso,
          serviceType:
            matchedSlot.serviceType ?? state.validatedState.requestedSlot?.serviceType ?? null,
          roomId: matchedSlot.roomId,
        },
        clarification: null,
        bookingOperation: null,
        rescheduleOperation: null,
        cancelOperation: null,
        pendingOperation: null,
        responseMessage: null,
      },
      error: null,
    };
  }

  private async extractNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const turnInput = this.getTurnInput(config);
    const trusted = this.getTrustedContext(config);

    if (
      trusted?.actorId &&
      state.metadata.lastActorId &&
      state.metadata.lastActorId !== trusted.actorId
    ) {
      this.transientByExecution.delete(execKey);
      return {
        phase: 'FAILED',
        validatedState: createEmptyValidatedWorkingState(),
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authenticated actor does not match the workflow owner.',
          recoverable: false,
        },
      };
    }

    if (turnInput.schedulingAction !== undefined) {
      return this.handleStructuredActionExtract(state, execKey, turnInput);
    }

    if (
      state.phase !== 'AWAITING_CONFIRMATION' &&
      !state.validatedState.bookingOperation &&
      state.validatedState.availabilityResult?.status === 'AVAILABLE' &&
      state.validatedState.availabilityResult.slots.length > 0 &&
      !turnInput.preExtractedOutcome
    ) {
      const slotResolution = this.slotSelectionResolver.resolve({
        utterance: turnInput.currentMessage,
        availabilityResult: state.validatedState.availabilityResult,
        facilityTimeZone: turnInput.facilityTimeZone?.trim() || 'America/La_Paz',
        referenceNow: turnInput.referenceInstantIso
          ? new Date(turnInput.referenceInstantIso)
          : undefined,
      });

      if (slotResolution.kind === 'MATCHED') {
        const slot = slotResolution.slot;
        const selected = this.handleStructuredActionExtract(state, execKey, {
          ...turnInput,
          schedulingAction: {
            actionType: 'SELECT_SLOT',
            slotId: `${slot.roomId}::${slot.startTimeIso}`,
            startTimeIso: slot.startTimeIso,
            endTimeIso: slot.endTimeIso,
            roomId: slot.roomId,
          },
        });
        return {
          ...selected,
          ...(selected.validatedState
            ? {
                validatedState: {
                  ...selected.validatedState,
                  availabilityResult: null,
                  availabilityQuerySignature: null,
                },
              }
            : {}),
        };
      }

      if (slotResolution.kind === 'AMBIGUOUS' || slotResolution.kind === 'NO_MATCH') {
        this.transientByExecution.delete(execKey);
        const isExpired =
          slotResolution.kind === 'NO_MATCH' && slotResolution.reason === 'EXPIRED_SLOTS';
        return {
          phase: 'NEEDS_CLARIFICATION',
          validatedState: {
            ...state.validatedState,
            ...(isExpired
              ? {
                  availabilityResult: null,
                  availabilityQuerySignature: null,
                }
              : {}),
            clarification: {
              field: isExpired ? 'requestedDate' : 'requestedSlot',
              prompt: slotResolution.prompt,
              candidateOptions: [],
            },
            responseMessage: slotResolution.prompt,
          },
          error: null,
        };
      }
    }

    if (turnInput.preExtractedFailure) {
      return this.handleExtractionFailure(
        state,
        execKey,
        turnInput.preExtractedFailure.code,
        turnInput.preExtractedFailure.message,
      );
    }

    if (!this.extractor && !turnInput.preExtractedOutcome) {
      this.transientByExecution.delete(execKey);
      return {
        phase: 'FAILED',
        error: {
          code: 'EXTRACTION_PROVIDER_UNAVAILABLE',
          message: 'Scheduling intent extractor is not configured.',
          recoverable: true,
        },
      };
    }

    const referenceInstant = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const referenceDateIso = this.isValidTimeZone(turnInput.facilityTimeZone)
      ? this.formatIsoDateInTimeZone(referenceInstant, turnInput.facilityTimeZone.trim())
      : undefined;

    try {
      const hasPureConfirmationUtterance =
        state.phase === 'AWAITING_CONFIRMATION' &&
        !turnInput.preExtractedOutcome &&
        !/\b(pero|mejor|cambia|cambiar|otro|otra|para el|el dia|a las)\b/i.test(
          turnInput.currentMessage,
        ) &&
        (() => {
          const rec = this.confirmationRecognizer.recognize(turnInput.currentMessage).kind;
          return (
            rec === 'CONFIRM_BOOKING' ||
            rec === 'CONFIRM_RESCHEDULE' ||
            rec === 'CONFIRM_CANCEL' ||
            rec === 'REJECT'
          );
        })();

      const isPureReasonClarification =
        state.phase === 'NEEDS_CLARIFICATION' &&
        (state.validatedState.clarification?.field === 'cancellationReason' ||
          state.validatedState.clarification?.field === 'reason') &&
        !turnInput.preExtractedOutcome &&
        turnInput.currentMessage.trim().length > 0 &&
        !/\b(que es|cuales son|por que|como funciona|explicame|ejercicios?|dolor|contractura)\b/i.test(
          turnInput.currentMessage,
        );

      const outcome = hasPureConfirmationUtterance
        ? {
            extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
            modelIdentifier: 'deterministic-confirmation',
            promptVersion: '1',
            attempts: 0,
            durationMs: 0,
          }
        : isPureReasonClarification
          ? (() => {
              const base = createEmptySchedulingExtractionResult(state.intent);
              return {
                extraction: {
                  ...base,
                  intentClassification: {
                    intent: state.intent,
                    isClear: true,
                    ambiguityReason: null,
                  },
                  entities: {
                    ...base.entities,
                    reason: {
                      rawMention: turnInput.currentMessage.trim(),
                      status: 'PRESENT' as const,
                    },
                  },
                  metadata: {
                    ...base.metadata,
                    status: 'COMPLETE' as const,
                  },
                },
                modelIdentifier: 'deterministic-reason-clarification',
                promptVersion: '1',
                attempts: 0,
                durationMs: 0,
              };
            })()
          : (turnInput.preExtractedOutcome ??
            (await (async () => {
              const remainingMs =
                turnInput.deadlineMonotonicMs !== undefined
                  ? Math.ceil(turnInput.deadlineMonotonicMs - performance.now())
                  : undefined;
              if (remainingMs !== undefined && remainingMs <= 0) {
                throw new SchedulingExtractionException(
                  'EXTRACTION_TIMEOUT',
                  'Scheduling extraction timed out waiting for the LLM provider.',
                );
              }
              return this.extractor!.extract({
                currentMessage: turnInput.currentMessage,
                recentContext: turnInput.recentContext,
                referenceDateIso,
                correlationId: trusted?.correlationId,
                executionId: trusted?.executionId,
                timeoutMs: remainingMs,
                signal: turnInput.executionSignal,
              });
            })()));

      const latest = outcome.extraction;
      const pendingIntent: SchedulingIntent | null = state.validatedState.bookingOperation
        ? 'CREATE_APPOINTMENT'
        : state.validatedState.rescheduleOperation
          ? 'RESCHEDULE_APPOINTMENT'
          : state.validatedState.cancelOperation
            ? 'CANCEL_APPOINTMENT'
            : null;
      if (state.phase === 'AWAITING_CONFIRMATION' && pendingIntent !== null) {
        const hasMaterialChange = this.hasExtractionEntityChange(latest);
        const switchedIntent =
          latest.intentClassification.intent !== 'UNKNOWN' &&
          latest.intentClassification.intent !== pendingIntent;
        if (!hasMaterialChange && !switchedIntent) {
          const activeOps = [
            state.validatedState.bookingOperation,
            state.validatedState.rescheduleOperation,
            state.validatedState.cancelOperation,
          ].filter((op) => op && op.status === 'READY_FOR_CONFIRMATION');
          const expectedOpType: ConfirmationOperationType =
            pendingIntent === 'CREATE_APPOINTMENT'
              ? 'BOOK'
              : pendingIntent === 'RESCHEDULE_APPOINTMENT'
                ? 'RESCHEDULE'
                : 'CANCEL';
          const interpretation: OperationConfirmationInterpretation =
            expectedOpType === 'BOOK'
              ? this.bookingLifecycle.interpretConfirmationUtterance(turnInput.currentMessage)
              : this.modificationLifecycle.interpretConfirmationUtterance(
                  turnInput.currentMessage,
                  expectedOpType,
                );

          if (
            activeOps.length > 1 &&
            (interpretation.decision === 'CONFIRM' ||
              interpretation.decision === 'REJECT' ||
              interpretation.decision === 'MISMATCHED_OPERATION_TYPE')
          ) {
            this.transientByExecution.set(execKey, { confirmationAttempt: 'AMBIGUOUS' });
            return { error: null };
          }
          if (interpretation.decision === 'MISMATCHED_OPERATION_TYPE') {
            this.transientByExecution.set(execKey, {
              confirmationAttempt: 'AMBIGUOUS',
              mismatchedConfirmation: {
                expectedOperationType: interpretation.expectedOperationType,
                recognizedOperationType: interpretation.recognizedOperationType,
              },
            });
            return { error: null };
          }
          if (interpretation.decision === 'CONFIRM') {
            this.transientByExecution.set(execKey, { confirmationAttempt: 'CONFIRM' });
            return { error: null };
          }
          if (interpretation.decision === 'REJECT') {
            this.transientByExecution.set(execKey, { confirmationAttempt: 'REJECT' });
            return { error: null };
          }
          if (latest.intentClassification.intent === 'UNKNOWN') {
            this.transientByExecution.set(execKey, { confirmationAttempt: 'AMBIGUOUS' });
            return { error: null };
          }
        }
      }

      const mergedExtraction = this.mergeExtractionWithPriorState(state, latest);
      this.transientByExecution.set(execKey, { extraction: mergedExtraction });

      return {
        phase: 'GATHERING_INFO',
        intent: mergedExtraction.intentClassification.intent,
        untrustedExtraction: toUntrustedSchedulingExtraction(mergedExtraction),
        validatedState: {
          ...state.validatedState,
          availabilityResult: null,
          availabilityQuerySignature: null,
          bookingOperation: null,
          rescheduleOperation: null,
          cancelOperation: null,
          pendingOperation: null,
          responseMessage: null,
        },
        error: null,
      };
    } catch (error: unknown) {
      const code =
        error instanceof SchedulingExtractionException ? error.code : 'EXTRACTION_PROVIDER_FAILED';
      const message =
        error instanceof Error ? error.message : 'Scheduling extraction failed unexpectedly.';
      return this.handleExtractionFailure(state, execKey, code, message);
    }
  }

  private handleExtractionFailure(
    state: SchedulingAgentState,
    execKey: string,
    code: SchedulingExtractionFailure['code'],
    message: string,
  ): Partial<SchedulingAgentState> {
    this.transientByExecution.delete(execKey);
    const isTransientClarificationFailure =
      state.phase === 'NEEDS_CLARIFICATION' &&
      (code === 'EXTRACTION_TIMEOUT' ||
        code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED' ||
        code === 'EXTRACTION_MALFORMED_OUTPUT');
    if (isTransientClarificationFailure) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        error: {
          code,
          message,
          recoverable: true,
        },
      };
    }
    return {
      phase: 'FAILED',
      error: {
        code,
        message,
        recoverable: code !== 'EXTRACTION_CANCELLED',
      },
    };
  }

  private normalizeNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Partial<SchedulingAgentState> {
    if (state.phase === 'FAILED' && state.error) {
      return {};
    }

    const execKey = this.getExecutionKey(config);
    const turnInput = this.getTurnInput(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const extraction = artifacts.extraction ?? this.reconstructExtractionFromState(state);

    const referenceInstant = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();

    let normalization = this.normalizer.normalizeAndValidate({
      extraction,
      referenceInstant,
      facilityTimeZone: turnInput.facilityTimeZone,
    });

    let availabilityTimePref: ParsedAvailabilityTimePreference = { kind: 'NONE' };
    if (extraction.intentClassification.intent === 'CHECK_AVAILABILITY') {
      availabilityTimePref = this.preferenceParser.parse(
        extraction.entities.requestedTime.rawMention,
        normalization.requestedTime24h.normalizedValue,
      );

      if (availabilityTimePref.kind === 'WINDOW') {
        const filteredIssues = normalization.issues.filter(
          (i) =>
            !(
              (i.field === 'requestedTime24h' || i.field === 'requestedTime') &&
              (i.reasonCode === 'BROAD_TIME_EXPRESSION' ||
                i.reasonCode === 'UNSUPPORTED_TIME_RANGE' ||
                i.reasonCode === 'UNRECOGNIZED_TIME_EXPRESSION')
            ),
        );
        const overallStatus = this.recomputeOverallStatus(normalization.intent, filteredIssues);
        normalization = {
          ...normalization,
          overallStatus,
          requestedTime24h: {
            rawMention: normalization.requestedTime24h.rawMention,
            normalizedValue: null,
            status: 'VALID',
            reasonCode: null,
            message: null,
          },
          issues: filteredIssues,
        };
      }
    }

    this.transientByExecution.set(execKey, {
      ...artifacts,
      extraction,
      normalization,
      availabilityTimePref,
    });

    const nextPhase =
      normalization.overallStatus === 'VALID' ? 'READY_FOR_ACTION' : 'NEEDS_CLARIFICATION';

    const pref: ValidatedProfessionalPreference = {
      mode: normalization.professionalPreference.mode,
      requestedRole: normalization.professionalPreference.requestedRole,
    };
    const shouldPersistPref =
      pref.mode !== 'UNSPECIFIED' || state.validatedState.professionalPreference !== undefined;

    return {
      phase: nextPhase,
      ...(shouldPersistPref
        ? {
            validatedState: {
              ...state.validatedState,
              professionalPreference: pref,
              ...(pref.mode === 'ROLE_PREFERENCE' || pref.mode === 'NO_PREFERENCE'
                ? { professionalRef: null }
                : {}),
            },
          }
        : {}),
      error: null,
    };
  }

  private routeAfterExtract(
    state: SchedulingAgentState,
    config: unknown,
  ): 'fail' | 'clarify' | 'confirm' | 'normalize' {
    if (state.phase === 'FAILED' && state.error) {
      return 'fail';
    }
    if (
      (state.phase === 'NEEDS_CLARIFICATION' || state.phase === 'AWAITING_CONFIRMATION') &&
      (state.error?.recoverable ||
        state.validatedState.clarification?.field === 'requestedSlot' ||
        state.validatedState.clarification?.field === 'requestedDate')
    ) {
      return 'clarify';
    }
    const artifacts = this.transientByExecution.get(this.getExecutionKey(config));
    if (artifacts?.confirmationAttempt) {
      return 'confirm';
    }
    return 'normalize';
  }

  private hasAvailabilityToolConfigured(): boolean {
    return Boolean(
      this.toolBoundary?.listAllowlistedTools().includes('check_appointment_availability'),
    );
  }

  private hasCreateAppointmentToolConfigured(): boolean {
    return Boolean(this.toolBoundary?.listAllowlistedTools().includes('create_appointment'));
  }

  private hasRescheduleDiscoveryConfigured(): boolean {
    const tools = this.toolBoundary?.listAllowlistedTools() ?? [];
    return tools.includes('find_appointments') && tools.includes('check_appointment_availability');
  }

  private hasCancelDiscoveryConfigured(): boolean {
    return Boolean(this.toolBoundary?.listAllowlistedTools().includes('find_appointments'));
  }

  private hasRescheduleAppointmentToolConfigured(): boolean {
    return Boolean(this.toolBoundary?.listAllowlistedTools().includes('reschedule_appointment'));
  }

  private hasCancelAppointmentToolConfigured(): boolean {
    return Boolean(this.toolBoundary?.listAllowlistedTools().includes('cancel_appointment'));
  }

  private routeAfterConfirmation(
    state: SchedulingAgentState,
  ): 'execute' | 'execute_reschedule' | 'execute_cancel' | 'end' {
    if (state.phase !== 'READY_FOR_ACTION') {
      return 'end';
    }
    if (
      (state.validatedState.bookingOperation?.status === 'CONFIRMED' ||
        state.validatedState.bookingOperation?.status === 'OUTCOME_UNKNOWN') &&
      this.hasCreateAppointmentToolConfigured()
    ) {
      return 'execute';
    }
    if (
      (state.validatedState.rescheduleOperation?.status === 'CONFIRMED' ||
        state.validatedState.rescheduleOperation?.status === 'OUTCOME_UNKNOWN') &&
      this.hasRescheduleAppointmentToolConfigured()
    ) {
      return 'execute_reschedule';
    }
    if (
      (state.validatedState.cancelOperation?.status === 'CONFIRMED' ||
        state.validatedState.cancelOperation?.status === 'OUTCOME_UNKNOWN') &&
      this.hasCancelAppointmentToolConfigured()
    ) {
      return 'execute_cancel';
    }
    return 'end';
  }

  private hasExtractionEntityChange(latest: SchedulingExtractionResult): boolean {
    const e = latest.entities;
    return (
      e.beneficiary.status !== 'ABSENT' ||
      e.assignedProfessional.status !== 'ABSENT' ||
      e.requestedDate.status !== 'ABSENT' ||
      e.requestedTime.status !== 'ABSENT' ||
      e.serviceType.status !== 'ABSENT' ||
      e.reason.status !== 'ABSENT'
    );
  }

  private routeAfterNormalize(
    state: SchedulingAgentState,
    config: unknown,
  ):
    | 'fail'
    | 'clarify'
    | 'resolve'
    | 'check_availability'
    | 'prepare_booking'
    | 'prepare_reschedule'
    | 'prepare_cancel'
    | 'ready' {
    if (state.phase === 'FAILED' && state.error) {
      return 'fail';
    }
    if (
      state.intent === 'CANCEL_APPOINTMENT' &&
      this.hasCancelDiscoveryConfigured() &&
      this.getTrustedContext(config)
    ) {
      if (this.identityResolver) {
        return 'resolve';
      }
      return 'prepare_cancel';
    }
    if (
      state.intent === 'RESCHEDULE_APPOINTMENT' &&
      this.hasRescheduleDiscoveryConfigured() &&
      this.getTrustedContext(config)
    ) {
      const artifacts = this.transientByExecution.get(this.getExecutionKey(config));
      const blockingTemporalIssue = artifacts?.normalization?.issues.some(
        (i) =>
          (i.field === 'requestedDateIso' || i.field === 'requestedTime24h') &&
          i.reasonCode !== 'MISSING_REQUIRED_FIELD',
      );
      if (blockingTemporalIssue) {
        return 'clarify';
      }
      if (this.identityResolver) {
        return 'resolve';
      }
      return 'prepare_reschedule';
    }
    if (state.phase === 'READY_FOR_ACTION') {
      if (this.identityResolver && this.getTrustedContext(config)) {
        return 'resolve';
      }
      const artifacts = this.transientByExecution.get(this.getExecutionKey(config));
      const prefMode = artifacts?.normalization?.professionalPreference.mode;
      if (
        (state.intent === 'CHECK_AVAILABILITY' || state.intent === 'CREATE_APPOINTMENT') &&
        (prefMode === 'ROLE_PREFERENCE' || prefMode === 'NO_PREFERENCE')
      ) {
        return 'clarify';
      }
      if (
        state.intent === 'CHECK_AVAILABILITY' &&
        this.hasAvailabilityToolConfigured() &&
        this.getTrustedContext(config)
      ) {
        return 'check_availability';
      }
      if (
        state.intent === 'CREATE_APPOINTMENT' &&
        this.hasAvailabilityToolConfigured() &&
        this.getTrustedContext(config)
      ) {
        return 'prepare_booking';
      }
      return 'ready';
    }
    return 'clarify';
  }

  private async resolveEntitiesNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const trustedContext = this.getTrustedContext(config);

    if (!this.identityResolver || !trustedContext) {
      return { phase: 'READY_FOR_ACTION' };
    }

    const norm = artifacts.normalization;
    const pref: ValidatedProfessionalPreference = norm
      ? {
          mode: norm.professionalPreference.mode,
          requestedRole: norm.professionalPreference.requestedRole,
        }
      : resolveEffectiveProfessionalPreference(state);
    const isNonSpecificPreference =
      pref.mode === 'ROLE_PREFERENCE' || pref.mode === 'NO_PREFERENCE';

    const rawClient = norm
      ? norm.beneficiaryName.status === 'VALID'
        ? norm.beneficiaryName.normalizedValue
        : null
      : state.untrustedExtraction.rawClientQuery;
    const rawProf = isNonSpecificPreference
      ? null
      : norm
        ? norm.professionalName.status === 'VALID'
          ? norm.professionalName.normalizedValue
          : null
        : state.untrustedExtraction.rawProfessionalQuery;

    const clientQuery =
      rawClient && this.normalizer.isPlausibleNameMention(rawClient)
        ? rawClient.trim().replace(/\s+/g, ' ')
        : null;
    const profQuery =
      !isNonSpecificPreference && rawProf && this.normalizer.isPlausibleNameMention(rawProf)
        ? rawProf.trim().replace(/\s+/g, ' ')
        : null;

    // Invalidate stale canonical references when user corrects or clears a name
    let clientRef = this.identityResolver.invalidateIfNameChanged(
      state.validatedState.clientRef,
      clientQuery,
    );
    let professionalRef = isNonSpecificPreference
      ? null
      : this.identityResolver.invalidateIfNameChanged(
          state.validatedState.professionalRef,
          profQuery,
        );

    if (clientQuery && !clientRef) {
      const outcome = await this.identityResolver.resolveClient({
        clientName: clientQuery,
        trustedContext,
      });
      const failureOrClarify = this.handleResolutionOutcome(
        outcome,
        'beneficiary',
        execKey,
        artifacts,
        clientRef,
        professionalRef,
      );
      if (failureOrClarify) {
        return failureOrClarify;
      }
      clientRef = outcome.resolvedRef;
    }

    if (profQuery && !professionalRef) {
      const outcome = await this.identityResolver.resolveProfessional({
        professionalName: profQuery,
        trustedContext,
      });
      const failureOrClarify = this.handleResolutionOutcome(
        outcome,
        'assignedProfessional',
        execKey,
        artifacts,
        clientRef,
        professionalRef,
      );
      if (failureOrClarify) {
        return failureOrClarify;
      }
      professionalRef = outcome.resolvedRef;
    }

    if (
      isNonSpecificPreference &&
      (state.intent === 'CHECK_AVAILABILITY' || state.intent === 'CREATE_APPOINTMENT')
    ) {
      const prefClarification = this.buildPreferenceClarification(pref);
      if (prefClarification) {
        this.transientByExecution.set(execKey, {
          ...artifacts,
          resolvedClientRef: clientRef,
          resolvedProfessionalRef: null,
          resolutionClarification: prefClarification,
        });
        return {
          phase: 'NEEDS_CLARIFICATION',
          validatedState: {
            ...state.validatedState,
            clientRef,
            professionalRef: null,
            professionalPreference: pref,
            clarification: null,
            pendingOperation: null,
          },
          error: null,
        };
      }
    }

    this.transientByExecution.set(execKey, {
      ...artifacts,
      resolvedClientRef: clientRef,
      resolvedProfessionalRef: professionalRef,
    });

    return {
      phase: 'READY_FOR_ACTION',
      validatedState: {
        ...state.validatedState,
        clientRef,
        professionalRef,
        ...(pref.mode !== 'UNSPECIFIED' || state.validatedState.professionalPreference !== undefined
          ? { professionalPreference: pref }
          : {}),
        clarification: null,
      },
      error: null,
    };
  }

  private handleResolutionOutcome(
    outcome: EntityResolutionOutcome,
    field: 'beneficiary' | 'assignedProfessional',
    execKey: string,
    artifacts: TransientTurnArtifacts,
    clientRef: ValidatedEntityReference | null,
    professionalRef: ValidatedEntityReference | null,
  ): Partial<SchedulingAgentState> | null {
    if (outcome.status === 'UNIQUE_MATCH') {
      return null;
    }

    if (outcome.status === 'ACCESS_DENIED' || outcome.status === 'LOOKUP_FAILED') {
      return {
        phase: 'FAILED',
        error: {
          code: outcome.status === 'ACCESS_DENIED' ? 'TOOL_UNAUTHORIZED' : 'TOOL_EXECUTION_FAILED',
          message: outcome.message,
          recoverable: outcome.status === 'LOOKUP_FAILED',
        },
      };
    }

    this.transientByExecution.set(execKey, {
      ...artifacts,
      resolvedClientRef: clientRef,
      resolvedProfessionalRef: professionalRef,
      resolutionClarification: {
        field,
        prompt: outcome.message,
        candidateOptions: outcome.candidates.map((c) => ({
          id: c.id,
          label: c.detailLabel ? `${c.displayLabel} (${c.detailLabel})` : c.displayLabel,
        })),
      },
    });

    return {
      phase: 'NEEDS_CLARIFICATION',
      validatedState: {
        clientRef,
        professionalRef,
        appointmentRef: null,
        requestedSlot: null,
        clarification: null,
        pendingOperation: null,
      },
    };
  }

  private routeAfterResolve(
    state: SchedulingAgentState,
    config: unknown,
  ):
    | 'fail'
    | 'clarify'
    | 'check_availability'
    | 'prepare_booking'
    | 'prepare_reschedule'
    | 'prepare_cancel'
    | 'ready' {
    if (state.phase === 'FAILED' && state.error) {
      return 'fail';
    }
    if (state.phase === 'NEEDS_CLARIFICATION') {
      return 'clarify';
    }
    if (
      state.intent === 'CANCEL_APPOINTMENT' &&
      this.hasCancelDiscoveryConfigured() &&
      this.getTrustedContext(config)
    ) {
      return 'prepare_cancel';
    }
    if (
      state.intent === 'RESCHEDULE_APPOINTMENT' &&
      this.hasRescheduleDiscoveryConfigured() &&
      this.getTrustedContext(config)
    ) {
      return 'prepare_reschedule';
    }
    if (
      state.intent === 'CHECK_AVAILABILITY' &&
      this.hasAvailabilityToolConfigured() &&
      this.getTrustedContext(config)
    ) {
      return 'check_availability';
    }
    if (
      state.intent === 'CREATE_APPOINTMENT' &&
      this.hasAvailabilityToolConfigured() &&
      this.getTrustedContext(config)
    ) {
      return 'prepare_booking';
    }
    return 'ready';
  }

  private async prepareBookingNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const turnInput = this.getTurnInput(config);
    const trustedContext = this.getTrustedContext(config);
    this.transientByExecution.delete(execKey);

    if (!this.toolBoundary || !trustedContext) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Trusted execution context or tool boundary is unavailable.',
          recoverable: false,
        },
      };
    }

    if (!trustedContext.permissions.includes(PERMISSIONS.APPOINTMENTS.CREATE)) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Actor lacks appointments.create permission to prepare a booking.',
          recoverable: false,
        },
      };
    }

    const clientRef = artifacts.resolvedClientRef ?? state.validatedState.clientRef ?? null;
    const professionalRef =
      artifacts.resolvedProfessionalRef ?? state.validatedState.professionalRef ?? null;
    const norm = artifacts.normalization;

    if (!clientRef?.id) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef: null,
          professionalRef,
          bookingOperation: null,
          clarification: {
            field: 'beneficiary',
            prompt: '¿Para qué cliente quieres crear la cita?',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    if (!professionalRef?.id) {
      const pref = norm
        ? {
            mode: norm.professionalPreference.mode,
            requestedRole: norm.professionalPreference.requestedRole,
          }
        : resolveEffectiveProfessionalPreference(state);
      const prefClarification = this.buildPreferenceClarification(pref);
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef: null,
          ...(pref.mode !== 'UNSPECIFIED' ? { professionalPreference: pref } : {}),
          bookingOperation: null,
          clarification: prefClarification ?? {
            field: 'assignedProfessional',
            prompt: '¿Con qué profesional quieres agendar la cita?',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const serviceType =
      norm?.serviceType.status === 'VALID' ? norm.serviceType.normalizedValue : null;
    if (!serviceType) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          bookingOperation: null,
          clarification: {
            field: 'serviceType',
            prompt:
              '¿Qué servicio de kinesiología deseas agendar (EVALUATION, TREATMENT o FOLLOW_UP)?',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const requestedDateIso =
      norm?.requestedDateIso.status === 'VALID' ? norm.requestedDateIso.normalizedValue : null;
    if (!requestedDateIso) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          bookingOperation: null,
          clarification: {
            field: 'requestedDate',
            prompt: '¿Para qué fecha quieres crear la cita?',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const facilityTimeZone = norm?.facilityTimeZone ?? turnInput.facilityTimeZone?.trim();
    if (!facilityTimeZone || !this.isValidTimeZone(facilityTimeZone)) {
      return {
        phase: 'FAILED',
        error: {
          code: 'UNSUPPORTED_CONFIG',
          message: 'A valid facility IANA timezone is required to prepare a booking.',
          recoverable: false,
        },
      };
    }

    const requestedTime24h =
      norm?.requestedTime24h.status === 'VALID' ? norm.requestedTime24h.normalizedValue : null;
    if (!requestedTime24h) {
      const availRes = await this.toolBoundary.invoke<AvailabilityCheckResult>({
        toolName: 'check_appointment_availability',
        rawArguments: {
          therapistId: professionalRef.id,
          requestedDateIso,
          facilityTimeZone,
          serviceType,
          clientId: clientRef.id,
        },
        trustedContext,
      });

      const prompt =
        availRes.ok && availRes.data.status === 'AVAILABLE' && availRes.data.slots.length > 0
          ? this.bookingPresenter.formatSlotOptionsPrompt(availRes.data.slots)
          : '¿Qué horario prefieres para la cita?';

      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          bookingOperation: null,
          clarification: {
            field: 'requestedTime',
            prompt,
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    // Authoritative availability revalidation for the exact requested time
    const revalRes = await this.toolBoundary.invoke<AvailabilityCheckResult>({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: professionalRef.id,
        requestedDateIso,
        facilityTimeZone,
        serviceType,
        clientId: clientRef.id,
        preferredTime24h: requestedTime24h,
      },
      trustedContext,
    });

    if (!revalRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: revalRes.errorCode,
          message: revalRes.message,
          recoverable: revalRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const revalData = revalRes.data;
    if (revalData.status !== 'AVAILABLE' || revalData.slots.length === 0) {
      // Query alternatives for the same date without preferredTime24h
      const altRes = await this.toolBoundary.invoke<AvailabilityCheckResult>({
        toolName: 'check_appointment_availability',
        rawArguments: {
          therapistId: professionalRef.id,
          requestedDateIso,
          facilityTimeZone,
          serviceType,
          clientId: clientRef.id,
        },
        trustedContext,
      });

      const prompt =
        altRes.ok && altRes.data.status === 'AVAILABLE' && altRes.data.slots.length > 0
          ? this.bookingPresenter.formatSlotOptionsPrompt(altRes.data.slots, requestedTime24h)
          : `El horario ${requestedTime24h} no está disponible y no hay otros horarios disponibles para el ${requestedDateIso}. ¿Quieres intentar otra fecha?`;

      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          bookingOperation: null,
          clarification: {
            field: 'requestedTime',
            prompt,
            candidateOptions: [],
          },
          responseMessage: prompt,
        },
        error: null,
      };
    }

    const selectedSlot = revalData.slots[0]!;
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const proposal = this.bookingLifecycle.createProposal({
      snapshot: {
        clientId: clientRef.id,
        clientDisplayLabel: clientRef.displayLabel,
        therapistId: professionalRef.id,
        therapistDisplayLabel: professionalRef.displayLabel,
        roomId: selectedSlot.roomId,
        serviceType: selectedSlot.serviceType,
        facilityId: trustedContext.facilityId ?? null,
        facilityTimeZone,
        startTimeIso: selectedSlot.startTimeIso,
        endTimeIso: selectedSlot.endTimeIso,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
      },
      now,
    });

    const summary = this.bookingPresenter.formatConfirmationSummary(proposal);

    return {
      phase: 'AWAITING_CONFIRMATION',
      validatedState: {
        clientRef,
        professionalRef,
        appointmentRef: null,
        requestedSlot: {
          startTimeIso: selectedSlot.startTimeIso,
          endTimeIso: selectedSlot.endTimeIso,
          serviceType: selectedSlot.serviceType,
          roomId: selectedSlot.roomId,
        },
        clarification: null,
        pendingOperation: {
          proposalHash: proposal.proposalHash,
          operationType: 'BOOK',
          expiresAtIso: proposal.expiresAtIso,
        },
        bookingOperation: proposal,
        responseMessage: summary,
      },
      error: null,
    };
  }

  private async prepareRescheduleNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const turnInput = this.getTurnInput(config);
    const trustedContext = this.getTrustedContext(config);
    this.transientByExecution.delete(execKey);

    if (!this.toolBoundary || !trustedContext) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Trusted execution context or tool boundary is unavailable.',
          recoverable: false,
        },
      };
    }

    const canUpdate =
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes(PERMISSIONS.APPOINTMENTS.UPDATE);
    if (!canUpdate) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Actor lacks appointments.update permission to reschedule an appointment.',
          recoverable: false,
        },
      };
    }

    const norm = artifacts.normalization;
    const extraction = artifacts.extraction;
    const clientRef =
      artifacts.resolvedClientRef !== undefined
        ? artifacts.resolvedClientRef
        : state.validatedState.clientRef;
    const professionalRef =
      artifacts.resolvedProfessionalRef !== undefined
        ? artifacts.resolvedProfessionalRef
        : state.validatedState.professionalRef;
    const facilityTimeZone = turnInput.facilityTimeZone?.trim() || 'America/La_Paz';

    let targetAppointmentId: string | undefined =
      state.validatedState.appointmentRef?.appointmentId;

    if (!targetAppointmentId && state.validatedState.discoveredAppointments?.length) {
      const selected = this.trySelectCandidateAppointment(
        turnInput.currentMessage,
        state.validatedState.discoveredAppointments,
      );
      if (selected) {
        targetAppointmentId = selected.appointmentId;
      }
    }

    const discoveryArgs: Record<string, unknown> = targetAppointmentId
      ? { appointmentId: targetAppointmentId }
      : clientRef
        ? { clientId: clientRef.id }
        : professionalRef
          ? { therapistId: professionalRef.id }
          : {};

    if (
      !discoveryArgs['appointmentId'] &&
      !discoveryArgs['clientId'] &&
      !discoveryArgs['therapistId']
    ) {
      const msg = '¿De qué cliente o con qué profesional es la cita que deseas reprogramar?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'appointmentRef',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const discoveryToolRes = await this.toolBoundary.invoke<AppointmentDiscoveryResult>({
      toolName: 'find_appointments',
      rawArguments: discoveryArgs,
      trustedContext,
    });

    if (!discoveryToolRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: discoveryToolRes.errorCode,
          message: discoveryToolRes.message,
          recoverable: discoveryToolRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const discovery = discoveryToolRes.data;
    if (discovery.outcome === 'UNAUTHORIZED' || discovery.outcome === 'OPERATIONAL_FAILURE') {
      return {
        phase: 'FAILED',
        error: {
          code: discovery.errorCode ?? 'TOOL_EXECUTION_FAILED',
          message: discovery.message,
          recoverable: discovery.outcome === 'OPERATIONAL_FAILURE',
        },
      };
    }

    if (discovery.outcome === 'MULTIPLE_MATCHES') {
      const prompt = this.modificationPresenter.formatAppointmentDisambiguationPrompt(
        discovery.appointments,
        facilityTimeZone,
      );
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: null,
          discoveredAppointments: discovery.appointments,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'appointmentRef',
            prompt,
            candidateOptions: (discovery.candidateOptions ?? []).map((c) => ({
              id: c.appointmentId,
              label: c.label,
            })),
          },
          responseMessage: prompt,
        },
        error: null,
      };
    }

    if (discovery.outcome === 'NO_MATCH' || discovery.appointments.length === 0) {
      const msg =
        'No encontré ninguna cita activa que coincida para reprogramar. ¿Puedes confirmar el nombre del cliente, el profesional o la fecha?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: null,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'appointmentRef',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const original = discovery.appointments[0]!;
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const lockedRef: ValidatedAppointmentReference = {
      appointmentId: original.appointmentId,
      expectedVersion: original.version,
      validatedAtIso: now.toISOString(),
    };

    if (
      extraction &&
      extraction.entities.beneficiary.status !== 'ABSENT' &&
      clientRef &&
      clientRef.id !== original.clientId
    ) {
      const msg =
        'No es posible cambiar el cliente de una cita existente al reprogramar. Si deseas agendar para otro cliente, crea una nueva cita.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: { field: 'beneficiary', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (
      extraction &&
      extraction.entities.assignedProfessional.status !== 'ABSENT' &&
      professionalRef &&
      professionalRef.id !== original.therapistId
    ) {
      const msg =
        'La reprogramación solo permite cambiar la fecha, el horario o la sala manteniendo al profesional asignado. Si necesitas otro profesional, crea una nueva cita.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: { field: 'assignedProfessional', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (
      norm?.serviceType.status === 'VALID' &&
      norm.serviceType.normalizedValue &&
      norm.serviceType.normalizedValue !== original.serviceType
    ) {
      const msg = 'No es posible cambiar el tipo de servicio al reprogramar una cita existente.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: { field: 'serviceType', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const requestedDateIso = norm?.requestedDateIso.normalizedValue ?? null;
    const requestedTime24h = norm?.requestedTime24h.normalizedValue ?? null;

    if (!requestedDateIso || !requestedTime24h) {
      const msg = !requestedDateIso
        ? '¿Para qué nueva fecha deseas reprogramar la cita?'
        : `¿A qué hora el ${requestedDateIso} deseas reprogramar la cita?`;
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: {
            field: !requestedDateIso ? 'requestedDate' : 'requestedTime',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const policyClock = {
      now: () => now,
      today: () => new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z'),
      timezone: () => facilityTimeZone,
    };
    const approxTargetDate = new Date(`${requestedDateIso}T${requestedTime24h}:00.000Z`);
    const policyRes = this.reschedulePolicy.validateReschedule(
      0,
      new Date(original.startTimeIso),
      approxTargetDate,
      policyClock,
    );
    if (!policyRes.isValid) {
      const msg = policyRes.reason ?? 'No cumple la política de reprogramación.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: { field: 'requestedDate', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const availToolRes = await this.toolBoundary.invoke<AvailabilityCheckResult>({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: original.therapistId,
        clientId: original.clientId,
        requestedDateIso,
        facilityTimeZone,
        serviceType: original.serviceType as AppointmentTypeEnum,
        preferredTime24h: requestedTime24h,
        excludeAppointmentId: original.appointmentId,
      },
      trustedContext,
    });

    if (!availToolRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: availToolRes.errorCode,
          message: availToolRes.message,
          recoverable: availToolRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const availData = availToolRes.data;
    if (availData.status === 'UNAUTHORIZED' || availData.status === 'UNSUPPORTED_CONFIG') {
      return {
        phase: 'FAILED',
        error: {
          code: availData.status,
          message: availData.message,
          recoverable: false,
        },
      };
    }

    const exactSlot = availData.slots.find((s) =>
      s.localStartTime.endsWith(`T${requestedTime24h}`),
    );
    if (availData.status !== 'AVAILABLE' || !exactSlot) {
      const altToolRes = await this.toolBoundary.invoke<AvailabilityCheckResult>({
        toolName: 'check_appointment_availability',
        rawArguments: {
          therapistId: original.therapistId,
          clientId: original.clientId,
          requestedDateIso,
          facilityTimeZone,
          serviceType: original.serviceType as AppointmentTypeEnum,
          excludeAppointmentId: original.appointmentId,
        },
        trustedContext,
      });
      const alternatives = altToolRes.ok ? altToolRes.data.slots : [];
      const prompt = this.modificationPresenter.formatUnavailableRescheduleAlternatives(
        requestedTime24h,
        requestedDateIso,
        alternatives,
      );
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: { field: 'requestedTime', prompt, candidateOptions: [] },
          responseMessage: prompt,
        },
        error: null,
      };
    }

    const proposal = this.modificationLifecycle.createRescheduleProposal({
      originalAppointment: {
        appointmentId: original.appointmentId,
        expectedVersion: original.version,
        status: original.status,
        clientId: original.clientId,
        clientDisplayLabel: original.clientDisplayLabel,
        therapistId: original.therapistId,
        therapistDisplayLabel: original.therapistDisplayLabel,
        roomId: original.roomId,
        serviceType: original.serviceType,
        facilityId: trustedContext.facilityId ?? null,
        facilityTimeZone,
        startTimeIso: original.startTimeIso,
        endTimeIso: original.endTimeIso,
        durationMinutes: original.durationMinutes,
      },
      proposedChanges: {
        newStartTimeIso: exactSlot.startTimeIso,
        newEndTimeIso: exactSlot.endTimeIso,
        newRoomId: exactSlot.roomId,
      },
      trustedContext,
      now,
    });

    const summary = this.modificationPresenter.formatRescheduleConfirmationSummary(proposal);
    return {
      phase: 'AWAITING_CONFIRMATION',
      validatedState: {
        ...state.validatedState,
        clientRef,
        professionalRef,
        appointmentRef: lockedRef,
        discoveredAppointments: null,
        requestedSlot: {
          startTimeIso: exactSlot.startTimeIso,
          endTimeIso: exactSlot.endTimeIso,
          serviceType: exactSlot.serviceType,
          roomId: exactSlot.roomId,
        },
        clarification: null,
        pendingOperation: {
          proposalHash: proposal.proposalHash,
          operationType: 'RESCHEDULE',
          expiresAtIso: proposal.expiresAtIso,
        },
        rescheduleOperation: proposal,
        responseMessage: summary,
      },
      error: null,
    };
  }

  private async prepareCancelNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const turnInput = this.getTurnInput(config);
    const trustedContext = this.getTrustedContext(config);
    this.transientByExecution.delete(execKey);

    if (!this.toolBoundary || !trustedContext) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Trusted execution context or tool boundary is unavailable.',
          recoverable: false,
        },
      };
    }

    const canDelete =
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes(PERMISSIONS.APPOINTMENTS.DELETE);
    if (!canDelete) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: 'Actor lacks appointments.delete permission to cancel an appointment.',
          recoverable: false,
        },
      };
    }

    const extraction = artifacts.extraction;
    const clientRef =
      artifacts.resolvedClientRef !== undefined
        ? artifacts.resolvedClientRef
        : state.validatedState.clientRef;
    const professionalRef =
      artifacts.resolvedProfessionalRef !== undefined
        ? artifacts.resolvedProfessionalRef
        : state.validatedState.professionalRef;
    const facilityTimeZone = turnInput.facilityTimeZone?.trim() || 'America/La_Paz';

    let targetAppointmentId: string | undefined =
      state.validatedState.appointmentRef?.appointmentId;

    if (!targetAppointmentId && state.validatedState.discoveredAppointments?.length) {
      const selected = this.trySelectCandidateAppointment(
        turnInput.currentMessage,
        state.validatedState.discoveredAppointments,
      );
      if (selected) {
        targetAppointmentId = selected.appointmentId;
      }
    }

    const discoveryArgs: Record<string, unknown> = targetAppointmentId
      ? { appointmentId: targetAppointmentId }
      : clientRef
        ? { clientId: clientRef.id, statuses: [...ALL_APPOINTMENT_STATUSES] }
        : professionalRef
          ? { therapistId: professionalRef.id, statuses: [...ALL_APPOINTMENT_STATUSES] }
          : {};

    if (
      !discoveryArgs['appointmentId'] &&
      !discoveryArgs['clientId'] &&
      !discoveryArgs['therapistId']
    ) {
      const msg = '¿De qué cliente o con qué profesional es la cita que deseas cancelar?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          cancelOperation: null,
          pendingOperation: null,
          clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const discoveryToolRes = await this.toolBoundary.invoke<AppointmentDiscoveryResult>({
      toolName: 'find_appointments',
      rawArguments: discoveryArgs,
      trustedContext,
    });

    if (!discoveryToolRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: discoveryToolRes.errorCode,
          message: discoveryToolRes.message,
          recoverable: discoveryToolRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const discovery = discoveryToolRes.data;
    if (discovery.outcome === 'UNAUTHORIZED' || discovery.outcome === 'OPERATIONAL_FAILURE') {
      return {
        phase: 'FAILED',
        error: {
          code: discovery.errorCode ?? 'TOOL_EXECUTION_FAILED',
          message: discovery.message,
          recoverable: discovery.outcome === 'OPERATIONAL_FAILURE',
        },
      };
    }

    let selectedOriginal: DiscoveredAppointmentSummary | undefined = discovery.appointments[0];
    if (discovery.outcome === 'MULTIPLE_MATCHES') {
      const cancellable = discovery.appointments.filter(
        (a) => a.status !== 'COMPLETED' && a.status !== 'CANCELLED' && a.status !== 'NO_SHOW',
      );
      if (cancellable.length > 1) {
        const prompt = this.modificationPresenter.formatAppointmentDisambiguationPrompt(
          cancellable,
          facilityTimeZone,
          'cancelar',
        );
        return {
          phase: 'NEEDS_CLARIFICATION',
          validatedState: {
            ...state.validatedState,
            clientRef,
            professionalRef,
            appointmentRef: null,
            discoveredAppointments: cancellable,
            cancelOperation: null,
            pendingOperation: null,
            clarification: {
              field: 'appointmentRef',
              prompt,
              candidateOptions: cancellable.map((c) => ({
                id: c.appointmentId,
                label: `${c.clientDisplayLabel} — ${c.serviceDisplayLabel} (${c.startTimeIso})`,
              })),
            },
            responseMessage: prompt,
          },
          error: null,
        };
      }
      if (cancellable.length === 1) {
        selectedOriginal = cancellable[0];
      }
    }

    if (discovery.outcome === 'NO_MATCH' || !selectedOriginal) {
      const msg =
        'No encontré ninguna cita que coincida para cancelar. ¿Puedes confirmar el nombre del cliente, el profesional o la fecha?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: null,
          discoveredAppointments: null,
          cancelOperation: null,
          pendingOperation: null,
          clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const original = selectedOriginal;
    if (original.status === 'CANCELLED') {
      const msg = 'Esta cita ya se encuentra cancelada. No se realizó ninguna acción adicional.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: null,
          discoveredAppointments: null,
          cancelOperation: null,
          pendingOperation: null,
          clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (original.status === 'COMPLETED' || original.status === 'NO_SHOW') {
      const msg = `No es posible cancelar esta cita porque se encuentra en estado '${original.status}'.`;
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: null,
          discoveredAppointments: null,
          cancelOperation: null,
          pendingOperation: null,
          clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const lockedRef: ValidatedAppointmentReference = {
      appointmentId: original.appointmentId,
      expectedVersion: original.version,
      validatedAtIso: now.toISOString(),
    };

    const extractedReason =
      extraction?.entities.reason.status === 'PRESENT'
        ? extraction.entities.reason.rawMention?.trim()
        : null;
    const rawReason =
      extractedReason ||
      state.untrustedExtraction.rawReasonText?.trim() ||
      (state.validatedState.clarification?.field === 'cancellationReason'
        ? turnInput.currentMessage.trim()
        : '');

    if (!rawReason) {
      const msg = '¿Cuál es el motivo de la cancelación?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          appointmentRef: lockedRef,
          discoveredAppointments: null,
          cancelOperation: null,
          pendingOperation: null,
          clarification: { field: 'cancellationReason', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const proposal = this.modificationLifecycle.createCancelProposal({
      originalAppointment: {
        appointmentId: original.appointmentId,
        expectedVersion: original.version,
        status: original.status,
        clientId: original.clientId,
        clientDisplayLabel: original.clientDisplayLabel,
        therapistId: original.therapistId,
        therapistDisplayLabel: original.therapistDisplayLabel,
        roomId: original.roomId,
        serviceType: original.serviceType,
        facilityId: trustedContext.facilityId ?? null,
        facilityTimeZone,
        startTimeIso: original.startTimeIso,
        endTimeIso: original.endTimeIso,
        durationMinutes: original.durationMinutes,
      },
      reason: rawReason,
      trustedContext,
      now,
    });

    const summary = this.modificationPresenter.formatCancelConfirmationSummary(proposal);
    return {
      phase: 'AWAITING_CONFIRMATION',
      validatedState: {
        ...state.validatedState,
        clientRef,
        professionalRef,
        appointmentRef: lockedRef,
        discoveredAppointments: null,
        clarification: null,
        pendingOperation: {
          proposalHash: proposal.proposalHash,
          operationType: 'CANCEL',
          expiresAtIso: proposal.expiresAtIso,
        },
        cancelOperation: proposal,
        responseMessage: summary,
      },
      error: null,
    };
  }

  private trySelectCandidateAppointment(
    message: string,
    candidates: readonly DiscoveredAppointmentSummary[],
  ): DiscoveredAppointmentSummary | null {
    const trimmed = message.trim();
    const byId = candidates.find((c) => trimmed.includes(c.appointmentId));
    if (byId) {
      return byId;
    }
    const indexMatch = trimmed.match(/\b([1-9])\b/);
    if (indexMatch?.[1]) {
      const idx = Number.parseInt(indexMatch[1], 10) - 1;
      if (idx >= 0 && idx < candidates.length) {
        return candidates[idx] ?? null;
      }
    }
    return null;
  }

  private async handleConfirmationNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey);
    const turnInput = this.getTurnInput(config);
    const trustedContext = this.getTrustedContext(config);
    this.transientByExecution.delete(execKey);

    const structuredAction =
      artifacts?.structuredAction?.actionType === 'CONFIRM_OPERATION' ||
      artifacts?.structuredAction?.actionType === 'REJECT_OPERATION'
        ? artifacts.structuredAction
        : undefined;

    const activePendingCount = [
      state.validatedState.bookingOperation,
      state.validatedState.rescheduleOperation,
      state.validatedState.cancelOperation,
    ].filter((op) => op && op.status === 'READY_FOR_CONFIRMATION').length;

    if (activePendingCount > 1 && !structuredAction) {
      const msg =
        'Hay más de una operación pendiente en este momento. Por favor utiliza los botones de la propuesta específica que deseas confirmar o rechazar.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clarification: {
            field: 'confirmation',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: {
          code: 'AMBIGUOUS_PENDING_OPERATION',
          message: msg,
          recoverable: true,
        },
      };
    }

    if (artifacts?.mismatchedConfirmation) {
      const labels: Record<ConfirmationOperationType, string> = {
        BOOK: 'reserva',
        RESCHEDULE: 'reprogramación',
        CANCEL: 'cancelación',
      };
      const expectedLabel = labels[artifacts.mismatchedConfirmation.expectedOperationType];
      const recognizedLabel = labels[artifacts.mismatchedConfirmation.recognizedOperationType];
      const msg = `La frase ingresada corresponde a una ${recognizedLabel}, pero la operación pendiente es una ${expectedLabel}. Por favor confirma la ${expectedLabel} o rechaza la propuesta.`;
      return {
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...state.validatedState,
          clarification: {
            field: 'confirmation',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (state.validatedState.rescheduleOperation && !state.validatedState.bookingOperation) {
      return await this.handleRescheduleConfirmation(
        state,
        trustedContext,
        turnInput,
        artifacts?.confirmationAttempt ?? 'AMBIGUOUS',
        structuredAction,
      );
    }

    if (state.validatedState.cancelOperation && !state.validatedState.bookingOperation) {
      return await this.handleCancelConfirmation(
        state,
        trustedContext,
        turnInput,
        artifacts?.confirmationAttempt ?? 'AMBIGUOUS',
        structuredAction,
      );
    }

    const pending = state.validatedState.bookingOperation;
    if (!pending || !trustedContext) {
      if (structuredAction) {
        return {
          phase: 'FAILED',
          error: {
            code: 'OPERATION_NOT_FOUND',
            message: 'No existe una operación pendiente vigente para confirmar o rechazar.',
            recoverable: true,
          },
        };
      }
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          bookingOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'confirmation',
            prompt:
              'No hay una propuesta de cita vigente para confirmar. Por favor indica los detalles de la cita.',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const attempt = artifacts?.confirmationAttempt ?? 'AMBIGUOUS';
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();

    if (attempt === 'REJECT') {
      if (structuredAction) {
        if (
          structuredAction.operationId !== pending.operationId ||
          structuredAction.proposalHash !== pending.proposalHash
        ) {
          return {
            phase: 'FAILED',
            error: {
              code: 'OPERATION_MISMATCH',
              message:
                'La referencia de operación o propuesta no coincide con la operación pendiente.',
              recoverable: false,
            },
          };
        }
        if (pending.status !== 'READY_FOR_CONFIRMATION') {
          return {
            phase: 'FAILED',
            error: {
              code: 'INVALID_OPERATION_STATE',
              message: `La operación ya no puede rechazarse (estado actual: ${pending.status}).`,
              recoverable: false,
            },
          };
        }
      }
      const rejected = this.bookingLifecycle.transitionStatus(pending, 'REJECTED');
      const msg =
        'Propuesta cancelada. No se ha creado ninguna cita. ¿Qué te gustaría cambiar o consultar?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          bookingOperation: rejected,
          pendingOperation: null,
          clarification: {
            field: 'confirmation',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (attempt === 'AMBIGUOUS') {
      const msg =
        "No quedó clara tu respuesta. Por favor responde 'Sí, confirmo' para confirmar esta cita o 'No' para cancelarla o modificarla.";
      return {
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...state.validatedState,
          clarification: {
            field: 'confirmation',
            prompt: msg,
            candidateOptions: [],
          },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const confirmRes = this.bookingLifecycle.confirmOperation({
      operation: pending,
      confirmation: {
        operationId: structuredAction?.operationId ?? pending.operationId,
        proposalHash: structuredAction?.proposalHash ?? pending.proposalHash,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: now.toISOString(),
        utterance: structuredAction ? 'confirmo' : turnInput.currentMessage,
      },
      trustedContext,
      now,
    });

    if (!confirmRes.ok) {
      if (
        confirmRes.reasonCode === 'ACTOR_MISMATCH' ||
        confirmRes.reasonCode === 'SCOPE_MISMATCH' ||
        confirmRes.reasonCode === 'UNAUTHORIZED'
      ) {
        return {
          phase: 'FAILED',
          validatedState: {
            ...state.validatedState,
            bookingOperation: null,
            pendingOperation: null,
          },
          error: {
            code: 'TOOL_UNAUTHORIZED',
            message: confirmRes.message,
            recoverable: false,
          },
        };
      }

      if (
        confirmRes.reasonCode === 'OPERATION_MISMATCH' &&
        confirmRes.operation.status === 'READY_FOR_CONFIRMATION'
      ) {
        return {
          phase: 'AWAITING_CONFIRMATION',
          validatedState: {
            ...state.validatedState,
            bookingOperation: confirmRes.operation,
          },
          error: {
            code: 'OPERATION_MISMATCH',
            message: confirmRes.message,
            recoverable: true,
          },
        };
      }

      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          bookingOperation: confirmRes.operation,
          pendingOperation: null,
          clarification: {
            field: 'requestedTime',
            prompt: `${confirmRes.message} Por favor selecciona un horario nuevamente.`,
            candidateOptions: [],
          },
          responseMessage: `${confirmRes.message} Por favor selecciona un horario nuevamente.`,
        },
        error: null,
      };
    }

    return {
      phase: 'READY_FOR_ACTION',
      validatedState: {
        ...state.validatedState,
        bookingOperation: confirmRes.operation,
        clarification: null,
        responseMessage:
          'Confirmación registrada para la cita propuesta. Lista para ejecutar la reserva.',
      },
      error: null,
    };
  }

  private async handleRescheduleConfirmation(
    state: SchedulingAgentState,
    trustedContext: TrustedGraphExecutionContext | undefined,
    turnInput: SchedulingClarificationTurnInput,
    attempt: 'CONFIRM' | 'REJECT' | 'AMBIGUOUS',
    structuredAction?: Extract<
      SchedulingTurnActionMetadata,
      { actionType: 'CONFIRM_OPERATION' | 'REJECT_OPERATION' }
    >,
  ): Promise<Partial<SchedulingAgentState>> {
    const pending = state.validatedState.rescheduleOperation;
    if (!pending || !trustedContext) {
      if (structuredAction) {
        return {
          phase: 'FAILED',
          error: {
            code: 'OPERATION_NOT_FOUND',
            message: 'No existe una propuesta de reprogramación vigente.',
            recoverable: true,
          },
        };
      }
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          rescheduleOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'confirmation',
            prompt: 'No hay una propuesta de reprogramación vigente para confirmar.',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();

    if (attempt === 'REJECT') {
      if (structuredAction) {
        if (
          structuredAction.operationId !== pending.operationId ||
          structuredAction.proposalHash !== pending.proposalHash
        ) {
          return {
            phase: 'FAILED',
            error: {
              code: 'OPERATION_MISMATCH',
              message: 'La referencia de reprogramación no coincide con la operación pendiente.',
              recoverable: false,
            },
          };
        }
        if (pending.status !== 'READY_FOR_CONFIRMATION') {
          return {
            phase: 'FAILED',
            error: {
              code: 'INVALID_OPERATION_STATE',
              message: `La reprogramación ya no puede rechazarse (estado actual: ${pending.status}).`,
              recoverable: false,
            },
          };
        }
      }
      const rejected = this.modificationLifecycle.invalidateProposal(pending, 'REJECTED');
      const msg =
        'Reprogramación cancelada. La cita original permanece sin cambios. ¿Qué te gustaría hacer?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          rescheduleOperation: rejected,
          pendingOperation: null,
          clarification: { field: 'confirmation', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (attempt === 'AMBIGUOUS') {
      const msg =
        "No quedó clara tu respuesta. Por favor responde 'Sí, confirmo' para confirmar la reprogramación o 'No' para cancelarla.";
      return {
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...state.validatedState,
          clarification: { field: 'confirmation', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const confirmRes = this.modificationLifecycle.confirmRescheduleOperation({
      operation: pending,
      confirmation: {
        operationId: structuredAction?.operationId ?? pending.operationId,
        proposalHash: structuredAction?.proposalHash ?? pending.proposalHash,
        expectedVersion: pending.originalAppointment.expectedVersion,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: now.toISOString(),
        utterance: structuredAction ? 'confirmo' : turnInput.currentMessage,
      },
      trustedContext,
      now,
    });

    if (!confirmRes.ok) {
      if (
        confirmRes.reasonCode === 'ACTOR_MISMATCH' ||
        confirmRes.reasonCode === 'SCOPE_MISMATCH' ||
        confirmRes.reasonCode === 'UNAUTHORIZED'
      ) {
        return {
          phase: 'FAILED',
          validatedState: {
            ...state.validatedState,
            rescheduleOperation: null,
            pendingOperation: null,
          },
          error: {
            code: 'TOOL_UNAUTHORIZED',
            message: confirmRes.message,
            recoverable: false,
          },
        };
      }

      const msg = `${confirmRes.message} Por favor solicita la reprogramación nuevamente.`;
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          rescheduleOperation: confirmRes.operation,
          pendingOperation: null,
          clarification: { field: 'requestedTime', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (this.toolBoundary && this.hasRescheduleDiscoveryConfigured()) {
      const freshRes = await this.toolBoundary.invoke<AppointmentDiscoveryResult>({
        toolName: 'find_appointments',
        rawArguments: { appointmentId: pending.originalAppointment.appointmentId },
        trustedContext,
      });
      if (freshRes.ok) {
        const freshAppt = freshRes.data.appointments[0] ?? null;
        const staleCheck = this.modificationLifecycle.validateFreshAppointmentState(
          confirmRes.operation,
          freshAppt,
        );
        if (!staleCheck.ok) {
          const msg = `${staleCheck.message} Por favor solicita la reprogramación nuevamente.`;
          return {
            phase: 'NEEDS_CLARIFICATION',
            validatedState: {
              ...state.validatedState,
              rescheduleOperation: staleCheck.operation,
              pendingOperation: null,
              clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
              responseMessage: msg,
            },
            error: null,
          };
        }
      }
    }

    return {
      phase: 'READY_FOR_ACTION',
      validatedState: {
        ...state.validatedState,
        rescheduleOperation: confirmRes.operation,
        clarification: null,
        responseMessage:
          'Confirmación registrada para la reprogramación propuesta. Lista para ejecutar el cambio.',
      },
      error: null,
    };
  }

  private async handleCancelConfirmation(
    state: SchedulingAgentState,
    trustedContext: TrustedGraphExecutionContext | undefined,
    turnInput: SchedulingClarificationTurnInput,
    attempt: 'CONFIRM' | 'REJECT' | 'AMBIGUOUS',
    structuredAction?: Extract<
      SchedulingTurnActionMetadata,
      { actionType: 'CONFIRM_OPERATION' | 'REJECT_OPERATION' }
    >,
  ): Promise<Partial<SchedulingAgentState>> {
    const pending = state.validatedState.cancelOperation;
    if (!pending || !trustedContext) {
      if (structuredAction) {
        return {
          phase: 'FAILED',
          error: {
            code: 'OPERATION_NOT_FOUND',
            message: 'No existe una propuesta de cancelación vigente.',
            recoverable: true,
          },
        };
      }
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          cancelOperation: null,
          pendingOperation: null,
          clarification: {
            field: 'confirmation',
            prompt: 'No hay una propuesta de cancelación vigente para confirmar.',
            candidateOptions: [],
          },
        },
        error: null,
      };
    }

    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();

    if (attempt === 'REJECT') {
      if (structuredAction) {
        if (
          structuredAction.operationId !== pending.operationId ||
          structuredAction.proposalHash !== pending.proposalHash
        ) {
          return {
            phase: 'FAILED',
            error: {
              code: 'OPERATION_MISMATCH',
              message: 'La referencia de cancelación no coincide con la operación pendiente.',
              recoverable: false,
            },
          };
        }
        if (pending.status !== 'READY_FOR_CONFIRMATION') {
          return {
            phase: 'FAILED',
            error: {
              code: 'INVALID_OPERATION_STATE',
              message: `La cancelación ya no puede rechazarse (estado actual: ${pending.status}).`,
              recoverable: false,
            },
          };
        }
      }
      const rejected = this.modificationLifecycle.invalidateProposal(pending, 'REJECTED');
      const msg =
        'Cancelación descartada. La cita original permanece activa sin cambios. ¿Qué te gustaría hacer?';
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          cancelOperation: rejected,
          pendingOperation: null,
          clarification: { field: 'confirmation', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (attempt === 'AMBIGUOUS') {
      const msg =
        "No quedó clara tu respuesta. Por favor responde 'Sí, confirmo' para confirmar la cancelación o 'No' para mantener la cita.";
      return {
        phase: 'AWAITING_CONFIRMATION',
        validatedState: {
          ...state.validatedState,
          clarification: { field: 'confirmation', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    const confirmRes = this.modificationLifecycle.confirmCancelOperation({
      operation: pending,
      confirmation: {
        operationId: structuredAction?.operationId ?? pending.operationId,
        proposalHash: structuredAction?.proposalHash ?? pending.proposalHash,
        expectedVersion: pending.originalAppointment.expectedVersion,
        actorId: trustedContext.actorId,
        tenantId: trustedContext.tenantId,
        facilityId: trustedContext.facilityId ?? null,
        confirmedAtIso: now.toISOString(),
        utterance: structuredAction ? 'confirmo' : turnInput.currentMessage,
      },
      trustedContext,
      now,
    });

    if (!confirmRes.ok) {
      if (
        confirmRes.reasonCode === 'ACTOR_MISMATCH' ||
        confirmRes.reasonCode === 'SCOPE_MISMATCH' ||
        confirmRes.reasonCode === 'UNAUTHORIZED'
      ) {
        return {
          phase: 'FAILED',
          validatedState: {
            ...state.validatedState,
            cancelOperation: null,
            pendingOperation: null,
          },
          error: {
            code: 'TOOL_UNAUTHORIZED',
            message: confirmRes.message,
            recoverable: false,
          },
        };
      }

      const msg = `${confirmRes.message} Por favor solicita la cancelación nuevamente.`;
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          cancelOperation: confirmRes.operation,
          pendingOperation: null,
          clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (this.toolBoundary && this.hasCancelDiscoveryConfigured()) {
      const freshRes = await this.toolBoundary.invoke<AppointmentDiscoveryResult>({
        toolName: 'find_appointments',
        rawArguments: { appointmentId: pending.originalAppointment.appointmentId },
        trustedContext,
      });
      if (freshRes.ok) {
        const freshAppt = freshRes.data.appointments[0] ?? null;
        const staleCheck = this.modificationLifecycle.validateFreshAppointmentState(
          confirmRes.operation,
          freshAppt,
        );
        if (!staleCheck.ok) {
          const msg = `${staleCheck.message} Por favor verifica el estado de la cita.`;
          return {
            phase: 'NEEDS_CLARIFICATION',
            validatedState: {
              ...state.validatedState,
              cancelOperation: staleCheck.operation,
              pendingOperation: null,
              clarification: { field: 'appointmentRef', prompt: msg, candidateOptions: [] },
              responseMessage: msg,
            },
            error: null,
          };
        }
      }
    }

    return {
      phase: 'READY_FOR_ACTION',
      validatedState: {
        ...state.validatedState,
        cancelOperation: confirmRes.operation,
        clarification: null,
        responseMessage:
          'Confirmación registrada para la cancelación propuesta. Lista para ejecutar el cambio.',
      },
      error: null,
    };
  }

  private async executeBookingNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const trustedContext = this.getTrustedContext(config);
    const turnInput = this.getTurnInput(config);
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const pending = state.validatedState.bookingOperation;

    if (!this.toolBoundary || !trustedContext || !pending) {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: 'Cannot execute appointment creation without a confirmed pending operation.',
          recoverable: false,
        },
      };
    }

    if (pending.status !== 'CONFIRMED' && pending.status !== 'OUTCOME_UNKNOWN') {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: `Cannot execute booking operation in status '${pending.status}'.`,
          recoverable: false,
        },
      };
    }

    const executingOp =
      pending.status === 'OUTCOME_UNKNOWN'
        ? pending
        : this.bookingLifecycle.transitionStatus(pending, 'EXECUTING');
    const toolResult = await this.toolBoundary.invoke<BookingExecutionResult>({
      toolName: 'create_appointment',
      rawArguments: { operation: pending },
      trustedContext,
      governance: { readOnlyOnly: false },
    });

    if (!toolResult.ok) {
      const outcomeStatus = toolResult.errorCode === 'TOOL_TIMEOUT' ? 'OUTCOME_UNKNOWN' : 'FAILED';
      const updatedOp = this.bookingLifecycle.recordExecutionOutcome(executingOp, {
        status: outcomeStatus,
        appointmentId: null,
        appointmentStatus: null,
        errorCode: toolResult.errorCode,
        message: toolResult.message,
        recordedAtIso: now.toISOString(),
      });
      return {
        phase: 'FAILED',
        validatedState: {
          ...state.validatedState,
          bookingOperation: updatedOp,
          pendingOperation: null,
          responseMessage: toolResult.message,
        },
        error: {
          code: toolResult.errorCode,
          message: toolResult.message,
          recoverable: toolResult.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const result = toolResult.data;
    if (result.status === 'CREATED' || result.status === 'ALREADY_COMPLETED') {
      const succeededOp = this.bookingLifecycle.recordExecutionOutcome(executingOp, {
        status: 'SUCCEEDED',
        appointmentId: result.appointmentId,
        appointmentStatus: result.appointmentStatus,
        errorCode: null,
        message: result.message,
        recordedAtIso: now.toISOString(),
      });
      const msg = `Cita confirmada y creada exitosamente (ID: ${result.appointmentId ?? 'N/A'}) para ${pending.snapshot.clientDisplayLabel} con ${pending.snapshot.therapistDisplayLabel}.`;
      return {
        phase: 'COMPLETED',
        validatedState: {
          ...state.validatedState,
          appointmentRef: result.appointmentId
            ? {
                appointmentId: result.appointmentId,
                expectedVersion: 1,
                validatedAtIso: now.toISOString(),
              }
            : null,
          bookingOperation: succeededOp,
          pendingOperation: null,
          clarification: null,
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (result.status === 'SLOT_CONFLICT' || result.status === 'EXPIRED') {
      const failedOp = this.bookingLifecycle.recordExecutionOutcome(executingOp, {
        status: 'FAILED',
        appointmentId: null,
        appointmentStatus: null,
        errorCode: result.status,
        message: result.message,
        recordedAtIso: now.toISOString(),
      });
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          bookingOperation: failedOp,
          pendingOperation: null,
          clarification: {
            field: 'requestedTime',
            prompt: `${result.message} Por favor selecciona otro horario.`,
            candidateOptions: [],
          },
          responseMessage: `${result.message} Por favor selecciona otro horario.`,
        },
        error: null,
      };
    }

    const isUnknown = result.status === 'OUTCOME_UNKNOWN';
    const recordedOp = this.bookingLifecycle.recordExecutionOutcome(executingOp, {
      status: isUnknown ? 'OUTCOME_UNKNOWN' : 'FAILED',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: result.status,
      message: result.message,
      recordedAtIso: now.toISOString(),
    });

    return {
      phase: 'FAILED',
      validatedState: {
        ...state.validatedState,
        bookingOperation: recordedOp,
        pendingOperation: null,
        responseMessage: result.message,
      },
      error: {
        code: result.status,
        message: result.message,
        recoverable: result.status === 'INFRASTRUCTURE_FAILURE' || isUnknown,
      },
    };
  }

  private async checkAvailabilityNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey) ?? {};
    const turnInput = this.getTurnInput(config);
    const trustedContext = this.getTrustedContext(config);
    this.transientByExecution.delete(execKey);

    if (!this.toolBoundary || !trustedContext) {
      return {
        phase: 'FAILED',
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message:
            'Trusted execution context or tool boundary is unavailable for availability lookup.',
          recoverable: false,
        },
      };
    }

    const clientRef = artifacts.resolvedClientRef ?? state.validatedState.clientRef ?? null;
    const professionalRef =
      artifacts.resolvedProfessionalRef ?? state.validatedState.professionalRef ?? null;
    const norm = artifacts.normalization;

    if (!professionalRef?.id) {
      const pref = norm
        ? {
            mode: norm.professionalPreference.mode,
            requestedRole: norm.professionalPreference.requestedRole,
          }
        : resolveEffectiveProfessionalPreference(state);
      const prefClarification = this.buildPreferenceClarification(pref);
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef: null,
          ...(pref.mode !== 'UNSPECIFIED' ? { professionalPreference: pref } : {}),
          clarification: prefClarification ?? {
            field: 'assignedProfessional',
            prompt: 'Which kinesiology professional should I check availability for?',
            candidateOptions: [],
          },
          availabilityResult: null,
        },
        error: null,
      };
    }

    const serviceType =
      norm?.serviceType.status === 'VALID' ? norm.serviceType.normalizedValue : null;
    if (!serviceType) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          clarification: {
            field: 'serviceType',
            prompt:
              'Which kinesiology service type should I check availability for (EVALUATION, TREATMENT, or FOLLOW_UP)?',
            candidateOptions: [],
          },
          availabilityResult: null,
        },
        error: null,
      };
    }

    const requestedDateIso =
      norm?.requestedDateIso.status === 'VALID' ? norm.requestedDateIso.normalizedValue : null;
    if (!requestedDateIso) {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          clarification: {
            field: 'requestedDate',
            prompt: 'Which date would you like me to check availability for?',
            candidateOptions: [],
          },
          availabilityResult: null,
        },
        error: null,
      };
    }

    const facilityTimeZone = norm?.facilityTimeZone ?? turnInput.facilityTimeZone?.trim();
    if (!facilityTimeZone || !this.isValidTimeZone(facilityTimeZone)) {
      return {
        phase: 'FAILED',
        error: {
          code: 'UNSUPPORTED_CONFIG',
          message: 'A valid facility IANA timezone is required to check availability.',
          recoverable: false,
        },
      };
    }

    const preferredTime24h =
      artifacts.availabilityTimePref?.kind === 'EXACT_TIME'
        ? artifacts.availabilityTimePref.preferredTime24h
        : norm?.requestedTime24h.status === 'VALID' && norm.requestedTime24h.normalizedValue
          ? norm.requestedTime24h.normalizedValue
          : undefined;
    const operatingHours =
      artifacts.availabilityTimePref?.kind === 'WINDOW'
        ? artifacts.availabilityTimePref.operatingHours
        : undefined;

    const querySignature = JSON.stringify({
      therapistId: professionalRef.id,
      clientId: clientRef?.id ?? null,
      requestedDateIso,
      facilityTimeZone,
      serviceType,
      preferredTime24h: preferredTime24h ?? null,
      operatingHours: operatingHours ?? null,
    });

    const toolResult = await this.toolBoundary.invoke<AvailabilityCheckResult>({
      toolName: 'check_appointment_availability',
      rawArguments: {
        therapistId: professionalRef.id,
        requestedDateIso,
        facilityTimeZone,
        serviceType,
        ...(clientRef?.id ? { clientId: clientRef.id } : {}),
        ...(preferredTime24h ? { preferredTime24h } : {}),
        ...(operatingHours ? { operatingHours } : {}),
      },
      trustedContext,
    });

    if (!toolResult.ok) {
      return {
        phase: 'FAILED',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          availabilityResult: null,
          availabilityQuerySignature: null,
          responseMessage: this.availabilityPresenter.formatFailure(
            toolResult.errorCode,
            toolResult.message,
          ),
        },
        error: {
          code: toolResult.errorCode,
          message: toolResult.message,
          recoverable: toolResult.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const availability = toolResult.data;
    if (availability.status === 'AVAILABLE' || availability.status === 'NO_SLOTS') {
      const responseMessage = this.availabilityPresenter.formatResult(availability, {
        professionalLabel: professionalRef.displayLabel,
        clientLabel: clientRef?.displayLabel ?? null,
        requestedDateIso,
      });
      return {
        phase: 'COMPLETED',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          clarification: null,
          availabilityResult: availability,
          availabilityQuerySignature: querySignature,
          responseMessage,
        },
        error: null,
      };
    }

    if (availability.status === 'UNAUTHORIZED') {
      return {
        phase: 'FAILED',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          availabilityResult: null,
          availabilityQuerySignature: null,
          responseMessage: this.availabilityPresenter.formatFailure('UNAUTHORIZED'),
        },
        error: {
          code: 'TOOL_UNAUTHORIZED',
          message: availability.message,
          recoverable: false,
        },
      };
    }

    if (availability.status === 'INVALID_QUERY') {
      return {
        phase: 'NEEDS_CLARIFICATION',
        validatedState: {
          ...state.validatedState,
          clientRef,
          professionalRef,
          clarification: {
            field: 'availabilityQuery',
            prompt: availability.message,
            candidateOptions: [],
          },
          availabilityResult: null,
          availabilityQuerySignature: null,
          responseMessage: this.availabilityPresenter.formatFailure(
            'INVALID_QUERY',
            availability.message,
          ),
        },
        error: null,
      };
    }

    const errorCode =
      availability.status === 'UNSUPPORTED_CONFIG'
        ? 'UNSUPPORTED_CONFIG'
        : 'AVAILABILITY_CHECK_FAILED';
    return {
      phase: 'FAILED',
      validatedState: {
        ...state.validatedState,
        clientRef,
        professionalRef,
        availabilityResult: null,
        availabilityQuerySignature: null,
        responseMessage: this.availabilityPresenter.formatFailure(
          availability.status,
          availability.message,
        ),
      },
      error: {
        code: errorCode,
        message: availability.message,
        recoverable: availability.status === 'OPERATIONAL_FAILURE',
      },
    };
  }

  private async executeRescheduleNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const trustedContext = this.getTrustedContext(config);
    const turnInput = this.getTurnInput(config);
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const pending = state.validatedState.rescheduleOperation;

    if (!this.toolBoundary || !trustedContext || !pending) {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: 'Cannot execute rescheduling without a confirmed pending operation.',
          recoverable: false,
        },
      };
    }

    if (pending.status !== 'CONFIRMED' && pending.status !== 'OUTCOME_UNKNOWN') {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: `Cannot execute reschedule operation in status '${pending.status}'.`,
          recoverable: false,
        },
      };
    }

    const toolRes = await this.toolBoundary.invoke<RescheduleExecutionResult>({
      toolName: 'reschedule_appointment',
      rawArguments: { operation: pending },
      trustedContext,
      governance: { readOnlyOnly: false },
    });

    if (!toolRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: toolRes.errorCode,
          message: toolRes.message,
          recoverable: toolRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const result = toolRes.data;
    if (result.status === 'RESCHEDULED' || result.status === 'ALREADY_COMPLETED') {
      const msg =
        result.status === 'ALREADY_COMPLETED'
          ? `Esta reprogramación ya había sido registrada (Cita ID: ${result.appointmentId}).`
          : `¡Cita reprogramada exitosamente! (ID: ${result.appointmentId}, nueva versión: ${result.appointmentVersion ?? 'actualizada'}).`;
      return {
        phase: 'COMPLETED',
        validatedState: {
          ...state.validatedState,
          rescheduleOperation: {
            ...pending,
            status: 'SUCCEEDED',
            executionResult: {
              status: 'SUCCEEDED',
              appointmentId: result.appointmentId,
              appointmentVersion: result.appointmentVersion,
              appointmentStatus: 'RESCHEDULED',
              errorCode: null,
              message: msg,
              recordedAtIso: now.toISOString(),
            },
          },
          pendingOperation: null,
          clarification: null,
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (result.status === 'OUTCOME_UNKNOWN') {
      const msg =
        'No pude confirmar si la reprogramación se completó en el sistema. Por favor verifica la agenda antes de reintentar.';
      return {
        phase: 'INTERRUPTED',
        validatedState: {
          ...state.validatedState,
          rescheduleOperation: {
            ...pending,
            status: 'OUTCOME_UNKNOWN',
            executionResult: {
              status: 'OUTCOME_UNKNOWN',
              appointmentId: result.appointmentId,
              appointmentVersion: null,
              appointmentStatus: null,
              errorCode: result.errorCode ?? 'OUTCOME_UNKNOWN',
              message: msg,
              recordedAtIso: now.toISOString(),
            },
          },
          responseMessage: msg,
        },
        error: {
          code: 'OUTCOME_UNKNOWN',
          message: msg,
          recoverable: true,
        },
      };
    }

    return {
      phase: 'NEEDS_CLARIFICATION',
      validatedState: {
        ...state.validatedState,
        rescheduleOperation: {
          ...pending,
          status: result.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED',
          executionResult: {
            status: 'FAILED',
            appointmentId: result.appointmentId,
            appointmentVersion: null,
            appointmentStatus: null,
            errorCode: result.errorCode ?? result.status,
            message: result.message,
            recordedAtIso: now.toISOString(),
          },
        },
        pendingOperation: null,
        clarification: { field: 'requestedTime', prompt: result.message, candidateOptions: [] },
        responseMessage: result.message,
      },
      error: null,
    };
  }

  private async executeCancelNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Promise<Partial<SchedulingAgentState>> {
    const trustedContext = this.getTrustedContext(config);
    const turnInput = this.getTurnInput(config);
    const now = turnInput.referenceInstantIso
      ? new Date(turnInput.referenceInstantIso)
      : new Date();
    const pending = state.validatedState.cancelOperation;

    if (!this.toolBoundary || !trustedContext || !pending) {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: 'Cannot execute cancellation without a confirmed pending operation.',
          recoverable: false,
        },
      };
    }

    if (pending.status !== 'CONFIRMED' && pending.status !== 'OUTCOME_UNKNOWN') {
      return {
        phase: 'FAILED',
        error: {
          code: 'INVALID_OPERATION_STATE',
          message: `Cannot execute cancel operation in status '${pending.status}'.`,
          recoverable: false,
        },
      };
    }

    const toolRes = await this.toolBoundary.invoke<CancelExecutionResult>({
      toolName: 'cancel_appointment',
      rawArguments: { operation: pending },
      trustedContext,
      governance: { readOnlyOnly: false },
    });

    if (!toolRes.ok) {
      return {
        phase: 'FAILED',
        error: {
          code: toolRes.errorCode,
          message: toolRes.message,
          recoverable: toolRes.errorCode !== 'TOOL_UNAUTHORIZED',
        },
      };
    }

    const result = toolRes.data;
    if (result.status === 'CANCELLED' || result.status === 'ALREADY_COMPLETED') {
      const msg =
        result.status === 'ALREADY_COMPLETED'
          ? `Esta cancelación ya había sido registrada (Cita ID: ${result.appointmentId}).`
          : `¡Cita cancelada exitosamente! (ID: ${result.appointmentId}).`;
      return {
        phase: 'COMPLETED',
        validatedState: {
          ...state.validatedState,
          cancelOperation: {
            ...pending,
            status: 'SUCCEEDED',
            executionResult: {
              status: 'SUCCEEDED',
              appointmentId: result.appointmentId,
              appointmentVersion: result.appointmentVersion,
              appointmentStatus: 'CANCELLED',
              errorCode: null,
              message: msg,
              recordedAtIso: now.toISOString(),
            },
          },
          pendingOperation: null,
          clarification: null,
          responseMessage: msg,
        },
        error: null,
      };
    }

    if (result.status === 'OUTCOME_UNKNOWN') {
      const msg =
        'No pude confirmar si la cancelación se completó en el sistema. Por favor verifica la agenda antes de reintentar.';
      return {
        phase: 'INTERRUPTED',
        validatedState: {
          ...state.validatedState,
          cancelOperation: {
            ...pending,
            status: 'OUTCOME_UNKNOWN',
            executionResult: {
              status: 'OUTCOME_UNKNOWN',
              appointmentId: result.appointmentId,
              appointmentVersion: null,
              appointmentStatus: null,
              errorCode: result.errorCode ?? 'OUTCOME_UNKNOWN',
              message: msg,
              recordedAtIso: now.toISOString(),
            },
          },
          responseMessage: msg,
        },
        error: {
          code: 'OUTCOME_UNKNOWN',
          message: msg,
          recoverable: true,
        },
      };
    }

    return {
      phase: 'NEEDS_CLARIFICATION',
      validatedState: {
        ...state.validatedState,
        cancelOperation: {
          ...pending,
          status: result.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED',
          executionResult: {
            status: 'FAILED',
            appointmentId: result.appointmentId,
            appointmentVersion: null,
            appointmentStatus: null,
            errorCode: result.errorCode ?? result.status,
            message: result.message,
            recordedAtIso: now.toISOString(),
          },
        },
        pendingOperation: null,
        clarification: { field: 'appointmentRef', prompt: result.message, candidateOptions: [] },
        responseMessage: result.message,
      },
      error: null,
    };
  }

  private requestClarificationNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Partial<SchedulingAgentState> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey);
    this.transientByExecution.delete(execKey);

    if (state.error?.recoverable && state.error.code === 'CONFLICTING_CONFIRMATION_INPUT') {
      return {
        phase: 'AWAITING_CONFIRMATION',
      };
    }
    if (
      state.error?.recoverable &&
      (state.error.code === 'INVALID_CANDIDATE_SELECTION' ||
        state.error.code === 'INVALID_SLOT_SELECTION' ||
        state.error.code === 'AMBIGUOUS_PENDING_OPERATION')
    ) {
      return {
        phase: 'NEEDS_CLARIFICATION',
      };
    }

    if (
      !state.error &&
      state.phase === 'NEEDS_CLARIFICATION' &&
      (state.validatedState.clarification?.field === 'requestedSlot' ||
        state.validatedState.clarification?.field === 'requestedDate')
    ) {
      return {
        phase: 'NEEDS_CLARIFICATION',
      };
    }

    if (
      state.error?.recoverable &&
      (state.error.code === 'EXTRACTION_TIMEOUT' ||
        state.error.code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED' ||
        state.error.code === 'EXTRACTION_MALFORMED_OUTPUT')
    ) {
      const existingClarification = state.validatedState.clarification;
      const retryPrompt =
        state.error.code === 'EXTRACTION_TIMEOUT'
          ? 'No pude interpretar tu respuesta a tiempo. Por favor intenta indicarme los datos nuevamente.'
          : 'No pude interpretar con claridad los datos de tu solicitud. Por favor indícalos nuevamente.';
      return {
        phase: 'NEEDS_CLARIFICATION',
        error: null,
        validatedState: {
          ...state.validatedState,
          clarification: {
            field: existingClarification?.field ?? 'general',
            prompt: existingClarification?.prompt
              ? `${retryPrompt} ${existingClarification.prompt}`
              : retryPrompt,
            candidateOptions: existingClarification?.candidateOptions ?? [],
          },
        },
      };
    }

    const prefFromNorm = artifacts?.normalization?.professionalPreference;
    const prefClarification =
      prefFromNorm &&
      (prefFromNorm.mode === 'ROLE_PREFERENCE' || prefFromNorm.mode === 'NO_PREFERENCE') &&
      artifacts?.normalization?.overallStatus === 'VALID'
        ? this.buildPreferenceClarification({
            mode: prefFromNorm.mode,
            requestedRole: prefFromNorm.requestedRole,
          })
        : null;

    const clarification =
      artifacts?.resolutionClarification ??
      prefClarification ??
      (artifacts?.normalization
        ? this.clarificationBuilder.build(artifacts.normalization)
        : {
            field: 'general',
            prompt: 'Could you clarify the details for this kinesiology appointment request?',
            candidateOptions: [],
          });

    return {
      phase: 'NEEDS_CLARIFICATION',
      validatedState: {
        ...state.validatedState,
        ...(artifacts?.resolvedClientRef !== undefined
          ? { clientRef: artifacts.resolvedClientRef }
          : {}),
        ...(artifacts?.resolvedProfessionalRef !== undefined
          ? { professionalRef: artifacts.resolvedProfessionalRef }
          : {}),
        clarification,
      },
    };
  }

  private markReadyNode(
    state: SchedulingAgentState,
    config: unknown,
  ): Partial<SchedulingAgentState> {
    const execKey = this.getExecutionKey(config);
    const artifacts = this.transientByExecution.get(execKey);
    this.transientByExecution.delete(execKey);
    const isBookingTransition = state.intent === 'CREATE_APPOINTMENT';
    return {
      phase: 'READY_FOR_ACTION',
      validatedState: {
        clientRef: artifacts?.resolvedClientRef ?? state.validatedState.clientRef ?? null,
        professionalRef:
          artifacts?.resolvedProfessionalRef ?? state.validatedState.professionalRef ?? null,
        appointmentRef: null,
        requestedSlot: null,
        clarification: null,
        pendingOperation: null,
        ...(isBookingTransition
          ? {
              availabilityResult: null,
              availabilityQuerySignature: null,
              responseMessage:
                'La solicitud está lista para revalidar la disponibilidad actual y confirmar los datos antes de crear la cita. Ningún horario ha sido reservado todavía.',
            }
          : {}),
      },
      error: null,
    };
  }

  private handleFailureNode(config: unknown): Partial<SchedulingAgentState> {
    const execKey = this.getExecutionKey(config);
    this.transientByExecution.delete(execKey);
    return {
      phase: 'FAILED',
    };
  }

  /**
   * Preserves previously extracted non-absent fields across clarification turns when
   * the intent remains consistent, while allowing explicit user corrections in the
   * latest extraction to overwrite stale values.
   */
  private mergeExtractionWithPriorState(
    priorState: SchedulingAgentState,
    latest: SchedulingExtractionResult,
  ): SchedulingExtractionResult {
    const latestIntent = latest.intentClassification.intent;
    const priorIntent = priorState.intent;
    const isAvailabilityFollowUp =
      priorIntent === 'CHECK_AVAILABILITY' &&
      (latestIntent === 'CHECK_AVAILABILITY' ||
        latestIntent === 'UNKNOWN' ||
        latestIntent === 'CREATE_APPOINTMENT');
    const shouldPreservePrior =
      (priorIntent !== 'UNKNOWN' &&
        (latestIntent === priorIntent || latestIntent === 'UNKNOWN') &&
        priorState.phase !== 'INITIALIZING' &&
        priorState.phase !== 'COMPLETED') ||
      isAvailabilityFollowUp;

    if (!shouldPreservePrior) {
      return latest;
    }

    const effectiveIntent: SchedulingIntent =
      latestIntent === 'UNKNOWN' ? priorIntent : latestIntent;
    const priorRaw: UntrustedSchedulingExtraction = priorState.untrustedExtraction;
    const preservedServiceType = this.parseServiceTypeEnum(priorRaw.rawServiceTypeText);

    return {
      ...latest,
      intentClassification: {
        ...latest.intentClassification,
        intent: effectiveIntent,
        isClear: latestIntent === 'UNKNOWN' ? true : latest.intentClassification.isClear,
      },
      entities: {
        beneficiary:
          latest.entities.beneficiary.status === 'ABSENT' && priorRaw.rawClientQuery
            ? {
                rawMention: priorRaw.rawClientQuery,
                normalizedName: priorRaw.rawClientQuery,
                status: 'PRESENT',
                ambiguityNote: null,
              }
            : latest.entities.beneficiary,
        assignedProfessional:
          latest.entities.assignedProfessional.status === 'ABSENT' &&
          priorRaw.rawProfessionalQuery &&
          (!latest.entities.professionalPreference ||
            latest.entities.professionalPreference.mode === 'UNSPECIFIED')
            ? {
                rawMention: priorRaw.rawProfessionalQuery,
                normalizedName: priorRaw.rawProfessionalQuery,
                status: 'PRESENT',
                ambiguityNote: null,
              }
            : latest.entities.assignedProfessional,
        ...(latest.entities.professionalPreference &&
        latest.entities.professionalPreference.mode !== 'UNSPECIFIED'
          ? { professionalPreference: latest.entities.professionalPreference }
          : latest.entities.assignedProfessional.status === 'ABSENT' &&
              priorRaw.professionalPreference &&
              priorRaw.professionalPreference.mode !== 'UNSPECIFIED'
            ? {
                professionalPreference: {
                  mode: priorRaw.professionalPreference.mode,
                  requestedRole: priorRaw.professionalPreference.requestedRole,
                  rawMention: priorRaw.professionalPreference.rawMention,
                  ambiguityNote: null,
                },
              }
            : {}),
        requestedDate:
          latest.entities.requestedDate.status === 'ABSENT' && priorRaw.rawDateText
            ? {
                rawMention: priorRaw.rawDateText,
                normalizedIsoDate: null,
                status: 'PRESENT',
                ambiguityNote: null,
              }
            : latest.entities.requestedDate,
        requestedTime:
          latest.entities.requestedTime.status === 'ABSENT' && priorRaw.rawTimeText
            ? {
                rawMention: priorRaw.rawTimeText,
                normalizedTime24h: null,
                status: 'PRESENT',
                ambiguityNote: null,
              }
            : latest.entities.requestedTime,
        appointmentReference: latest.entities.appointmentReference,
        serviceType:
          latest.entities.serviceType.status === 'ABSENT' && priorRaw.rawServiceTypeText
            ? {
                rawMention: priorRaw.rawServiceTypeText,
                normalizedType: preservedServiceType,
                status: 'PRESENT',
                ambiguityNote: null,
              }
            : latest.entities.serviceType,
        reason:
          latest.entities.reason.status === 'ABSENT' && priorRaw.rawReasonText
            ? {
                rawMention: priorRaw.rawReasonText,
                status: 'PRESENT',
              }
            : latest.entities.reason,
      },
    };
  }

  private reconstructExtractionFromState(state: SchedulingAgentState): SchedulingExtractionResult {
    const base = createEmptySchedulingExtractionResult(state.intent);
    const raw = state.untrustedExtraction;
    return {
      ...base,
      intentClassification: {
        intent: state.intent,
        isClear: state.intent !== 'UNKNOWN',
        ambiguityReason: null,
      },
      entities: {
        ...base.entities,
        beneficiary: raw.rawClientQuery
          ? {
              rawMention: raw.rawClientQuery,
              normalizedName: raw.rawClientQuery,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.beneficiary,
        assignedProfessional: raw.rawProfessionalQuery
          ? {
              rawMention: raw.rawProfessionalQuery,
              normalizedName: raw.rawProfessionalQuery,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.assignedProfessional,
        ...(raw.professionalPreference
          ? {
              professionalPreference: {
                mode: raw.professionalPreference.mode,
                requestedRole: raw.professionalPreference.requestedRole,
                rawMention: raw.professionalPreference.rawMention,
                ambiguityNote: null,
              },
            }
          : {}),
        requestedDate: raw.rawDateText
          ? {
              rawMention: raw.rawDateText,
              normalizedIsoDate: null,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.requestedDate,
        requestedTime: raw.rawTimeText
          ? {
              rawMention: raw.rawTimeText,
              normalizedTime24h: null,
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.requestedTime,
        serviceType: raw.rawServiceTypeText
          ? {
              rawMention: raw.rawServiceTypeText,
              normalizedType: this.parseServiceTypeEnum(raw.rawServiceTypeText),
              status: 'PRESENT',
              ambiguityNote: null,
            }
          : base.entities.serviceType,
      },
    };
  }

  private recomputeOverallStatus(
    intent: SchedulingIntent,
    issues: SchedulingNormalizationResult['issues'],
  ): NormalizationOverallStatus {
    if (intent === 'UNKNOWN') {
      return 'UNSUPPORTED';
    }
    if (issues.some((i) => i.status === 'INVALID')) {
      return 'INVALID';
    }
    if (issues.some((i) => i.status === 'UNSUPPORTED')) {
      return 'UNSUPPORTED';
    }
    if (issues.some((i) => i.status === 'AMBIGUOUS')) {
      return 'AMBIGUOUS';
    }
    if (issues.some((i) => i.status === 'ABSENT')) {
      return 'INCOMPLETE';
    }
    return 'VALID';
  }

  private parseServiceTypeEnum(raw: string | null): AppointmentTypeEnum | null {
    if (!raw) {
      return null;
    }
    const upper = raw.trim().toUpperCase();
    if ((Object.values(AppointmentTypeEnum) as string[]).includes(upper)) {
      return upper as AppointmentTypeEnum;
    }
    if (/eval|evaluaci[oó]n|valoraci[oó]n/i.test(raw)) {
      return AppointmentTypeEnum.EVALUATION;
    }
    if (/follow|seguimiento|control/i.test(raw)) {
      return AppointmentTypeEnum.FOLLOW_UP;
    }
    if (/treat|tratamiento|sesi[oó]n|kine/i.test(raw)) {
      return AppointmentTypeEnum.TREATMENT;
    }
    return null;
  }

  private buildPreferenceClarification(
    pref: ValidatedProfessionalPreference,
  ): SchedulingClarificationPrompt | null {
    if (pref.mode === 'ROLE_PREFERENCE') {
      const roleLabel = pref.requestedRole === 'TRAINER' ? 'trainer' : 'therapist';
      return {
        field: 'assignedProfessional',
        prompt: `I noted your preference for a ${roleLabel}, but automatic selection by role is not yet enabled. Please provide the name of a specific professional.`,
        candidateOptions: [],
      };
    }
    if (pref.mode === 'NO_PREFERENCE') {
      return {
        field: 'assignedProfessional',
        prompt:
          'I noted that you have no professional preference, but automatic selection across available professionals is not yet enabled. Please provide the name of a specific professional.',
        candidateOptions: [],
      };
    }
    return null;
  }

  private isValidTimeZone(tz: string): boolean {
    if (!tz || tz.trim().length === 0) {
      return false;
    }
    try {
      Intl.DateTimeFormat('en-CA', { timeZone: tz.trim() });
      return true;
    } catch {
      return false;
    }
  }

  private formatIsoDateInTimeZone(instant: Date, timeZone: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(instant);
    const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const month = parts.find((p) => p.type === 'month')?.value ?? '01';
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${year}-${month}-${day}`;
  }
}
