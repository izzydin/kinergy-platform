import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  checkAppointmentAvailabilityInputSchema,
  MAX_AVAILABILITY_SLOTS_LIMIT,
} from './scheduling-availability.contract';
import {
  appointmentDiscoveryQuerySchema,
  appointmentDiscoveryResultSchema,
} from './scheduling-appointment-discovery.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';

export type SchedulingToolAccessMode = 'READ_ONLY' | 'MUTATING';

export type SchedulingToolErrorCode =
  | 'TOOL_NOT_FOUND'
  | 'TOOL_DEFERRED'
  | 'TOOL_INPUT_INVALID'
  | 'TOOL_OUTPUT_INVALID'
  | 'TOOL_UNAUTHORIZED'
  | 'TOOL_ENTITY_NOT_FOUND'
  | 'TOOL_AMBIGUOUS_MATCH'
  | 'TOOL_TIMEOUT'
  | 'TOOL_LIMIT_EXCEEDED'
  | 'TOOL_EXECUTION_FAILED';

export const PROHIBITED_TOOL_ARG_FIELDS = [
  'actorId',
  'tenantId',
  'facilityId',
  'roles',
  'permissions',
] as const;

export const APPROVED_READ_ONLY_TOOL_NAMES = [
  'search_clients',
  'get_client_by_id',
  'search_professionals',
  'get_professional_by_id',
  'list_kinesiology_service_types',
  'check_appointment_availability',
  'find_appointments',
] as const;

export type ApprovedReadOnlyToolName = (typeof APPROVED_READ_ONLY_TOOL_NAMES)[number];

export const APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES = [
  'create_appointment',
  'reschedule_appointment',
  'cancel_appointment',
] as const;

export type ApprovedConfirmationGatedMutatingToolName =
  (typeof APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES)[number];

export const DEFERRED_TOOL_NAMES = [] as const;

export type DeferredToolName = (typeof DEFERRED_TOOL_NAMES)[number];

export interface DeferredToolCatalogSpec {
  readonly name: DeferredToolName;
  readonly targetMilestone: 'AI-13.7';
  readonly accessMode: SchedulingToolAccessMode;
  readonly requiredPermissions: readonly string[];
  readonly requiresConfirmation: boolean;
  readonly applicationTarget: string;
}

export const DEFERRED_TOOL_CATALOG_SPECS: readonly DeferredToolCatalogSpec[] = Object.freeze([]);

export interface SchedulingToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: ApprovedReadOnlyToolName | string;
  readonly description: string;
  readonly accessMode: SchedulingToolAccessMode;
  readonly requiredPermissions: readonly string[];
  readonly requiresConfirmation: boolean;
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
}

export interface ISchedulingToolHandler<TInput = unknown, TOutput = unknown> {
  readonly definition: SchedulingToolDefinition<TInput, TOutput>;
  execute(input: TInput, trustedContext: TrustedGraphExecutionContext): Promise<TOutput>;
}

export interface SchedulingToolSuccessResult<TOutput = unknown> {
  readonly ok: true;
  readonly toolName: string;
  readonly accessMode: SchedulingToolAccessMode;
  readonly data: TOutput;
}

export interface SchedulingToolErrorResult {
  readonly ok: false;
  readonly toolName: string;
  readonly errorCode: SchedulingToolErrorCode;
  readonly message: string;
}

export type SchedulingToolExecutionResult<TOutput = unknown> =
  SchedulingToolSuccessResult<TOutput> | SchedulingToolErrorResult;

// --- Typed Read-Only Input/Output Schemas (AI-13.4.1) ---

export const searchClientsToolInputSchema = z
  .object({
    query: z.string().trim().min(1).max(120),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export const clientSummaryOutputSchema = z
  .object({
    id: z.string().trim().min(1),
    fullName: z.string().trim().min(1),
    status: z.string().trim().min(1),
  })
  .strict();

export const searchClientsToolOutputSchema = z
  .object({
    items: z.array(clientSummaryOutputSchema).readonly(),
    total: z.number().int().min(0),
  })
  .strict();

export const getClientByIdToolInputSchema = z
  .object({
    clientId: z.string().trim().min(1),
  })
  .strict();

export const searchProfessionalsToolInputSchema = z
  .object({
    query: z.string().trim().min(1).max(120),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export const professionalSummaryOutputSchema = z
  .object({
    id: z.string().trim().min(1),
    displayName: z.string().trim().min(1),
    role: z.string().trim().min(1),
  })
  .strict();

export const searchProfessionalsToolOutputSchema = z
  .object({
    items: z.array(professionalSummaryOutputSchema).readonly(),
    total: z.number().int().min(0),
  })
  .strict();

export const getProfessionalByIdToolInputSchema = z
  .object({
    professionalId: z.string().trim().min(1),
  })
  .strict();

export const listKinesiologyServiceTypesOutputSchema = z
  .object({
    serviceTypes: z.array(z.nativeEnum(AppointmentTypeEnum)).readonly(),
  })
  .strict();

export const checkAppointmentAvailabilityToolInputSchema = checkAppointmentAvailabilityInputSchema;

export const availableSlotItemSchema = z
  .object({
    startTimeIso: z.string().datetime(),
    endTimeIso: z.string().datetime(),
    timeZone: z.string().trim().min(1),
    localStartTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    therapistId: z.string().trim().min(1),
    roomId: z.string().trim().min(1),
    serviceType: z.nativeEnum(AppointmentTypeEnum),
  })
  .strict();

export const checkAppointmentAvailabilityToolOutputSchema = z
  .object({
    status: z.enum([
      'AVAILABLE',
      'NO_SLOTS',
      'INVALID_QUERY',
      'UNAUTHORIZED',
      'UNSUPPORTED_CONFIG',
      'OPERATIONAL_FAILURE',
    ]),
    slots: z.array(availableSlotItemSchema).max(MAX_AVAILABILITY_SLOTS_LIMIT).readonly(),
    totalFound: z.number().int().min(0),
    truncated: z.boolean(),
    staleNotice: z.string().trim().min(1),
    message: z.string().trim().min(1),
  })
  .strict();

export const findAppointmentsToolInputSchema = appointmentDiscoveryQuerySchema;
export const findAppointmentsToolOutputSchema = appointmentDiscoveryResultSchema;
