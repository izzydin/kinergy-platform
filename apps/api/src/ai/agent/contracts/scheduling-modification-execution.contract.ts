import { z } from 'zod';
import {
  pendingCancelOperationSchema,
  pendingRescheduleOperationSchema,
} from './scheduling-modification-operation.contract';

export const RESCHEDULE_EXECUTION_STATUSES = [
  'RESCHEDULED',
  'ALREADY_COMPLETED',
  'APPOINTMENT_NOT_ELIGIBLE',
  'STALE_APPOINTMENT_STATE',
  'SLOT_CONFLICT',
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'INVALID_OPERATION_STATE',
  'EXPIRED',
  'OUTCOME_UNKNOWN',
  'INFRASTRUCTURE_FAILURE',
] as const;

export type RescheduleExecutionStatus = (typeof RESCHEDULE_EXECUTION_STATUSES)[number];

export const CANCEL_EXECUTION_STATUSES = [
  'CANCELLED',
  'ALREADY_COMPLETED',
  'ALREADY_CANCELLED',
  'APPOINTMENT_NOT_ELIGIBLE',
  'STALE_APPOINTMENT_STATE',
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'INVALID_OPERATION_STATE',
  'EXPIRED',
  'OUTCOME_UNKNOWN',
  'INFRASTRUCTURE_FAILURE',
] as const;

export type CancelExecutionStatus = (typeof CANCEL_EXECUTION_STATUSES)[number];

export interface RescheduleExecutionResult {
  readonly status: RescheduleExecutionStatus;
  readonly operationId: string;
  readonly appointmentId: string;
  readonly appointmentVersion: number | null;
  readonly appointmentStatus: string | null;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly roomId: string;
  readonly actorId: string;
  readonly message: string;
  readonly errorCode?: string;
}

export interface CancelExecutionResult {
  readonly status: CancelExecutionStatus;
  readonly operationId: string;
  readonly appointmentId: string;
  readonly appointmentVersion: number | null;
  readonly appointmentStatus: string | null;
  readonly actorId: string;
  readonly message: string;
  readonly errorCode?: string;
}

export const rescheduleAppointmentToolInputSchema = z
  .object({
    operation: pendingRescheduleOperationSchema,
  })
  .strict();

export const cancelAppointmentToolInputSchema = z
  .object({
    operation: pendingCancelOperationSchema,
  })
  .strict();

export const rescheduleExecutionResultSchema = z
  .object({
    status: z.enum(RESCHEDULE_EXECUTION_STATUSES),
    operationId: z.string().trim().min(1),
    appointmentId: z.string().trim().min(1),
    appointmentVersion: z.number().int().positive().nullable(),
    appointmentStatus: z.string().trim().min(1).nullable(),
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    roomId: z.string().trim().min(1),
    actorId: z.string().trim().min(1),
    message: z.string().trim().min(1),
    errorCode: z.string().trim().min(1).optional(),
  })
  .strict();

export const cancelExecutionResultSchema = z
  .object({
    status: z.enum(CANCEL_EXECUTION_STATUSES),
    operationId: z.string().trim().min(1),
    appointmentId: z.string().trim().min(1),
    appointmentVersion: z.number().int().positive().nullable(),
    appointmentStatus: z.string().trim().min(1).nullable(),
    actorId: z.string().trim().min(1),
    message: z.string().trim().min(1),
    errorCode: z.string().trim().min(1).optional(),
  })
  .strict();
