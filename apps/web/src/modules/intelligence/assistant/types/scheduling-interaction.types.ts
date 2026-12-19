/**
 * Versioned structured scheduling UI interaction contracts (AI-13.10.2).
 *
 * Guarantees:
 * - Discriminated union keyed by `kind` and `schemaVersion: 1`.
 * - Server-authoritative operation identities (`operationId`, `proposalHash`).
 * - Never inferred from natural-language assistant prose.
 */

export const SCHEDULING_UI_INTERACTION_SCHEMA_VERSION = 1 as const;

export type SchedulingOperationKind = 'BOOK' | 'RESCHEDULE' | 'CANCEL';

export interface SchedulingClarificationInteraction {
  readonly kind: 'SCHEDULING_CLARIFICATION';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly field: string;
  readonly prompt: string;
  readonly candidateOptions: readonly { readonly id: string; readonly label: string }[];
}

export interface IdentityDisambiguationInteraction {
  readonly kind: 'IDENTITY_DISAMBIGUATION';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly entityRole: 'CLIENT' | 'PROFESSIONAL';
  readonly candidates: readonly { readonly id: string; readonly label: string }[];
}

export interface AvailabilitySlotOption {
  readonly slotId: string;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly roomId: string;
  readonly label: string;
}

export interface AvailabilitySlotsInteraction {
  readonly kind: 'AVAILABILITY_SLOTS';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly therapistLabel: string;
  readonly dateIso: string;
  readonly facilityTimeZone: string;
  readonly slots: readonly AvailabilitySlotOption[];
  readonly notice: string;
}

export type ProposalConfirmationStatus =
  | 'AWAITING_CONFIRMATION'
  | 'EXECUTING'
  | 'CONFIRMED'
  | 'SUCCEEDED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'FAILED'
  | 'OUTCOME_UNKNOWN';

export interface ProposalConfirmationDetails {
  readonly beneficiaryLabel?: string;
  readonly professionalLabel?: string;
  readonly serviceLabel?: string;
  readonly facilityLabel?: string;
  readonly slotLabel?: string;
  readonly existingAppointmentLabel?: string;
  readonly proposedSlotLabel?: string;
  readonly cancellationReasonPrompt?: string;
}

export interface ProposalConfirmationInteraction {
  readonly kind: 'PROPOSAL_CONFIRMATION';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly operationType: SchedulingOperationKind;
  readonly operationId: string;
  readonly proposalHash: string;
  readonly expiresAtIso: string;
  readonly summary: string;
  readonly status: ProposalConfirmationStatus;
  readonly details?: ProposalConfirmationDetails;
}

export type SchedulingOperationOutcomeCode =
  'CREATED' | 'RESCHEDULED' | 'CANCELLED' | 'ALREADY_COMPLETED';

export interface OperationResultInteraction {
  readonly kind: 'OPERATION_RESULT';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly operationType: SchedulingOperationKind;
  readonly operationId: string;
  readonly outcome: SchedulingOperationOutcomeCode;
  readonly appointmentId: string;
  readonly summary: string;
}

export type SchedulingOperationErrorCode =
  | 'UNAUTHORIZED'
  | 'SLOT_CONFLICT'
  | 'STALE_APPOINTMENT_STATE'
  | 'EXPIRED'
  | 'OUTCOME_UNKNOWN'
  | 'VALIDATION_FAILED';

export interface OperationErrorInteraction {
  readonly kind: 'OPERATION_ERROR';
  readonly schemaVersion: typeof SCHEDULING_UI_INTERACTION_SCHEMA_VERSION;
  readonly operationType: SchedulingOperationKind;
  readonly operationId?: string;
  readonly errorCode: SchedulingOperationErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly reconcilable: boolean;
}

export type SchedulingUiInteractionDto =
  | SchedulingClarificationInteraction
  | IdentityDisambiguationInteraction
  | AvailabilitySlotsInteraction
  | ProposalConfirmationInteraction
  | OperationResultInteraction
  | OperationErrorInteraction;

export type SchedulingTurnActionMetadata =
  | {
      readonly actionType: 'SELECT_CANDIDATE';
      readonly entityRole: 'CLIENT' | 'PROFESSIONAL';
      readonly candidateId: string;
    }
  | {
      readonly actionType: 'SELECT_SLOT';
      readonly slotId: string;
      readonly startTimeIso: string;
      readonly endTimeIso: string;
      readonly roomId: string;
    }
  | {
      readonly actionType: 'CONFIRM_OPERATION' | 'REJECT_OPERATION';
      readonly operationId: string;
      readonly proposalHash: string;
    };
