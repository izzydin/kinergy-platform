import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import type { AvailabilityCheckResult } from '../contracts/scheduling-availability.contract';
import {
  type DiscoveredAppointmentSummary,
  discoveredAppointmentSummarySchema,
} from '../contracts/scheduling-appointment-discovery.contract';
import {
  type PendingBookingOperation,
  pendingBookingOperationSchema,
} from '../contracts/scheduling-booking-operation.contract';
import {
  type PendingCancelOperation,
  type PendingRescheduleOperation,
  pendingCancelOperationSchema,
  pendingRescheduleOperationSchema,
} from '../contracts/scheduling-modification-operation.contract';
import { SCHEDULING_INTENTS, type SchedulingIntent } from '../contracts/scheduling-intent.taxonomy';
import {
  PROFESSIONAL_PREFERENCE_MODES,
  PROFESSIONAL_PREFERENCE_ROLES,
  type ProfessionalPreferenceMode,
  type ProfessionalPreferenceRole,
  type SchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { checkAppointmentAvailabilityToolOutputSchema } from '../contracts/scheduling-tool.contract';

export const SCHEDULING_AGENT_STATE_VERSION = 1 as const;
export const SCHEDULING_AGENT_WORKFLOW_ID = 'kinergy.kinesiology.scheduling' as const;

export const SCHEDULING_WORKFLOW_PHASES = [
  'INITIALIZING',
  'GATHERING_INFO',
  'NEEDS_CLARIFICATION',
  'READY_FOR_ACTION',
  'AWAITING_CONFIRMATION',
  'COMPLETED',
  'INTERRUPTED',
  'FAILED',
] as const;

export type SchedulingWorkflowPhase = (typeof SCHEDULING_WORKFLOW_PHASES)[number];

export { SCHEDULING_INTENTS, type SchedulingIntent };

/**
 * Reference to Kynergy's canonical AiConversation persistence.
 * Never duplicates conversation message history inside LangGraph checkpoints.
 */
export interface SchedulingConversationRef {
  readonly conversationId: string;
  readonly lastTurnId: string | null;
  readonly lastUserMessageId: string | null;
}

export interface UntrustedProfessionalPreference {
  readonly mode: ProfessionalPreferenceMode;
  readonly requestedRole: ProfessionalPreferenceRole | null;
  readonly rawMention: string | null;
}

export interface ValidatedProfessionalPreference {
  readonly mode: ProfessionalPreferenceMode;
  readonly requestedRole: ProfessionalPreferenceRole | null;
}

/**
 * Untrusted conversational / LLM-extracted values.
 * Must never be treated as verified domain facts or authorization context.
 */
export interface UntrustedSchedulingExtraction {
  readonly rawClientQuery: string | null;
  readonly rawProfessionalQuery: string | null;
  readonly rawDateText: string | null;
  readonly rawTimeText: string | null;
  readonly rawServiceTypeText: string | null;
  readonly rawReasonText: string | null;
  readonly professionalPreference?: UntrustedProfessionalPreference | null;
}

export interface ValidatedEntityReference {
  readonly id: string;
  readonly displayLabel: string;
  readonly validatedAtIso: string;
}

export interface ValidatedAppointmentReference {
  readonly appointmentId: string;
  readonly expectedVersion: number;
  readonly validatedAtIso: string;
}

export interface ValidatedRequestedSlot {
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly serviceType: AppointmentTypeEnum | null;
  readonly roomId: string | null;
}

export interface SchedulingClarificationPrompt {
  readonly field: string;
  readonly prompt: string;
  readonly candidateOptions: readonly { readonly id: string; readonly label: string }[];
}

export interface SchedulingPendingOperation {
  readonly proposalHash: string;
  readonly operationType: 'BOOK' | 'RESCHEDULE' | 'CANCEL';
  readonly expiresAtIso: string;
}

/**
 * Backend-validated working state populated exclusively by controlled application capabilities.
 */
export interface ValidatedSchedulingWorkingState {
  readonly clientRef: ValidatedEntityReference | null;
  readonly professionalRef: ValidatedEntityReference | null;
  readonly appointmentRef: ValidatedAppointmentReference | null;
  readonly requestedSlot: ValidatedRequestedSlot | null;
  readonly clarification: SchedulingClarificationPrompt | null;
  readonly pendingOperation: SchedulingPendingOperation | null;
  readonly availabilityResult?: AvailabilityCheckResult | null;
  readonly availabilityQuerySignature?: string | null;
  readonly responseMessage?: string | null;
  readonly bookingOperation?: PendingBookingOperation | null;
  readonly discoveredAppointments?: readonly DiscoveredAppointmentSummary[] | null;
  readonly rescheduleOperation?: PendingRescheduleOperation | null;
  readonly cancelOperation?: PendingCancelOperation | null;
  readonly professionalPreference?: ValidatedProfessionalPreference | null;
}

export interface SchedulingExecutionMetadata {
  readonly stateSchemaVersion: typeof SCHEDULING_AGENT_STATE_VERSION;
  readonly workflowId: string;
  readonly correlationId: string | null;
  readonly updatedAtIso: string | null;
  readonly lastActorId?: string | null;
}

export interface SchedulingErrorState {
  readonly code: string;
  readonly message: string;
  readonly recoverable: boolean;
}

/**
 * Canonical typed state for the Kynergy kinesiology scheduling agent.
 *
 * Trust boundary:
 * - Trusted actor, tenant, facility, and permission context are NEVER stored here;
 *   they reside exclusively in RunnableConfig.configurable.trustedContext.
 * - Null represents an explicitly absent or cleared value.
 */
export interface SchedulingAgentState {
  readonly phase: SchedulingWorkflowPhase;
  readonly intent: SchedulingIntent;
  readonly conversationRef: SchedulingConversationRef;
  readonly untrustedExtraction: UntrustedSchedulingExtraction;
  readonly validatedState: ValidatedSchedulingWorkingState;
  readonly metadata: SchedulingExecutionMetadata;
  readonly error: SchedulingErrorState | null;
}

export const PROHIBITED_STATE_AUTH_FIELDS = [
  'actorId',
  'tenantId',
  'facilityId',
  'roles',
  'permissions',
] as const;

export const schedulingConversationRefSchema = z
  .object({
    conversationId: z.string().trim().min(1),
    lastTurnId: z.string().trim().min(1).nullable(),
    lastUserMessageId: z.string().trim().min(1).nullable(),
  })
  .strict();

export const untrustedProfessionalPreferenceSchema = z
  .object({
    mode: z.enum(PROFESSIONAL_PREFERENCE_MODES),
    requestedRole: z.enum(PROFESSIONAL_PREFERENCE_ROLES).nullable(),
    rawMention: z.string().nullable(),
  })
  .strict();

export const validatedProfessionalPreferenceSchema = z
  .object({
    mode: z.enum(PROFESSIONAL_PREFERENCE_MODES),
    requestedRole: z.enum(PROFESSIONAL_PREFERENCE_ROLES).nullable(),
  })
  .strict();

export const untrustedSchedulingExtractionSchema = z
  .object({
    rawClientQuery: z.string().nullable(),
    rawProfessionalQuery: z.string().nullable(),
    rawDateText: z.string().nullable(),
    rawTimeText: z.string().nullable(),
    rawServiceTypeText: z.string().nullable(),
    rawReasonText: z.string().nullable(),
    professionalPreference: untrustedProfessionalPreferenceSchema.nullable().optional(),
  })
  .strict();

export const validatedEntityReferenceSchema = z
  .object({
    id: z.string().trim().min(1),
    displayLabel: z.string().trim().min(1),
    validatedAtIso: z.string().datetime(),
  })
  .strict();

export const validatedAppointmentReferenceSchema = z
  .object({
    appointmentId: z.string().trim().min(1),
    expectedVersion: z.number().int().positive(),
    validatedAtIso: z.string().datetime(),
  })
  .strict();

export const validatedRequestedSlotSchema = z
  .object({
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    serviceType: z.nativeEnum(AppointmentTypeEnum).nullable(),
    roomId: z.string().trim().min(1).nullable(),
  })
  .strict();

export const schedulingClarificationPromptSchema = z
  .object({
    field: z.string().trim().min(1),
    prompt: z.string().trim().min(1),
    candidateOptions: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            label: z.string().trim().min(1),
          })
          .strict(),
      )
      .readonly(),
  })
  .strict();

export const schedulingPendingOperationSchema = z
  .object({
    proposalHash: z.string().trim().min(1),
    operationType: z.enum(['BOOK', 'RESCHEDULE', 'CANCEL']),
    expiresAtIso: z.string().datetime(),
  })
  .strict();

export const validatedSchedulingWorkingStateSchema = z
  .object({
    clientRef: validatedEntityReferenceSchema.nullable(),
    professionalRef: validatedEntityReferenceSchema.nullable(),
    appointmentRef: validatedAppointmentReferenceSchema.nullable(),
    requestedSlot: validatedRequestedSlotSchema.nullable(),
    clarification: schedulingClarificationPromptSchema.nullable(),
    pendingOperation: schedulingPendingOperationSchema.nullable(),
    availabilityResult: checkAppointmentAvailabilityToolOutputSchema.nullable().optional(),
    availabilityQuerySignature: z.string().nullable().optional(),
    responseMessage: z.string().nullable().optional(),
    bookingOperation: pendingBookingOperationSchema.nullable().optional(),
    discoveredAppointments: z
      .array(discoveredAppointmentSummarySchema)
      .readonly()
      .nullable()
      .optional(),
    rescheduleOperation: pendingRescheduleOperationSchema.nullable().optional(),
    cancelOperation: pendingCancelOperationSchema.nullable().optional(),
    professionalPreference: validatedProfessionalPreferenceSchema.nullable().optional(),
  })
  .strict();

export const schedulingExecutionMetadataSchema = z
  .object({
    stateSchemaVersion: z.literal(SCHEDULING_AGENT_STATE_VERSION),
    workflowId: z.string().trim().min(1),
    correlationId: z.string().trim().min(1).nullable(),
    updatedAtIso: z.string().datetime().nullable(),
    lastActorId: z.string().trim().min(1).nullable().optional(),
  })
  .strict();

export const schedulingErrorStateSchema = z
  .object({
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
    recoverable: z.boolean(),
  })
  .strict();

export const schedulingAgentStateSchema = z
  .object({
    phase: z.enum(SCHEDULING_WORKFLOW_PHASES),
    intent: z.enum(SCHEDULING_INTENTS),
    conversationRef: schedulingConversationRefSchema,
    untrustedExtraction: untrustedSchedulingExtractionSchema,
    validatedState: validatedSchedulingWorkingStateSchema,
    metadata: schedulingExecutionMetadataSchema,
    error: schedulingErrorStateSchema.nullable(),
  })
  .strict();

export function createEmptyUntrustedExtraction(): UntrustedSchedulingExtraction {
  return {
    rawClientQuery: null,
    rawProfessionalQuery: null,
    rawDateText: null,
    rawTimeText: null,
    rawServiceTypeText: null,
    rawReasonText: null,
  };
}

export function createEmptyValidatedWorkingState(): ValidatedSchedulingWorkingState {
  return {
    clientRef: null,
    professionalRef: null,
    appointmentRef: null,
    requestedSlot: null,
    clarification: null,
    pendingOperation: null,
  };
}

export function createInitialSchedulingAgentState(params: {
  conversationId: string;
  lastTurnId?: string | null;
  lastUserMessageId?: string | null;
  correlationId?: string | null;
  updatedAtIso?: string | null;
  lastActorId?: string | null;
}): SchedulingAgentState {
  const initial: SchedulingAgentState = {
    phase: 'INITIALIZING',
    intent: 'UNKNOWN',
    conversationRef: {
      conversationId: params.conversationId,
      lastTurnId: params.lastTurnId ?? null,
      lastUserMessageId: params.lastUserMessageId ?? null,
    },
    untrustedExtraction: createEmptyUntrustedExtraction(),
    validatedState: createEmptyValidatedWorkingState(),
    metadata: {
      stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
      workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
      correlationId: params.correlationId ?? null,
      updatedAtIso: params.updatedAtIso ?? null,
      ...(params.lastActorId !== undefined ? { lastActorId: params.lastActorId } : {}),
    },
    error: null,
  };

  return validateSchedulingAgentState(initial);
}

/**
 * Projects an untrusted SchedulingExtractionResult into SchedulingAgentState.untrustedExtraction
 * without promoting any extracted text to resolved/validated domain entities.
 */
export function toUntrustedSchedulingExtraction(
  extraction: SchedulingExtractionResult,
): UntrustedSchedulingExtraction {
  const pref = extraction.entities.professionalPreference;
  return {
    rawClientQuery: extraction.entities.beneficiary.rawMention,
    rawProfessionalQuery: extraction.entities.assignedProfessional.rawMention,
    rawDateText: extraction.entities.requestedDate.rawMention,
    rawTimeText: extraction.entities.requestedTime.rawMention,
    rawServiceTypeText: extraction.entities.serviceType.rawMention,
    rawReasonText: extraction.entities.reason.rawMention,
    ...(pref
      ? {
          professionalPreference: {
            mode: pref.mode,
            requestedRole: pref.requestedRole,
            rawMention: pref.rawMention,
          },
        }
      : {}),
  };
}

/**
 * Resolves the effective professional preference from workflow state, safely
 * defaulting legacy checkpoints that lack the professionalPreference field.
 */
export function resolveEffectiveProfessionalPreference(
  state: Pick<SchedulingAgentState, 'untrustedExtraction' | 'validatedState'>,
): ValidatedProfessionalPreference {
  const validatedPref = state.validatedState.professionalPreference;
  if (validatedPref) {
    return validatedPref;
  }
  const untrustedPref = state.untrustedExtraction.professionalPreference;
  if (untrustedPref) {
    return {
      mode: untrustedPref.mode,
      requestedRole: untrustedPref.mode === 'ROLE_PREFERENCE' ? untrustedPref.requestedRole : null,
    };
  }
  if (state.validatedState.professionalRef || state.untrustedExtraction.rawProfessionalQuery) {
    return {
      mode: 'SPECIFIC_PROFESSIONAL',
      requestedRole: null,
    };
  }
  return {
    mode: 'UNSPECIFIED',
    requestedRole: null,
  };
}

/**
 * Validates runtime shape, schema version, and absence of prohibited authorization fields.
 */
export function validateSchedulingAgentState(candidate: unknown): SchedulingAgentState {
  if (candidate && typeof candidate === 'object') {
    const raw = candidate as Record<string, unknown>;
    for (const field of PROHIBITED_STATE_AUTH_FIELDS) {
      if (field in raw) {
        throw new Error(
          `SchedulingAgentState must not contain trusted authorization field '${field}'.`,
        );
      }
    }
  }

  return schedulingAgentStateSchema.parse(candidate) as SchedulingAgentState;
}
