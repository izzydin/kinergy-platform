import { Inject, Injectable, Optional } from '@nestjs/common';
import { classifyAiException } from '../../observability/ai-exception-classifier';
import { AI_RUN_TRACER_PORT, IAiRunTracerPort } from '../../observability/ai-run-tracer.port';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import type { SchedulingRoutingClassificationResult } from '../contracts/scheduling-routing.contract';
import type { SchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import {
  getRemainingSchedulingBudgetMs,
  isSchedulingCallerCancelled,
  type SchedulingTurnBudget,
} from '../contracts/scheduling-turn-budget';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import {
  type ISchedulingIntentExtractorPort,
  SCHEDULING_EXTRACTION_PORT,
  type SchedulingExtractionOutcome,
} from '../ports/scheduling-extraction.port';
import { SchedulingConfirmationRecognizer } from './scheduling-confirmation.recognizer';
import { SchedulingSlotSelectionResolver } from './scheduling-slot-selection.resolver';

export interface ClassifyRoutingTurnInput {
  readonly currentMessage: string;
  readonly recentContext?: ReadonlyArray<{
    readonly role: 'user' | 'assistant';
    readonly content: string;
  }>;
  readonly referenceDateIso?: string;
  readonly hasActiveWorkflow: boolean;
  readonly activePhase?: string | null;
  readonly correlationId?: string;
  readonly executionId?: string;
  readonly signal?: AbortSignal;
  readonly turnBudget?: SchedulingTurnBudget;
}

const COMPOUND_CLINICAL_QUESTION_PATTERN =
  /\b(y tambien|tambien quiero|ademas quiero|tambien saber|ademas saber)\b.*\b(ejercicios?|dolor|contractura|fisioterapia|movilidad|lesion|sintomas?|tratamiento)\b/i;

const CLINICAL_INFO_QUESTION_PATTERN =
  /\b(que es|cuales son|por que|como funciona|explicame|beneficios de|ejercicios? (para|ayudan|puedo)|fortalecer|cuanto dura|duracion de|cuanto cuesta|precio de|como me preparo)\b/i;

const INFORMATIONAL_POLICY_OR_PREP_PATTERN =
  /\b(que debo llevar|que necesito llevar|que hay que llevar|que ropa|zapatillas|a que hora (debo |tengo que )?llegar|cuanto antes (debo )?llegar|primera sesion|antes de (mi|la) primera sesion|requisitos? para|politica de|reglas? de|condiciones? de|normas? de|con cuanta anticipacion|cuanto tiempo antes|cuantas horas antes|plazo (?:minimo )?para (?:cancelar|reprogramar)|para que no me descuenten|sin penalizacion|como puedo (reprogramar|cancelar)|como funciona (la |el )?(cancelacion|reprogramacion)|se pierde la sesion|tolerancia de atraso|diferencia entre|que servicios? (ofrece|tienen|hay)|horarios? de atencion|en que consiste)\b/i;

const EXPLICIT_MUTATION_INTENT_PATTERN =
  /(?:\b(?:quiero|necesito|deseo|quisiera|voy a|podria|(?<!como\s)puedo)\s+(?:agendar|reservar|sacar|programar|reprogramar|mover|cambiar|cancelar)\s+(?:una|un|mi|la|el|su)?\s*(?:cita|sesion|turno|reserva|evaluacion|hora)\b|\b(?:cancela|reprograma|agenda|reserva|cambia|mueve)\s+(?:mi|la|una|el|su)?\s*(?:proxima\s+)?(?:cita|sesion|turno|reserva)\b|\b(?:tienen|hay)\s+(?:disponibilidad|horarios?\s+disponibles?)\b|\bhorarios?\s+disponibles?\b)/i;

const SCHEDULING_KEYWORD_PATTERN =
  /\b(cita|citas|turno|turnos|reserva|reservar|agenda|agendar|reprogramar|mover|cambiar|cancelar|horario|horarios|disponibilidad)\b/i;

const ACTIVE_FOLLOWUP_PHASES = new Set([
  'NEEDS_CLARIFICATION',
  'AWAITING_CONFIRMATION',
  'AWAITING_CANDIDATE_SELECTION',
  'AWAITING_SLOT_SELECTION',
  'INTERRUPTED',
  'COMPLETED',
]);

/**
 * Classifies natural-language turns into SCHEDULING, NON_SCHEDULING, AMBIGUOUS, or UNKNOWN
 * by reusing AI-13.3 ISchedulingIntentExtractorPort and active workflow context (R2.2).
 *
 * Never authorizes mutations or selects privileged execution context.
 */
@Injectable()
export class SchedulingRoutingClassifierService {
  private readonly confirmationRecognizer = new SchedulingConfirmationRecognizer();
  private readonly slotSelectionResolver = new SchedulingSlotSelectionResolver();

  constructor(
    @Optional()
    @Inject(SCHEDULING_EXTRACTION_PORT)
    private readonly extractor?: ISchedulingIntentExtractorPort,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  public async classifyTurn(
    input: ClassifyRoutingTurnInput,
  ): Promise<SchedulingRoutingClassificationResult> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.classifyTurnCore(input);
    }

    return this.runTracer.runInSpan(
      {
        name: SCHEDULING_TRACE_OPERATIONS.CLASSIFY,
        runType: 'chain',
        metadata: {
          service: 'kinergy-api',
          environment: process.env.NODE_ENV ?? 'development',
          subsystem: 'scheduling',
          operation: SCHEDULING_TRACE_OPERATIONS.CLASSIFY,
          has_active_workflow: input.hasActiveWorkflow,
          ...(input.activePhase ? { active_phase: input.activePhase } : {}),
          ...(input.correlationId ? { correlation_id: input.correlationId } : {}),
          ...(input.executionId ? { execution_id: input.executionId } : {}),
        },
        tags: ['subsystem:scheduling', `op:${SCHEDULING_TRACE_OPERATIONS.CLASSIFY}`],
      },
      async (run) => {
        const spanStart = performance.now();
        try {
          const res = await this.classifyTurnCore(input);
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const status = res.errorCode ? 'FAILED' : 'SUCCESS';
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.CLASSIFY,
            status,
            outcome: status,
            routing_category: res.category,
            intent: res.intent,
            routing_source: res.source,
            is_clear: res.isClear,
            needs_clarification: res.needsClarification,
            has_active_workflow: input.hasActiveWorkflow,
            ...(res.errorCode ? { error_code: res.errorCode } : {}),
            duration_ms: durationMs,
          });
          return res;
        } catch (err: unknown) {
          const durationMs = Math.round((performance.now() - spanStart) * 100) / 100;
          const classified = classifyAiException(err);
          run.setOutputs({
            operation: SCHEDULING_TRACE_OPERATIONS.CLASSIFY,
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

  private async classifyTurnCore(
    input: ClassifyRoutingTurnInput,
  ): Promise<SchedulingRoutingClassificationResult> {
    const trimmed = input.currentMessage.trim();
    if (!trimmed) {
      return {
        category: 'UNKNOWN',
        intent: 'UNKNOWN',
        source: 'EXTRACTOR_FALLBACK',
        isClear: false,
        needsClarification: false,
        ambiguityReason: 'Empty user message.',
        hasMixedClinicalSignal: false,
      };
    }

    // 1. In an active workflow, deterministic confirmation/rejection phrases route directly
    // to scheduling without needing an extra LLM extraction call.
    const normalizedInput = this.confirmationRecognizer.normalize(trimmed);
    if (input.hasActiveWorkflow && input.activePhase === 'AWAITING_CONFIRMATION') {
      const recognition = this.confirmationRecognizer.recognize(trimmed);
      if (
        recognition.kind === 'CONFIRM_BOOKING' ||
        recognition.kind === 'CONFIRM_RESCHEDULE' ||
        recognition.kind === 'CONFIRM_CANCEL' ||
        recognition.kind === 'CONFIRM_GENERIC' ||
        recognition.kind === 'REJECT'
      ) {
        return {
          category: 'SCHEDULING',
          intent: 'UNKNOWN',
          source: 'ACTIVE_WORKFLOW',
          isClear: true,
          needsClarification: false,
          ambiguityReason: null,
          hasMixedClinicalSignal: false,
        };
      }
    }

    // 1b. In an active availability workflow, deterministic slot-selection utterances
    // route directly to scheduling without an extra LLM extraction call.
    if (
      input.hasActiveWorkflow &&
      (input.activePhase === 'COMPLETED' || input.activePhase === 'NEEDS_CLARIFICATION') &&
      !this.isDeterministicInformationalFallback(normalizedInput) &&
      this.slotSelectionResolver.looksLikeSlotSelection(trimmed)
    ) {
      return {
        category: 'SCHEDULING',
        intent: 'UNKNOWN',
        source: 'ACTIVE_WORKFLOW',
        isClear: true,
        needsClarification: false,
        ambiguityReason: null,
        hasMixedClinicalSignal: false,
      };
    }

    if (!this.extractor) {
      return {
        category: 'UNKNOWN',
        intent: 'UNKNOWN',
        source: 'EXTRACTOR_FALLBACK',
        isClear: false,
        needsClarification: false,
        ambiguityReason: 'Scheduling intent extractor is not configured.',
        hasMixedClinicalSignal: false,
        errorCode: 'EXTRACTION_PROVIDER_UNAVAILABLE',
        errorMessage: 'Scheduling intent extractor is not configured.',
      };
    }

    let outcome: SchedulingExtractionOutcome;
    try {
      const budget = input.turnBudget;
      if (budget && isSchedulingCallerCancelled(budget)) {
        throw new SchedulingExtractionException(
          'EXTRACTION_CANCELLED',
          'Scheduling extraction was cancelled before completion.',
        );
      }
      const remainingMs = budget ? getRemainingSchedulingBudgetMs(budget) : undefined;
      if (remainingMs !== undefined && remainingMs <= 0) {
        throw new SchedulingExtractionException(
          'EXTRACTION_TIMEOUT',
          'Scheduling extraction timed out waiting for the LLM provider.',
        );
      }
      outcome = await this.extractor.extract({
        currentMessage: trimmed,
        recentContext: input.recentContext,
        referenceDateIso: input.referenceDateIso ?? new Date().toISOString().slice(0, 10),
        correlationId: input.correlationId,
        executionId: input.executionId,
        timeoutMs: remainingMs,
        signal: budget ? budget.deadlineSignal : input.signal,
      });
    } catch (error: unknown) {
      if (this.isDeterministicInformationalFallback(normalizedInput)) {
        return {
          category: 'NON_SCHEDULING',
          intent: 'UNKNOWN',
          source: 'EXTRACTOR_FALLBACK',
          isClear: true,
          needsClarification: false,
          ambiguityReason: null,
          hasMixedClinicalSignal: false,
        };
      }

      const code =
        error instanceof SchedulingExtractionException ? error.code : 'EXTRACTION_PROVIDER_FAILED';
      const message =
        error instanceof Error ? error.message : 'Scheduling extraction failed unexpectedly.';

      if (
        input.hasActiveWorkflow &&
        input.activePhase !== null &&
        input.activePhase !== undefined &&
        ACTIVE_FOLLOWUP_PHASES.has(input.activePhase)
      ) {
        return {
          category: 'SCHEDULING',
          intent: 'UNKNOWN',
          source: 'ACTIVE_WORKFLOW',
          isClear: true,
          needsClarification: false,
          ambiguityReason: null,
          hasMixedClinicalSignal: false,
          extractionFailure: { code, message },
        };
      }

      return {
        category: 'UNKNOWN',
        intent: 'UNKNOWN',
        source: 'EXTRACTOR_FALLBACK',
        isClear: false,
        needsClarification: false,
        ambiguityReason: null,
        hasMixedClinicalSignal: false,
        errorCode: code,
        errorMessage: message,
      };
    }

    return this.mapExtractionToRouting(trimmed, outcome, input);
  }

  public mapExtractionToRouting(
    rawMessage: string,
    outcome: SchedulingExtractionOutcome,
    input: Pick<ClassifyRoutingTurnInput, 'hasActiveWorkflow' | 'activePhase'>,
  ): SchedulingRoutingClassificationResult {
    const extraction = outcome.extraction;
    const { intent, isClear, ambiguityReason } = extraction.intentClassification;
    const normalized = this.confirmationRecognizer.normalize(rawMessage);
    const hasCompoundClinical = COMPOUND_CLINICAL_QUESTION_PATTERN.test(normalized);
    const hasClinicalInfoSignal =
      CLINICAL_INFO_QUESTION_PATTERN.test(normalized) ||
      INFORMATIONAL_POLICY_OR_PREP_PATTERN.test(normalized);
    const hasSchedulingSignal = this.hasAnySchedulingEntity(extraction);

    // Active workflow: distinguish informational interruptions from follow-up/clarification.
    if (input.hasActiveWorkflow) {
      if (this.shouldRouteInformationalDuringActiveWorkflow(normalized, input.activePhase)) {
        return {
          category: 'NON_SCHEDULING',
          intent: 'UNKNOWN',
          source: 'EXTRACTOR_FALLBACK',
          isClear: true,
          needsClarification: false,
          ambiguityReason: null,
          hasMixedClinicalSignal: false,
          extractionOutcome: outcome,
        };
      }

      if (intent !== 'UNKNOWN') {
        if (!isClear && extraction.metadata.status === 'AMBIGUOUS') {
          return {
            category: 'AMBIGUOUS',
            intent,
            source: 'INTENT_EXTRACTOR',
            isClear: false,
            needsClarification: true,
            ambiguityReason:
              ambiguityReason ?? 'La intención de agendamiento requiere aclaración previa.',
            hasMixedClinicalSignal: hasCompoundClinical,
            extractionOutcome: outcome,
          };
        }
        return {
          category: 'SCHEDULING',
          intent,
          source: 'INTENT_EXTRACTOR',
          isClear,
          needsClarification: !isClear,
          ambiguityReason,
          hasMixedClinicalSignal: hasCompoundClinical,
          extractionOutcome: outcome,
        };
      }

      if (EXPLICIT_MUTATION_INTENT_PATTERN.test(normalized)) {
        return {
          category: 'AMBIGUOUS',
          intent: 'UNKNOWN',
          source: 'INTENT_EXTRACTOR',
          isClear: false,
          needsClarification: true,
          ambiguityReason:
            ambiguityReason ??
            'La solicitud parece referirse a una acción de agendamiento y requiere aclaración.',
          hasMixedClinicalSignal: false,
          extractionOutcome: outcome,
        };
      }

      if (hasClinicalInfoSignal && !hasSchedulingSignal) {
        return {
          category: 'NON_SCHEDULING',
          intent: 'UNKNOWN',
          source: 'INTENT_EXTRACTOR',
          isClear: true,
          needsClarification: false,
          ambiguityReason: null,
          hasMixedClinicalSignal: false,
          extractionOutcome: outcome,
        };
      }

      if (
        hasSchedulingSignal ||
        (input.activePhase !== null &&
          input.activePhase !== undefined &&
          ACTIVE_FOLLOWUP_PHASES.has(input.activePhase))
      ) {
        return {
          category: 'SCHEDULING',
          intent: 'UNKNOWN',
          source: 'ACTIVE_WORKFLOW',
          isClear,
          needsClarification: !isClear,
          ambiguityReason,
          hasMixedClinicalSignal: false,
          extractionOutcome: outcome,
        };
      }
    }

    // No active workflow: protect clinical/policy RAG & handle mixed/ambiguous safely.
    if (this.isDeterministicInformationalFallback(normalized)) {
      return {
        category: 'NON_SCHEDULING',
        intent: 'UNKNOWN',
        source: 'EXTRACTOR_FALLBACK',
        isClear: true,
        needsClarification: false,
        ambiguityReason: null,
        hasMixedClinicalSignal: false,
        extractionOutcome: outcome,
      };
    }

    if (intent !== 'UNKNOWN') {
      if (hasCompoundClinical) {
        return {
          category: 'AMBIGUOUS',
          intent,
          source: 'INTENT_EXTRACTOR',
          isClear: false,
          needsClarification: true,
          ambiguityReason:
            'El mensaje combina una solicitud de agendamiento y una consulta clínica. Por favor confirma qué parte deseas atender primero.',
          hasMixedClinicalSignal: true,
          extractionOutcome: outcome,
        };
      }

      if (!isClear && extraction.metadata.status === 'AMBIGUOUS') {
        return {
          category: 'AMBIGUOUS',
          intent,
          source: 'INTENT_EXTRACTOR',
          isClear: false,
          needsClarification: true,
          ambiguityReason:
            ambiguityReason ?? 'La intención de agendamiento requiere aclaración previa.',
          hasMixedClinicalSignal: false,
          extractionOutcome: outcome,
        };
      }

      return {
        category: 'SCHEDULING',
        intent,
        source: 'INTENT_EXTRACTOR',
        isClear,
        needsClarification: false,
        ambiguityReason,
        hasMixedClinicalSignal: false,
        extractionOutcome: outcome,
      };
    }

    // intent === 'UNKNOWN'
    if (hasClinicalInfoSignal) {
      return {
        category: 'NON_SCHEDULING',
        intent: 'UNKNOWN',
        source: 'INTENT_EXTRACTOR',
        isClear: true,
        needsClarification: false,
        ambiguityReason: null,
        hasMixedClinicalSignal: false,
        extractionOutcome: outcome,
      };
    }

    if (EXPLICIT_MUTATION_INTENT_PATTERN.test(normalized)) {
      return {
        category: 'AMBIGUOUS',
        intent: 'UNKNOWN',
        source: 'INTENT_EXTRACTOR',
        isClear: false,
        needsClarification: true,
        ambiguityReason:
          ambiguityReason ??
          'La solicitud parece referirse a una acción de agendamiento y requiere aclaración.',
        hasMixedClinicalSignal: false,
        extractionOutcome: outcome,
      };
    }

    if (!isClear && extraction.metadata.status === 'AMBIGUOUS') {
      return {
        category: 'AMBIGUOUS',
        intent: 'UNKNOWN',
        source: 'INTENT_EXTRACTOR',
        isClear: false,
        needsClarification: true,
        ambiguityReason: ambiguityReason ?? 'El mensaje es ambiguo.',
        hasMixedClinicalSignal: false,
        extractionOutcome: outcome,
      };
    }

    return {
      category: 'NON_SCHEDULING',
      intent: 'UNKNOWN',
      source: 'INTENT_EXTRACTOR',
      isClear,
      needsClarification: false,
      ambiguityReason,
      hasMixedClinicalSignal: false,
      extractionOutcome: outcome,
    };
  }

  private shouldRouteInformationalDuringActiveWorkflow(
    normalizedInput: string,
    activePhase?: string | null,
  ): boolean {
    if (activePhase === 'AWAITING_CONFIRMATION') {
      const recognition = this.confirmationRecognizer.recognize(normalizedInput);
      if (
        recognition.kind === 'CONFIRM_BOOKING' ||
        recognition.kind === 'CONFIRM_RESCHEDULE' ||
        recognition.kind === 'CONFIRM_CANCEL' ||
        recognition.kind === 'CONFIRM_GENERIC' ||
        recognition.kind === 'REJECT'
      ) {
        return false;
      }
    }
    return this.isDeterministicInformationalFallback(normalizedInput);
  }

  private isDeterministicInformationalFallback(normalizedInput: string): boolean {
    if (EXPLICIT_MUTATION_INTENT_PATTERN.test(normalizedInput)) {
      return false;
    }
    if (INFORMATIONAL_POLICY_OR_PREP_PATTERN.test(normalizedInput)) {
      return true;
    }
    return (
      CLINICAL_INFO_QUESTION_PATTERN.test(normalizedInput) &&
      !SCHEDULING_KEYWORD_PATTERN.test(normalizedInput)
    );
  }

  private hasAnySchedulingEntity(extraction: SchedulingExtractionResult): boolean {
    const e = extraction.entities;
    return (
      e.beneficiary.status !== 'ABSENT' ||
      e.assignedProfessional.status !== 'ABSENT' ||
      e.requestedDate.status !== 'ABSENT' ||
      e.requestedTime.status !== 'ABSENT' ||
      e.appointmentReference.status !== 'ABSENT' ||
      e.serviceType.status !== 'ABSENT'
    );
  }
}
