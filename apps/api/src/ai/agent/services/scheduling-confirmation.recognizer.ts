export type ConfirmationOperationType = 'BOOK' | 'RESCHEDULE' | 'CANCEL';

export type ConfirmationRecognitionKind =
  | 'CONFIRM_BOOKING'
  | 'CONFIRM_RESCHEDULE'
  | 'CONFIRM_CANCEL'
  | 'CONFIRM_GENERIC'
  | 'REJECT'
  | 'AMBIGUOUS_OR_CONDITIONAL'
  | 'ORDINARY_TEXT';

export interface ConfirmationRecognitionResult {
  readonly kind: ConfirmationRecognitionKind;
  readonly normalizedText: string;
  readonly targetOperationType: ConfirmationOperationType | null;
}

export type OperationConfirmationInterpretation =
  | { readonly decision: 'CONFIRM'; readonly recognition: ConfirmationRecognitionResult }
  | { readonly decision: 'REJECT'; readonly recognition: ConfirmationRecognitionResult }
  | {
      readonly decision: 'MISMATCHED_OPERATION_TYPE';
      readonly expectedOperationType: ConfirmationOperationType;
      readonly recognizedOperationType: ConfirmationOperationType;
      readonly recognition: ConfirmationRecognitionResult;
    }
  | { readonly decision: 'AMBIGUOUS'; readonly recognition: ConfirmationRecognitionResult }
  | { readonly decision: 'NONE'; readonly recognition: ConfirmationRecognitionResult };

const BOOKING_CONFIRMATION_PHRASES = new Set([
  'si confirmo la reserva',
  'confirmo la reserva',
  'si confirmo esta reserva',
  'confirmo esta reserva',
  'si confirmo la cita',
  'confirmo la cita',
  'confirmo esa cita',
  'si confirmo la reserva de la cita',
  'confirmo la reserva de la cita',
]);

const RESCHEDULE_CONFIRMATION_PHRASES = new Set([
  'si confirmo el cambio',
  'confirmo el cambio',
  'si confirmo este cambio',
  'confirmo este cambio',
  'si confirmo la reprogramacion',
  'confirmo la reprogramacion',
  'si confirmo el reagendamiento',
  'confirmo el reagendamiento',
]);

const CANCEL_CONFIRMATION_PHRASES = new Set([
  'si confirmo la cancelacion',
  'confirmo la cancelacion',
  'si confirmo esta cancelacion',
  'confirmo esta cancelacion',
  'si confirmo cancelar',
  'confirmo cancelar',
  'si confirmo cancelar la cita',
  'confirmo cancelar la cita',
]);

const GENERIC_CONFIRMATION_PHRASES = new Set([
  'si',
  'confirmar',
  'confirmo',
  'si confirma',
  'si confirmo',
  'adelante',
  'dale',
  'de acuerdo',
  'esta bien',
  'yes',
  'confirm',
  'confirmed',
  'yes confirm',
  'proceed',
  'go ahead',
  'ok',
]);

const REJECTION_PHRASES = new Set([
  'no',
  'no cancelar',
  'no gracias',
  'cancelar',
  'cancela',
  'rechazar',
  'rechazo',
  'rechazo la operacion',
  'mejor no',
  'no confirmes',
  'no confirmo',
  'no no confirmo',
  'no confirmo la reserva',
  'no no confirmo la reserva',
  'no confirmo el cambio',
  'no no confirmo el cambio',
  'no confirmo la cancelacion',
  'no no confirmo la cancelacion',
  'cancel',
  'reject',
  'no thanks',
]);

const QUESTION_MARKERS = /[?¿]/;
const QUOTE_MARKERS = /["'«»“”`]/;
const COLON_REPORTED_SPEECH = /:\s*\S/;
const HYPOTHETICAL_OR_REPORTED_PATTERN =
  /\b(tengo que decir|debo decir|tendria que decir|si digo|si dijera|si tuviera|decia|decía|dije|dijiste|dijera|hipotet|ejemplo|creeria|supongo|tal vez|quizas|podria|siempre y cuando)\b/;
const CONDITIONAL_OR_MODIFICATION_PATTERN =
  /\b(pero|aunque|sin embargo|antes|excepto|salvo|cambiar|cambia|cambies|cambiemos|modificar|modifica|prefiero|mejor|otro horario|otra hora|otro dia|otra fecha|otro profesional|otra persona)\b/;
const NEGATION_PATTERN = /\b(no|nunca|jamas|tampoco|ni)\b/;

/**
 * Deterministic natural-language confirmation phrase recognizer.
 *
 * Normalizes case, accents/diacritics, harmless punctuation, and whitespace,
 * while rejecting questions, quoted/reported/hypothetical statements, negations,
 * and conditional or material-change requests.
 */
export class SchedulingConfirmationRecognizer {
  public normalize(raw: string): string {
    return raw
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[!.,;¡]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  public recognize(raw: string): ConfirmationRecognitionResult {
    const trimmed = raw.trim();
    const normalized = this.normalize(trimmed);

    if (!normalized) {
      return { kind: 'ORDINARY_TEXT', normalizedText: '', targetOperationType: null };
    }

    // 1. Questions, quotes, reported speech, and hypotheticals must never confirm.
    if (
      QUESTION_MARKERS.test(trimmed) ||
      QUOTE_MARKERS.test(trimmed) ||
      COLON_REPORTED_SPEECH.test(trimmed) ||
      HYPOTHETICAL_OR_REPORTED_PATTERN.test(normalized)
    ) {
      return {
        kind: 'ORDINARY_TEXT',
        normalizedText: normalized,
        targetOperationType: null,
      };
    }

    // 2. Explicit rejection phrases take precedence before negation/conditional guards.
    if (REJECTION_PHRASES.has(normalized)) {
      return {
        kind: 'REJECT',
        normalizedText: normalized,
        targetOperationType: null,
      };
    }

    // 3. Conditional or material-change clauses (e.g. "Sí, pero antes quiero cambiar la hora").
    if (CONDITIONAL_OR_MODIFICATION_PATTERN.test(normalized)) {
      return {
        kind: 'AMBIGUOUS_OR_CONDITIONAL',
        normalizedText: normalized,
        targetOperationType: null,
      };
    }

    // 4. Negated confirmation statements (e.g. "No, no confirmo la reserva", "Nunca confirmo").
    if (NEGATION_PATTERN.test(normalized)) {
      return {
        kind: 'ORDINARY_TEXT',
        normalizedText: normalized,
        targetOperationType: null,
      };
    }

    // 5. Exact normalized phrase matching by operation type.
    if (BOOKING_CONFIRMATION_PHRASES.has(normalized)) {
      return {
        kind: 'CONFIRM_BOOKING',
        normalizedText: normalized,
        targetOperationType: 'BOOK',
      };
    }

    if (RESCHEDULE_CONFIRMATION_PHRASES.has(normalized)) {
      return {
        kind: 'CONFIRM_RESCHEDULE',
        normalizedText: normalized,
        targetOperationType: 'RESCHEDULE',
      };
    }

    if (CANCEL_CONFIRMATION_PHRASES.has(normalized)) {
      return {
        kind: 'CONFIRM_CANCEL',
        normalizedText: normalized,
        targetOperationType: 'CANCEL',
      };
    }

    if (GENERIC_CONFIRMATION_PHRASES.has(normalized)) {
      return {
        kind: 'CONFIRM_GENERIC',
        normalizedText: normalized,
        targetOperationType: null,
      };
    }

    return {
      kind: 'ORDINARY_TEXT',
      normalizedText: normalized,
      targetOperationType: null,
    };
  }

  public interpretForOperation(
    raw: string,
    expectedOperationType: ConfirmationOperationType,
  ): OperationConfirmationInterpretation {
    const recognition = this.recognize(raw);

    if (recognition.kind === 'REJECT') {
      return { decision: 'REJECT', recognition };
    }

    if (recognition.kind === 'AMBIGUOUS_OR_CONDITIONAL') {
      return { decision: 'AMBIGUOUS', recognition };
    }

    if (recognition.kind === 'ORDINARY_TEXT') {
      return { decision: 'NONE', recognition };
    }

    if (recognition.kind === 'CONFIRM_GENERIC') {
      return { decision: 'CONFIRM', recognition };
    }

    if (recognition.targetOperationType === expectedOperationType) {
      return { decision: 'CONFIRM', recognition };
    }

    return {
      decision: 'MISMATCHED_OPERATION_TYPE',
      expectedOperationType,
      recognizedOperationType: recognition.targetOperationType!,
      recognition,
    };
  }
}
