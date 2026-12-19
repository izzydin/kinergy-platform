import { Inject, Injectable, Optional } from '@nestjs/common';
import type { SchedulingRoutingClassificationResult } from '../contracts/scheduling-routing.contract';
import type { SchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import { SchedulingExtractionException } from '../errors/scheduling-extraction.exceptions';
import {
  type ISchedulingIntentExtractorPort,
  SCHEDULING_EXTRACTION_PORT,
  type SchedulingExtractionOutcome,
} from '../ports/scheduling-extraction.port';
import { SchedulingConfirmationRecognizer } from './scheduling-confirmation.recognizer';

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
}

const COMPOUND_CLINICAL_QUESTION_PATTERN =
  /\b(y tambien|tambien quiero|ademas quiero|tambien saber|ademas saber)\b.*\b(ejercicios?|dolor|contractura|fisioterapia|movilidad|lesion|sintomas?|tratamiento)\b/i;

const CLINICAL_INFO_QUESTION_PATTERN =
  /\b(que es|cuales son|por que|como funciona|explicame|beneficios de|ejercicios? (para|ayudan|puedo)|fortalecer|cuanto dura|duracion de|cuanto cuesta|precio de|como me preparo)\b/i;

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

  constructor(
    @Optional()
    @Inject(SCHEDULING_EXTRACTION_PORT)
    private readonly extractor?: ISchedulingIntentExtractorPort,
  ) {}

  public async classifyTurn(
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
      outcome = await this.extractor.extract({
        currentMessage: trimmed,
        recentContext: input.recentContext,
        referenceDateIso: input.referenceDateIso,
        correlationId: input.correlationId,
        executionId: input.executionId,
        signal: input.signal,
      });
    } catch (error: unknown) {
      const code =
        error instanceof SchedulingExtractionException ? error.code : 'EXTRACTION_PROVIDER_FAILED';
      const message =
        error instanceof Error ? error.message : 'Scheduling extraction failed unexpectedly.';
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
    const hasClinicalInfoSignal = CLINICAL_INFO_QUESTION_PATTERN.test(normalized);
    const hasSchedulingSignal = this.hasAnySchedulingEntity(extraction);

    // Active workflow: distinguish follow-up/clarification from unrelated clinical question.
    if (input.hasActiveWorkflow) {
      if (intent !== 'UNKNOWN') {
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

    // No active workflow: protect clinical RAG & handle mixed/ambiguous safely.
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
