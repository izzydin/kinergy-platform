import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';

export const MAX_AVAILABILITY_SLOTS_LIMIT = 20 as const;
export const DEFAULT_AVAILABILITY_SLOTS_LIMIT = 10 as const;
export const DEFAULT_AVAILABILITY_STEP_MINUTES = 30 as const;

export type AvailabilityQueryStatus =
  | 'AVAILABLE'
  | 'NO_SLOTS'
  | 'INVALID_QUERY'
  | 'UNAUTHORIZED'
  | 'UNSUPPORTED_CONFIG'
  | 'OPERATIONAL_FAILURE';

export interface FacilityOperatingHours {
  readonly startHour: number;
  readonly endHour: number;
}

export interface CheckAppointmentAvailabilityInput {
  readonly therapistId: string;
  readonly requestedDateIso: string;
  readonly facilityTimeZone: string;
  readonly serviceType: AppointmentTypeEnum;
  readonly roomId?: string;
  readonly clientId?: string;
  readonly preferredTime24h?: string;
  readonly operatingHours?: FacilityOperatingHours;
  readonly stepIntervalMinutes?: number;
  readonly maxSlots?: number;
  readonly excludeAppointmentId?: string;
}

export interface AvailableSlotItem {
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly timeZone: string;
  readonly localStartTime: string;
  readonly therapistId: string;
  readonly roomId: string;
  readonly serviceType: AppointmentTypeEnum;
}

export interface AvailabilityCheckResult {
  readonly status: AvailabilityQueryStatus;
  readonly slots: readonly AvailableSlotItem[];
  readonly totalFound: number;
  readonly truncated: boolean;
  readonly staleNotice: string;
  readonly message: string;
}

export const checkAppointmentAvailabilityInputSchema = z
  .object({
    therapistId: z.string().trim().min(1),
    requestedDateIso: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'requestedDateIso must be YYYY-MM-DD'),
    facilityTimeZone: z.string().trim().min(1),
    serviceType: z.nativeEnum(AppointmentTypeEnum),
    roomId: z.string().trim().min(1).optional(),
    clientId: z.string().trim().min(1).optional(),
    preferredTime24h: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'preferredTime24h must be HH:mm')
      .optional(),
    operatingHours: z
      .object({
        startHour: z.number().int().min(0).max(23),
        endHour: z.number().int().min(1).max(24),
      })
      .strict()
      .refine((h) => h.startHour < h.endHour, {
        message: 'operatingHours.startHour must be less than endHour',
      })
      .optional(),
    stepIntervalMinutes: z.number().int().min(15).max(60).optional(),
    maxSlots: z.number().int().min(1).max(MAX_AVAILABILITY_SLOTS_LIMIT).optional(),
    excludeAppointmentId: z.string().trim().min(1).optional(),
  })
  .strict();
