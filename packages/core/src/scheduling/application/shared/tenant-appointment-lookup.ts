import { Appointment } from '../../domain/appointment/appointment.aggregate';
import { AppointmentId } from '../../domain/appointment/appointment-id.vo';
import {
  AppointmentRepository,
  FindAppointmentsOptions,
} from '../../domain/repositories/appointment.repository';
import { RecurrenceSeries } from '../../domain/recurrence/recurrence-series.aggregate';
import { RecurrenceSeriesId } from '../../domain/recurrence/value-objects/recurrence-series-id.vo';
import { RecurrenceSeriesRepository } from '../../domain/repositories/recurrence-series.repository';
import { LegacyOwnershipStatus } from '../../domain/value-objects/legacy-ownership-status.enum';
import { SchedulingConflict } from '../../domain/value-objects/scheduling-conflict.vo';
import { TimeRange } from '../../domain/value-objects/time-range.vo';
import type { TrustedAppointmentCommandContext } from '../appointment/commands/create-appointment.command';
export type { TrustedAppointmentCommandContext };

export function requireTrustedTenantId(
  trustedContext?: TrustedAppointmentCommandContext,
): string | null {
  const trimmed =
    typeof trustedContext?.tenantId === 'string' ? trustedContext.tenantId.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}

export async function findAppointmentForTrustedTenant(
  repo: AppointmentRepository,
  appointmentId: AppointmentId | string,
  tenantId: string,
): Promise<Appointment | null> {
  if (typeof repo.findByIdForTenant === 'function') {
    return repo.findByIdForTenant(appointmentId, tenantId);
  }
  const appt = await repo.findById(appointmentId);
  if (
    !appt ||
    appt.tenantId !== tenantId ||
    (appt.ownershipStatus !== LegacyOwnershipStatus.VERIFIED &&
      appt.ownershipStatus !== LegacyOwnershipStatus.RECONCILED)
  ) {
    return null;
  }
  return appt;
}

export async function findAppointmentsByRangeForTrustedTenant(
  repo: AppointmentRepository,
  range: TimeRange,
  tenantId: string,
  options?: FindAppointmentsOptions,
): Promise<Appointment[]> {
  if (typeof repo.findAppointmentsByRangeForTenant === 'function') {
    return repo.findAppointmentsByRangeForTenant(range, tenantId, options);
  }
  const list = await repo.findAppointmentsByRange(range, options);
  return list.filter(
    (appt) =>
      appt.tenantId === tenantId &&
      (appt.ownershipStatus === LegacyOwnershipStatus.VERIFIED ||
        appt.ownershipStatus === LegacyOwnershipStatus.RECONCILED),
  );
}

export async function findSeriesForTrustedTenant(
  repo: RecurrenceSeriesRepository,
  seriesId: RecurrenceSeriesId | string,
  tenantId: string,
): Promise<RecurrenceSeries | null> {
  if (typeof repo.findByIdForTenant === 'function') {
    return repo.findByIdForTenant(seriesId, tenantId);
  }
  return null;
}

export async function findSeriesForTrustedTenantLocked(
  repo: RecurrenceSeriesRepository,
  seriesId: RecurrenceSeriesId | string,
  tenantId: string,
): Promise<RecurrenceSeries | null> {
  if (typeof repo.findByIdForTenantForUpdate !== 'function') {
    throw new Error(
      'RecurrenceSeriesRepository.findByIdForTenantForUpdate is required for concurrency-safe series locking.',
    );
  }
  return repo.findByIdForTenantForUpdate(seriesId, tenantId);
}

const OPAQUE_CONFLICT_REASONS: Readonly<Record<string, string>> = {
  ROOM: 'Requested room is unavailable for the selected time range.',
  CLIENT: 'Client is unavailable for the selected time range.',
  THERAPIST: 'Requested professional is unavailable for the selected time range.',
  WORKING_HOURS: 'Requested time falls outside clinic operating hours.',
  VACATION: 'Requested professional is unavailable for the selected time range.',
  HOLIDAY: 'Clinic is closed on the requested date.',
  BUFFER: 'Requested time conflicts with required turnaround buffer.',
};

export interface OpaqueSchedulingConflictDTO {
  readonly conflictType: string;
  readonly category: string;
  readonly reason: string;
}

/**
 * Strips appointment IDs, client/practitioner IDs, timestamps, and internal details
 * from conflict objects before returning them across tenant or HTTP boundaries.
 */
export function toOpaqueSchedulingConflict(
  conflict: Pick<SchedulingConflict, 'conflictType' | 'reason'>,
): OpaqueSchedulingConflictDTO {
  return {
    conflictType: conflict.conflictType,
    category: conflict.conflictType,
    reason:
      OPAQUE_CONFLICT_REASONS[conflict.conflictType] ??
      'Requested time slot is unavailable due to a scheduling conflict.',
  };
}
