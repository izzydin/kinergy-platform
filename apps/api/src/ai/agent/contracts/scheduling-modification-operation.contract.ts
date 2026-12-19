import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  ALL_APPOINTMENT_STATUSES,
  type AppointmentStatusCode,
} from './scheduling-appointment-discovery.contract';
import {
  BOOKING_FIELD_PROVENANCES,
  BOOKING_OPERATION_LIFECYCLE_STATUSES,
  type BookingFieldProvenance,
  type BookingOperationLifecycleStatus,
} from './scheduling-booking-operation.contract';

export const MODIFICATION_OPERATION_SCHEMA_VERSION = 1 as const;

export interface OriginalAppointmentSnapshot {
  readonly appointmentId: string;
  readonly expectedVersion: number;
  readonly status: AppointmentStatusCode;
  readonly clientId: string;
  readonly clientDisplayLabel: string;
  readonly therapistId: string;
  readonly therapistDisplayLabel: string;
  readonly roomId: string;
  readonly serviceType: AppointmentTypeEnum | string;
  readonly facilityId: string | null;
  readonly facilityTimeZone: string;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly durationMinutes: number;
}

export interface ProposedRescheduleChanges {
  readonly newStartTimeIso: string;
  readonly newEndTimeIso: string;
  readonly newRoomId: string;
}

export interface ModificationExecutionOutcome {
  readonly status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN';
  readonly appointmentId: string;
  readonly appointmentVersion: number | null;
  readonly appointmentStatus: AppointmentStatusCode | null;
  readonly errorCode: string | null;
  readonly message: string | null;
  readonly recordedAtIso: string;
}

export type RescheduleFieldProvenance = Readonly<
  Record<
    | 'appointmentId'
    | 'expectedVersion'
    | 'newStartTimeIso'
    | 'newEndTimeIso'
    | 'newRoomId'
    | 'actorId'
    | 'tenantId'
    | 'facilityId',
    BookingFieldProvenance
  >
>;

export type CancelFieldProvenance = Readonly<
  Record<
    'appointmentId' | 'expectedVersion' | 'reason' | 'actorId' | 'tenantId' | 'facilityId',
    BookingFieldProvenance
  >
>;

export interface PendingRescheduleOperation {
  readonly operationId: string;
  readonly schemaVersion: typeof MODIFICATION_OPERATION_SCHEMA_VERSION;
  readonly proposalHash: string;
  readonly idempotencyKey: string;
  readonly operationType: 'RESCHEDULE';
  readonly status: BookingOperationLifecycleStatus;
  readonly originalAppointment: OriginalAppointmentSnapshot;
  readonly proposedChanges: ProposedRescheduleChanges;
  readonly actorId: string;
  readonly tenantId: string;
  readonly facilityId: string | null;
  readonly fieldProvenance: RescheduleFieldProvenance;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly confirmedAtIso: string | null;
  readonly confirmedByActorId: string | null;
  readonly executionResult: ModificationExecutionOutcome | null;
}

export interface PendingCancelOperation {
  readonly operationId: string;
  readonly schemaVersion: typeof MODIFICATION_OPERATION_SCHEMA_VERSION;
  readonly proposalHash: string;
  readonly idempotencyKey: string;
  readonly operationType: 'CANCEL';
  readonly status: BookingOperationLifecycleStatus;
  readonly originalAppointment: OriginalAppointmentSnapshot;
  readonly reason: string;
  readonly actorId: string;
  readonly tenantId: string;
  readonly facilityId: string | null;
  readonly fieldProvenance: CancelFieldProvenance;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly confirmedAtIso: string | null;
  readonly confirmedByActorId: string | null;
  readonly executionResult: ModificationExecutionOutcome | null;
}

export interface ModificationConfirmationBinding {
  readonly operationId: string;
  readonly proposalHash: string;
  readonly expectedVersion: number;
  readonly actorId: string;
  readonly tenantId: string;
  readonly facilityId: string | null;
  readonly confirmedAtIso: string;
  readonly utterance: string;
}

export const originalAppointmentSnapshotSchema = z
  .object({
    appointmentId: z.string().trim().min(1),
    expectedVersion: z.number().int().positive(),
    status: z.enum(ALL_APPOINTMENT_STATUSES),
    clientId: z.string().trim().min(1),
    clientDisplayLabel: z.string().trim().min(1),
    therapistId: z.string().trim().min(1),
    therapistDisplayLabel: z.string().trim().min(1),
    roomId: z.string().trim().min(1),
    serviceType: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    facilityTimeZone: z.string().trim().min(1),
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    durationMinutes: z.number().int().positive(),
  })
  .strict();

export const proposedRescheduleChangesSchema = z
  .object({
    newStartTimeIso: z.string().datetime(),
    newEndTimeIso: z.string().datetime(),
    newRoomId: z.string().trim().min(1),
  })
  .strict();

export const modificationExecutionOutcomeSchema = z
  .object({
    status: z.enum(['SUCCEEDED', 'FAILED', 'OUTCOME_UNKNOWN']),
    appointmentId: z.string().trim().min(1),
    appointmentVersion: z.number().int().positive().nullable(),
    appointmentStatus: z.enum(ALL_APPOINTMENT_STATUSES).nullable(),
    errorCode: z.string().trim().min(1).nullable(),
    message: z.string().trim().min(1).nullable(),
    recordedAtIso: z.string().datetime(),
  })
  .strict();

const provenanceEnumSchema = z.enum(BOOKING_FIELD_PROVENANCES);

export const rescheduleFieldProvenanceSchema = z
  .object({
    appointmentId: provenanceEnumSchema,
    expectedVersion: provenanceEnumSchema,
    newStartTimeIso: provenanceEnumSchema,
    newEndTimeIso: provenanceEnumSchema,
    newRoomId: provenanceEnumSchema,
    actorId: provenanceEnumSchema,
    tenantId: provenanceEnumSchema,
    facilityId: provenanceEnumSchema,
  })
  .strict();

export const cancelFieldProvenanceSchema = z
  .object({
    appointmentId: provenanceEnumSchema,
    expectedVersion: provenanceEnumSchema,
    reason: provenanceEnumSchema,
    actorId: provenanceEnumSchema,
    tenantId: provenanceEnumSchema,
    facilityId: provenanceEnumSchema,
  })
  .strict();

export const pendingRescheduleOperationSchema = z
  .object({
    operationId: z.string().trim().min(1),
    schemaVersion: z.literal(MODIFICATION_OPERATION_SCHEMA_VERSION),
    proposalHash: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1),
    operationType: z.literal('RESCHEDULE'),
    status: z.enum(BOOKING_OPERATION_LIFECYCLE_STATUSES),
    originalAppointment: originalAppointmentSnapshotSchema,
    proposedChanges: proposedRescheduleChangesSchema,
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    fieldProvenance: rescheduleFieldProvenanceSchema,
    createdAtIso: z.string().datetime(),
    expiresAtIso: z.string().datetime(),
    confirmedAtIso: z.string().datetime().nullable(),
    confirmedByActorId: z.string().trim().min(1).nullable(),
    executionResult: modificationExecutionOutcomeSchema.nullable(),
  })
  .strict();

export const pendingCancelOperationSchema = z
  .object({
    operationId: z.string().trim().min(1),
    schemaVersion: z.literal(MODIFICATION_OPERATION_SCHEMA_VERSION),
    proposalHash: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1),
    operationType: z.literal('CANCEL'),
    status: z.enum(BOOKING_OPERATION_LIFECYCLE_STATUSES),
    originalAppointment: originalAppointmentSnapshotSchema,
    reason: z.string().trim().min(1),
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    fieldProvenance: cancelFieldProvenanceSchema,
    createdAtIso: z.string().datetime(),
    expiresAtIso: z.string().datetime(),
    confirmedAtIso: z.string().datetime().nullable(),
    confirmedByActorId: z.string().trim().min(1).nullable(),
    executionResult: modificationExecutionOutcomeSchema.nullable(),
  })
  .strict();

export const modificationConfirmationBindingSchema = z
  .object({
    operationId: z.string().trim().min(1),
    proposalHash: z.string().trim().min(1),
    expectedVersion: z.number().int().positive(),
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    confirmedAtIso: z.string().datetime(),
    utterance: z.string().trim().min(1),
  })
  .strict();
