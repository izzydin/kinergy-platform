import {
  CancelRecurrenceSeriesCommand,
  CreateRecurrenceSeriesCommand,
  EditFutureOccurrencesCommand,
  EditSingleOccurrenceCommand,
  GenerateRecurringOccurrencesCommand,
  SkipRecurrenceOccurrenceCommand,
  TrustedAppointmentCommandContext,
} from '@kinergy-platform/core';
import {
  CorrelationContext,
  normalizeExternalCorrelationId,
} from '../../platform/audit/correlation-context';
import { CancelRecurrenceSeriesRequestDto } from './cancel-recurrence-series.dto';
import { CreateRecurrenceSeriesRequestDto } from './create-recurrence-series.dto';
import { EditFutureOccurrencesRequestDto } from './edit-future-occurrences.dto';
import { EditSingleOccurrenceRequestDto } from './edit-single-occurrence.dto';
import { GenerateRecurringOccurrencesRequestDto } from './generate-recurring-occurrences.dto';
import { validateRecurrenceIdempotencyKeyHeader } from './recurrence-idempotency-header';
import { SkipOccurrenceRequestDto } from './skip-occurrence.dto';

function enrichTrustedContext(
  trustedContext: TrustedAppointmentCommandContext,
): TrustedAppointmentCommandContext {
  const correlationId =
    normalizeExternalCorrelationId(trustedContext.correlationId) ??
    normalizeExternalCorrelationId(CorrelationContext.current()?.correlationId);
  if (correlationId) {
    return { ...trustedContext, correlationId };
  }
  if (trustedContext.correlationId === undefined) {
    return trustedContext;
  }
  const sanitized = { ...trustedContext };
  delete sanitized.correlationId;
  return sanitized;
}

export function toCreateRecurrenceSeriesCommand(
  dto: CreateRecurrenceSeriesRequestDto,
  idempotencyKeyHeader: string | string[] | undefined,
  trustedContext: TrustedAppointmentCommandContext,
): CreateRecurrenceSeriesCommand {
  const idempotencyKey = validateRecurrenceIdempotencyKeyHeader(idempotencyKeyHeader, dto);
  return new CreateRecurrenceSeriesCommand(
    {
      clientId: dto.clientId,
      therapistId: dto.therapistId,
      roomId: dto.roomId,
      serviceType: dto.serviceType,
      frequency: dto.frequency,
      startDate: dto.startDate,
      endDate: dto.endDate,
      maxOccurrences: dto.maxOccurrences,
      localStartTime: {
        hour: dto.localStartTime.hour,
        minute: dto.localStartTime.minute,
      },
      durationMinutes: dto.durationMinutes,
      timezone: dto.timezone,
      horizonDays: dto.horizonDays,
      idempotencyKey,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}

export function toGenerateRecurringOccurrencesCommand(
  seriesId: string,
  dto: GenerateRecurringOccurrencesRequestDto,
  trustedContext: TrustedAppointmentCommandContext,
): GenerateRecurringOccurrencesCommand {
  return new GenerateRecurringOccurrencesCommand(
    {
      seriesId,
      horizonDays: dto.horizonDays,
      windowStart: dto.windowStart,
      windowEnd: dto.windowEnd,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}

export function toSkipRecurrenceOccurrenceCommand(
  seriesId: string,
  dto: SkipOccurrenceRequestDto,
  trustedContext: TrustedAppointmentCommandContext,
): SkipRecurrenceOccurrenceCommand {
  return new SkipRecurrenceOccurrenceCommand(
    {
      seriesId,
      occurrenceIndex: dto.occurrenceIndex,
      date: dto.date,
      reason: dto.reason,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}

export function toEditSingleOccurrenceCommand(
  appointmentId: string,
  dto: EditSingleOccurrenceRequestDto,
  trustedContext: TrustedAppointmentCommandContext,
): EditSingleOccurrenceCommand {
  let computedEndTime: string | undefined;
  if (dto.newStartTime && dto.newDurationMinutes !== undefined) {
    const startMs = new Date(dto.newStartTime).getTime();
    if (!isNaN(startMs)) {
      computedEndTime = new Date(startMs + dto.newDurationMinutes * 60_000).toISOString();
    }
  }

  return new EditSingleOccurrenceCommand(
    {
      appointmentId,
      startTime: dto.newStartTime,
      endTime: computedEndTime,
      therapistId: dto.newTherapistId,
      roomId: dto.newRoomId,
      notes: dto.notes,
      reason: dto.rescheduleReason,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}

export function toEditFutureOccurrencesCommand(
  seriesId: string,
  dto: EditFutureOccurrencesRequestDto,
  idempotencyKeyHeader: string | string[] | undefined,
  trustedContext: TrustedAppointmentCommandContext,
): EditFutureOccurrencesCommand {
  const idempotencyKey = validateRecurrenceIdempotencyKeyHeader(idempotencyKeyHeader, dto);
  return new EditFutureOccurrencesCommand(
    {
      seriesId,
      fromOccurrenceIndex: dto.fromOccurrenceIndex,
      fromDate: dto.fromDate,
      newFrequency: dto.newFrequency,
      newLocalStartTime: dto.newLocalStartTime
        ? {
            hour: dto.newLocalStartTime.hour,
            minute: dto.newLocalStartTime.minute,
          }
        : undefined,
      newDurationMinutes: dto.newDurationMinutes,
      newTherapistId: dto.newTherapistId,
      newRoomId: dto.newRoomId,
      newServiceType: dto.newServiceType,
      newEndDate: dto.newEndDate,
      newMaxOccurrences: dto.newMaxOccurrences,
      reason: dto.reason,
      idempotencyKey,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}

export function toCancelRecurrenceSeriesCommand(
  seriesId: string,
  dto: CancelRecurrenceSeriesRequestDto,
  trustedContext: TrustedAppointmentCommandContext,
): CancelRecurrenceSeriesCommand {
  return new CancelRecurrenceSeriesCommand(
    {
      seriesId,
      reason: dto.reason,
      cancelFutureMaterialized: dto.cancelFutureMaterialized,
    },
    undefined,
    undefined,
    enrichTrustedContext(trustedContext),
  );
}
