import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  PendingBookingOperation,
  pendingBookingOperationSchema,
} from './scheduling-booking-operation.contract';

export const BOOKING_EXECUTION_STATUSES = [
  'CREATED',
  'SLOT_CONFLICT',
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'ELIGIBILITY_FAILED',
  'ALREADY_COMPLETED',
  'EXPIRED',
  'INVALID_OPERATION_STATE',
  'INFRASTRUCTURE_FAILURE',
  'OUTCOME_UNKNOWN',
] as const;

export type BookingExecutionStatus = (typeof BOOKING_EXECUTION_STATUSES)[number];

export interface CreateAppointmentToolInput {
  readonly operation: PendingBookingOperation;
}

export interface BookingExecutionResult {
  readonly status: BookingExecutionStatus;
  readonly operationId: string;
  readonly appointmentId: string | null;
  readonly appointmentStatus: string | null;
  readonly startTimeIso: string | null;
  readonly endTimeIso: string | null;
  readonly roomId: string | null;
  readonly serviceType: AppointmentTypeEnum | null;
  readonly actorId: string | null;
  readonly message: string;
}

export const createAppointmentToolInputSchema = z
  .object({
    operation: pendingBookingOperationSchema,
  })
  .strict();

export const createAppointmentToolOutputSchema = z
  .object({
    status: z.enum(BOOKING_EXECUTION_STATUSES),
    operationId: z.string().trim().min(1),
    appointmentId: z.string().trim().min(1).nullable(),
    appointmentStatus: z.string().trim().min(1).nullable(),
    startTimeIso: z.string().datetime().nullable(),
    endTimeIso: z.string().datetime().nullable(),
    roomId: z.string().trim().min(1).nullable(),
    serviceType: z.nativeEnum(AppointmentTypeEnum).nullable(),
    actorId: z.string().trim().min(1).nullable(),
    message: z.string().trim().min(1),
  })
  .strict();
