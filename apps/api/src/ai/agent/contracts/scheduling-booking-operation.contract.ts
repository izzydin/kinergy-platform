import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';

export const BOOKING_OPERATION_SCHEMA_VERSION = 1 as const;
export const DEFAULT_BOOKING_PROPOSAL_TTL_MS = 10 * 60 * 1000;

export const BOOKING_OPERATION_LIFECYCLE_STATUSES = [
  'DRAFT',
  'VALIDATING',
  'READY_FOR_CONFIRMATION',
  'CONFIRMED',
  'EXECUTING',
  'SUCCEEDED',
  'REJECTED',
  'EXPIRED',
  'FAILED',
  'OUTCOME_UNKNOWN',
] as const;

export type BookingOperationLifecycleStatus = (typeof BOOKING_OPERATION_LIFECYCLE_STATUSES)[number];

export const BOOKING_FIELD_PROVENANCES = [
  'USER_PROVIDED',
  'LLM_EXTRACTED',
  'NORMALIZED',
  'BACKEND_RESOLVED',
  'BACKEND_VALIDATED',
  'TRUSTED_CONTEXT',
  'DOMAIN_DERIVED',
] as const;

export type BookingFieldProvenance = (typeof BOOKING_FIELD_PROVENANCES)[number];

export interface BookingMaterialSnapshot {
  readonly clientId: string;
  readonly clientDisplayLabel: string;
  readonly therapistId: string;
  readonly therapistDisplayLabel: string;
  readonly roomId: string;
  readonly serviceType: AppointmentTypeEnum;
  readonly facilityId: string | null;
  readonly facilityTimeZone: string;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly actorId: string;
  readonly tenantId: string;
}

export type BookingMaterialFieldProvenance = Readonly<
  Record<keyof BookingMaterialSnapshot, BookingFieldProvenance>
>;

export interface BookingExecutionOutcome {
  readonly status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN';
  readonly appointmentId: string | null;
  readonly appointmentStatus: string | null;
  readonly errorCode: string | null;
  readonly message: string | null;
  readonly recordedAtIso: string;
}

export interface PendingBookingOperation {
  readonly operationId: string;
  readonly schemaVersion: typeof BOOKING_OPERATION_SCHEMA_VERSION;
  readonly proposalHash: string;
  readonly idempotencyKey: string;
  readonly operationType: 'BOOK';
  readonly status: BookingOperationLifecycleStatus;
  readonly snapshot: BookingMaterialSnapshot;
  readonly fieldProvenance: BookingMaterialFieldProvenance;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly confirmedAtIso: string | null;
  readonly confirmedByActorId: string | null;
  readonly executionResult: BookingExecutionOutcome | null;
}

export interface BookingConfirmationBinding {
  readonly operationId: string;
  readonly proposalHash: string;
  readonly actorId: string;
  readonly tenantId: string;
  readonly facilityId: string | null;
  readonly confirmedAtIso: string;
  readonly utterance: string;
}

export const bookingMaterialSnapshotSchema = z
  .object({
    clientId: z.string().trim().min(1),
    clientDisplayLabel: z.string().trim().min(1),
    therapistId: z.string().trim().min(1),
    therapistDisplayLabel: z.string().trim().min(1),
    roomId: z.string().trim().min(1),
    serviceType: z.nativeEnum(AppointmentTypeEnum),
    facilityId: z.string().trim().min(1).nullable(),
    facilityTimeZone: z.string().trim().min(1),
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
  })
  .strict();

export const bookingExecutionOutcomeSchema = z
  .object({
    status: z.enum(['SUCCEEDED', 'FAILED', 'OUTCOME_UNKNOWN']),
    appointmentId: z.string().trim().min(1).nullable(),
    appointmentStatus: z.string().trim().min(1).nullable(),
    errorCode: z.string().trim().min(1).nullable(),
    message: z.string().trim().min(1).nullable(),
    recordedAtIso: z.string().datetime(),
  })
  .strict();

const provenanceEnumSchema = z.enum(BOOKING_FIELD_PROVENANCES);

export const bookingMaterialFieldProvenanceSchema = z
  .object({
    clientId: provenanceEnumSchema,
    clientDisplayLabel: provenanceEnumSchema,
    therapistId: provenanceEnumSchema,
    therapistDisplayLabel: provenanceEnumSchema,
    roomId: provenanceEnumSchema,
    serviceType: provenanceEnumSchema,
    facilityId: provenanceEnumSchema,
    facilityTimeZone: provenanceEnumSchema,
    startTimeIso: provenanceEnumSchema,
    endTimeIso: provenanceEnumSchema,
    actorId: provenanceEnumSchema,
    tenantId: provenanceEnumSchema,
  })
  .strict();

export const pendingBookingOperationSchema = z
  .object({
    operationId: z.string().trim().min(1),
    schemaVersion: z.literal(BOOKING_OPERATION_SCHEMA_VERSION),
    proposalHash: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1),
    operationType: z.literal('BOOK'),
    status: z.enum(BOOKING_OPERATION_LIFECYCLE_STATUSES),
    snapshot: bookingMaterialSnapshotSchema,
    fieldProvenance: bookingMaterialFieldProvenanceSchema,
    createdAtIso: z.string().datetime(),
    expiresAtIso: z.string().datetime(),
    confirmedAtIso: z.string().datetime().nullable(),
    confirmedByActorId: z.string().trim().min(1).nullable(),
    executionResult: bookingExecutionOutcomeSchema.nullable(),
  })
  .strict();

export const bookingConfirmationBindingSchema = z
  .object({
    operationId: z.string().trim().min(1),
    proposalHash: z.string().trim().min(1),
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    confirmedAtIso: z.string().datetime(),
    utterance: z.string().trim().min(1),
  })
  .strict();
