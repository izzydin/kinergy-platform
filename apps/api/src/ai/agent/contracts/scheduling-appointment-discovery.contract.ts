import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';

export const DEFAULT_APPOINTMENT_DISCOVERY_LIMIT = 10 as const;
export const MAX_APPOINTMENT_DISCOVERY_LIMIT = 20 as const;
export const MAX_APPOINTMENT_DISCOVERY_RANGE_DAYS = 60 as const;

export const APPOINTMENT_DISCOVERY_OUTCOMES = [
  'UNIQUE_MATCH',
  'MULTIPLE_MATCHES',
  'NO_MATCH',
  'UNAUTHORIZED',
  'INVALID_QUERY',
  'OPERATIONAL_FAILURE',
] as const;

export type AppointmentDiscoveryOutcome = (typeof APPOINTMENT_DISCOVERY_OUTCOMES)[number];

export const MODIFIABLE_APPOINTMENT_STATUSES = ['SCHEDULED', 'CONFIRMED', 'RESCHEDULED'] as const;

export const ALL_APPOINTMENT_STATUSES = [
  'SCHEDULED',
  'CONFIRMED',
  'CHECKED_IN',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
  'RESCHEDULED',
] as const;

export type AppointmentStatusCode = (typeof ALL_APPOINTMENT_STATUSES)[number];

export interface AppointmentDiscoveryQuery {
  readonly appointmentId?: string;
  readonly clientId?: string;
  readonly therapistId?: string;
  readonly startDateIso?: string;
  readonly endDateIso?: string;
  readonly statuses?: readonly AppointmentStatusCode[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface DiscoveredAppointmentSummary {
  readonly appointmentId: string;
  readonly status: AppointmentStatusCode;
  readonly serviceType: AppointmentTypeEnum | string;
  readonly serviceDisplayLabel: string;
  readonly clientId: string;
  readonly clientDisplayLabel: string;
  readonly therapistId: string;
  readonly therapistDisplayLabel: string;
  readonly roomId: string;
  readonly facilityId: string | null;
  readonly facilityTimeZone: string;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly durationMinutes: number;
  readonly version: number;
}

export interface AppointmentDiscoveryCandidateOption {
  readonly appointmentId: string;
  readonly label: string;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
  readonly status: AppointmentStatusCode;
  readonly version: number;
}

export interface AppointmentDiscoveryResult {
  readonly outcome: AppointmentDiscoveryOutcome;
  readonly appointments: readonly DiscoveredAppointmentSummary[];
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly hasMore: boolean;
  readonly message: string;
  readonly candidateOptions?: readonly AppointmentDiscoveryCandidateOption[];
  readonly errorCode?: string;
}

export const appointmentDiscoveryQuerySchema = z
  .object({
    appointmentId: z.string().trim().min(1).optional(),
    clientId: z.string().trim().min(1).optional(),
    therapistId: z.string().trim().min(1).optional(),
    startDateIso: z.string().datetime().optional(),
    endDateIso: z.string().datetime().optional(),
    statuses: z.array(z.enum(ALL_APPOINTMENT_STATUSES)).min(1).max(8).optional(),
    limit: z.number().int().min(1).max(MAX_APPOINTMENT_DISCOVERY_LIMIT).optional(),
    offset: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

export const discoveredAppointmentSummarySchema = z
  .object({
    appointmentId: z.string().trim().min(1),
    status: z.enum(ALL_APPOINTMENT_STATUSES),
    serviceType: z.string().trim().min(1),
    serviceDisplayLabel: z.string().trim().min(1),
    clientId: z.string().trim().min(1),
    clientDisplayLabel: z.string().trim().min(1),
    therapistId: z.string().trim().min(1),
    therapistDisplayLabel: z.string().trim().min(1),
    roomId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    facilityTimeZone: z.string().trim().min(1),
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    durationMinutes: z.number().int().positive(),
    version: z.number().int().positive(),
  })
  .strict();

export const appointmentDiscoveryCandidateOptionSchema = z
  .object({
    appointmentId: z.string().trim().min(1),
    label: z.string().trim().min(1),
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    status: z.enum(ALL_APPOINTMENT_STATUSES),
    version: z.number().int().positive(),
  })
  .strict();

export const appointmentDiscoveryResultSchema = z
  .object({
    outcome: z.enum(APPOINTMENT_DISCOVERY_OUTCOMES),
    appointments: z.array(discoveredAppointmentSummarySchema).readonly(),
    totalMatched: z.number().int().min(0),
    truncated: z.boolean(),
    hasMore: z.boolean(),
    message: z.string().trim().min(1),
    candidateOptions: z.array(appointmentDiscoveryCandidateOptionSchema).readonly().optional(),
    errorCode: z.string().trim().min(1).optional(),
  })
  .strict();
