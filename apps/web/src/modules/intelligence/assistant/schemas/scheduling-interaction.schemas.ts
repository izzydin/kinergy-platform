import { z } from 'zod';
import {
  SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
  type SchedulingTurnActionMetadata,
  type SchedulingUiInteractionDto,
} from '../types/scheduling-interaction.types';

const isoDateTimeSchema = z.string().datetime({ offset: true });

export const schedulingClarificationInteractionSchema = z
  .object({
    kind: z.literal('SCHEDULING_CLARIFICATION'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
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

export const identityDisambiguationInteractionSchema = z
  .object({
    kind: z.literal('IDENTITY_DISAMBIGUATION'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
    entityRole: z.enum(['CLIENT', 'PROFESSIONAL']),
    candidates: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            label: z.string().trim().min(1),
          })
          .strict(),
      )
      .min(1)
      .readonly(),
  })
  .strict();

export const availabilitySlotsInteractionSchema = z
  .object({
    kind: z.literal('AVAILABILITY_SLOTS'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
    therapistLabel: z.string().trim().min(1),
    dateIso: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    facilityTimeZone: z.string().trim().min(1),
    slots: z
      .array(
        z
          .object({
            slotId: z.string().trim().min(1),
            startTimeIso: isoDateTimeSchema,
            endTimeIso: isoDateTimeSchema,
            roomId: z.string().trim().min(1),
            label: z.string().trim().min(1),
          })
          .strict(),
      )
      .readonly(),
    notice: z.string().trim().min(1),
  })
  .strict();

export const proposalConfirmationDetailsSchema = z
  .object({
    beneficiaryLabel: z.string().trim().min(1).optional(),
    professionalLabel: z.string().trim().min(1).optional(),
    serviceLabel: z.string().trim().min(1).optional(),
    facilityLabel: z.string().trim().min(1).optional(),
    slotLabel: z.string().trim().min(1).optional(),
    existingAppointmentLabel: z.string().trim().min(1).optional(),
    proposedSlotLabel: z.string().trim().min(1).optional(),
    cancellationReasonPrompt: z.string().trim().min(1).optional(),
  })
  .strict();

export const proposalConfirmationInteractionSchema = z
  .object({
    kind: z.literal('PROPOSAL_CONFIRMATION'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
    operationType: z.enum(['BOOK', 'RESCHEDULE', 'CANCEL']),
    operationId: z.string().trim().min(1),
    proposalHash: z.string().trim().min(1),
    expiresAtIso: isoDateTimeSchema,
    summary: z.string().trim().min(1),
    status: z.enum([
      'AWAITING_CONFIRMATION',
      'EXECUTING',
      'CONFIRMED',
      'SUCCEEDED',
      'REJECTED',
      'EXPIRED',
      'FAILED',
      'OUTCOME_UNKNOWN',
    ]),
    details: proposalConfirmationDetailsSchema.optional(),
  })
  .strict();

export const operationResultInteractionSchema = z
  .object({
    kind: z.literal('OPERATION_RESULT'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
    operationType: z.enum(['BOOK', 'RESCHEDULE', 'CANCEL']),
    operationId: z.string().trim().min(1),
    outcome: z.enum(['CREATED', 'RESCHEDULED', 'CANCELLED', 'ALREADY_COMPLETED']),
    appointmentId: z.string().trim().min(1),
    summary: z.string().trim().min(1),
  })
  .strict();

export const operationErrorInteractionSchema = z
  .object({
    kind: z.literal('OPERATION_ERROR'),
    schemaVersion: z.literal(SCHEDULING_UI_INTERACTION_SCHEMA_VERSION),
    operationType: z.enum(['BOOK', 'RESCHEDULE', 'CANCEL']),
    operationId: z.string().trim().min(1).optional(),
    errorCode: z.enum([
      'UNAUTHORIZED',
      'SLOT_CONFLICT',
      'STALE_APPOINTMENT_STATE',
      'EXPIRED',
      'OUTCOME_UNKNOWN',
      'VALIDATION_FAILED',
    ]),
    message: z.string().trim().min(1),
    retryable: z.boolean(),
    reconcilable: z.boolean(),
  })
  .strict();

export const schedulingUiInteractionSchema: z.ZodType<SchedulingUiInteractionDto> =
  z.discriminatedUnion('kind', [
    schedulingClarificationInteractionSchema,
    identityDisambiguationInteractionSchema,
    availabilitySlotsInteractionSchema,
    proposalConfirmationInteractionSchema,
    operationResultInteractionSchema,
    operationErrorInteractionSchema,
  ]);

export const schedulingTurnActionMetadataSchema: z.ZodType<SchedulingTurnActionMetadata> =
  z.discriminatedUnion('actionType', [
    z
      .object({
        actionType: z.literal('SELECT_CANDIDATE'),
        entityRole: z.enum(['CLIENT', 'PROFESSIONAL']),
        candidateId: z.string().trim().min(1),
      })
      .strict(),
    z
      .object({
        actionType: z.literal('SELECT_SLOT'),
        slotId: z.string().trim().min(1),
        startTimeIso: isoDateTimeSchema,
        endTimeIso: isoDateTimeSchema,
        roomId: z.string().trim().min(1),
      })
      .strict(),
    z
      .object({
        actionType: z.enum(['CONFIRM_OPERATION', 'REJECT_OPERATION']),
        operationId: z.string().trim().min(1),
        proposalHash: z.string().trim().min(1),
      })
      .strict(),
  ]);

export function parseSchedulingUiInteractionSafe(
  raw: unknown,
):
  | { readonly ok: true; readonly data: SchedulingUiInteractionDto }
  | { readonly ok: false; readonly reason: string } {
  const parsed = schedulingUiInteractionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'Unsupported or malformed scheduling interaction payload.',
    };
  }
  return { ok: true, data: parsed.data };
}
