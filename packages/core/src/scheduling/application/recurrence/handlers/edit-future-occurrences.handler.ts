import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  computeRecurrenceRequestFingerprint,
  executeWithRecurrenceIdempotency,
} from '../../shared/recurrence-idempotency.port';
import {
  findAppointmentForTrustedTenant,
  findSeriesForTrustedTenantLocked,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { EditFutureOccurrencesCommand } from '../commands/edit-future-occurrences.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { RecurrenceSeries } from '../../../domain/recurrence/recurrence-series.aggregate';
import { RecurrencePattern } from '../../../domain/recurrence/value-objects/recurrence-pattern.vo';
import { AppointmentType } from '../../../domain/value-objects/appointment-type.vo';
import { RecurrenceCalculationEngine } from '../../../domain/recurrence/services/recurrence-calculation.engine';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { GenerateRecurringOccurrencesHandler } from './generate-recurring-occurrences.handler';
import { GenerateRecurringOccurrencesCommand } from '../commands/generate-recurring-occurrences.command';
import { ConflictingOccurrenceDiagnostic } from '../dtos/occurrence-generation-result.dto';
import { Clock, SystemClock } from '../../../domain/shared/clock';
import { TimezoneUtil } from '../../../domain/shared/timezone.util';
import {
  RecurrenceApplicationException,
  failRecurrence,
  runRecurrenceInputValidation,
  throwPropagatedRecurrenceFailure,
  toRecurrenceApplicationFailure,
} from '../recurrence-application-error';
import {
  NOOP_RECURRENCE_OBSERVABILITY,
  RecurrenceObservabilityPort,
  mapErrorCategoryToOutcome,
  safeEmitRecurrenceEvent,
} from '../recurrence-observability.port';

const RECURRENCE_DISABLED_ERROR =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

export interface EditFutureOccurrencesResultDTO {
  readonly oldSeriesId: string;
  readonly newSeriesId: string;
  readonly cutoffDate: string;
  readonly cancelledAppointmentsCount: number;
  readonly newSeriesGeneratedCount: number;
  readonly newSeriesConflictCount: number;
  readonly newSeriesConflictingOccurrences: ConflictingOccurrenceDiagnostic[];
}

export class EditFutureOccurrencesHandler implements CommandHandler<
  EditFutureOccurrencesCommand,
  ApplicationResult<EditFutureOccurrencesResultDTO>
> {
  constructor(
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly appointmentRepository: SeriesScopedAppointmentRepository,
    private readonly generationHandler: GenerateRecurringOccurrencesHandler,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
    private readonly idempotencyPort: RecurrenceIdempotencyPort,
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for EditFutureOccurrencesHandler.');
    }
    if (!idempotencyPort || typeof idempotencyPort.findByScope !== 'function') {
      throw new Error('RecurrenceIdempotencyPort is required for EditFutureOccurrencesHandler.');
    }
  }

  public async execute(
    command: EditFutureOccurrencesCommand,
  ): Promise<ApplicationResult<EditFutureOccurrencesResultDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'EDIT_FUTURE_OCCURRENCES',
      outcome: 'UNAUTHORIZED',
      tenantId: command.trustedContext?.tenantId,
      actorId: command.trustedContext?.actorId,
      seriesId: command.input.seriesId,
      occurrenceIndex: command.input.fromOccurrenceIndex,
      correlationId: command.trustedContext?.correlationId,
      errorCode: 'RECURRENCE_DISABLED',
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });
    return failRecurrence({
      code: 'RECURRENCE_DISABLED',
      message: RECURRENCE_DISABLED_ERROR,
      category: 'AUTHORIZATION',
    });
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: EditFutureOccurrencesCommand,
  ): Promise<ApplicationResult<EditFutureOccurrencesResultDTO>> {
    const startedAt = Date.now();
    const trustedTenantId = requireTrustedTenantId(command.trustedContext);
    const actorId = command.trustedContext?.actorId;
    const correlationId = command.trustedContext?.correlationId;
    let replayed = false;
    let idempotencyOperationId: string | undefined;

    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.started',
      operationType: 'EDIT_FUTURE_OCCURRENCES',
      outcome: 'STARTED',
      tenantId: trustedTenantId ?? undefined,
      actorId,
      seriesId: command.input.seriesId,
      occurrenceIndex: command.input.fromOccurrenceIndex,
      correlationId,
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });

    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.operation.failed',
          operationType: 'EDIT_FUTURE_OCCURRENCES',
          outcome: 'INFRASTRUCTURE_FAILED',
          tenantId: trustedTenantId ?? undefined,
          actorId,
          seriesId: command.input.seriesId,
          occurrenceIndex: command.input.fromOccurrenceIndex,
          correlationId,
          errorCode: 'RECURRENCE_INFRASTRUCTURE_ERROR',
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });
        return failRecurrence({
          code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
          message:
            'A transactional SchedulingUnitOfWork is required to edit future recurrence occurrences.',
          category: 'INFRASTRUCTURE',
        });
      }

      if (!trustedTenantId) {
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.operation.failed',
          operationType: 'EDIT_FUTURE_OCCURRENCES',
          outcome: 'UNAUTHORIZED',
          actorId,
          seriesId: command.input.seriesId,
          occurrenceIndex: command.input.fromOccurrenceIndex,
          correlationId,
          errorCode: 'TRUSTED_CONTEXT_REQUIRED',
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });
        return failRecurrence({
          code: 'TRUSTED_CONTEXT_REQUIRED',
          message: 'Trusted tenant context is required to edit future recurrence occurrences.',
          category: 'AUTHENTICATION',
        });
      }

      const {
        seriesId,
        fromOccurrenceIndex,
        fromDate,
        newFrequency,
        newLocalStartTime,
        newDurationMinutes,
        newTherapistId,
        newRoomId,
        newServiceType,
        newEndDate,
        newMaxOccurrences,
        reason,
        idempotencyKey,
      } = command.input;

      const requestFingerprint = computeRecurrenceRequestFingerprint({
        seriesId: seriesId.trim(),
        fromOccurrenceIndex,
        fromDate: new Date(fromDate),
        newFrequency: newFrequency ?? null,
        newLocalStartTime: newLocalStartTime ?? null,
        newDurationMinutes: newDurationMinutes ?? null,
        newTherapistId: newTherapistId ?? null,
        newRoomId: newRoomId ?? null,
        newServiceType: newServiceType ?? null,
        newEndDate: newEndDate ? new Date(newEndDate) : null,
        newMaxOccurrences: newMaxOccurrences ?? null,
        reason: reason ?? null,
      });

      const result = await executeWithRecurrenceIdempotency<EditFutureOccurrencesResultDTO>({
        unitOfWork: this.unitOfWork,
        idempotencyPort: this.idempotencyPort,
        tenantId: trustedTenantId,
        operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
        idempotencyKey,
        requestFingerprint,
        observability: this.observability,
        actorId,
        correlationId,
        onOutcome: (meta) => {
          replayed = meta.replayed;
          idempotencyOperationId = meta.idempotencyOperationId;
        },
        work: async () => {
          const lockStartMs = Date.now();
          const existingSeries = await findSeriesForTrustedTenantLocked(
            this.recurrenceSeriesRepository,
            seriesId,
            trustedTenantId,
          );
          if (!existingSeries) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_SERIES_NOT_FOUND',
              message: `Recurrence series '${seriesId}' was not found.`,
              category: 'NOT_FOUND',
            });
          }
          safeEmitRecurrenceEvent(this.observability, {
            eventName: 'recurrence.series_lock.acquired',
            operationType: 'EDIT_FUTURE_OCCURRENCES',
            outcome: 'STARTED',
            tenantId: trustedTenantId,
            actorId,
            seriesId: existingSeries.id.toString(),
            occurrenceIndex: fromOccurrenceIndex,
            correlationId,
            lockWaitMs: Date.now() - lockStartMs,
            durationMs: Date.now() - startedAt,
            timestamp: this.clock.now().toISOString(),
          });

          if (existingSeries.status !== SeriesStatus.ACTIVE) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_LIFECYCLE_CONFLICT',
              message: `Cannot edit future occurrences of non-active series (Status: '${existingSeries.status}').`,
              category: 'UNPROCESSABLE',
            });
          }

          const originalPatternVal = existingSeries.pattern.getValue();
          const cutoff = new Date(fromDate);
          if (!Number.isInteger(fromOccurrenceIndex) || fromOccurrenceIndex < 0) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_INVALID_INPUT',
              message: `Invalid fromOccurrenceIndex ${fromOccurrenceIndex}: must be a non-negative integer.`,
              category: 'VALIDATION',
            });
          }
          if (isNaN(cutoff.getTime())) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_INVALID_INPUT',
              message: 'Invalid fromDate provided for EditFutureOccurrencesCommand.',
              category: 'VALIDATION',
            });
          }

          const calculationResult = RecurrenceCalculationEngine.calculate({
            seriesId: existingSeries.id.toString(),
            pattern: existingSeries.pattern,
          });
          const targetSlot = calculationResult.slots[fromOccurrenceIndex];
          if (!targetSlot) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_INVALID_INPUT',
              message: `Cutoff occurrence index ${fromOccurrenceIndex} is out of bounds for series '${existingSeries.id.toString()}'.`,
              category: 'VALIDATION',
            });
          }

          const tz = existingSeries.pattern.timezone;
          const cutoffLocal = TimezoneUtil.extractLocalDate(cutoff, tz);
          const sameLocalDay =
            cutoffLocal.year === targetSlot.localDate.year &&
            cutoffLocal.monthZeroBased + 1 === targetSlot.localDate.month &&
            cutoffLocal.day === targetSlot.localDate.day;

          if (!sameLocalDay || cutoff.getTime() > targetSlot.timeRange.start.getTime()) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_INVALID_INPUT',
              message: `Contradictory cutoff for series '${existingSeries.id.toString()}': fromOccurrenceIndex ${fromOccurrenceIndex} corresponds to ${targetSlot.timeRange.start.toISOString()} (${tz} ${targetSlot.localDate.year}-${String(targetSlot.localDate.month).padStart(2, '0')}-${String(targetSlot.localDate.day).padStart(2, '0')}), which does not match fromDate ${cutoff.toISOString()}.`,
              category: 'VALIDATION',
            });
          }

          if (fromOccurrenceIndex > 0) {
            const prevSlot = calculationResult.slots[fromOccurrenceIndex - 1];
            if (prevSlot && cutoff.getTime() <= prevSlot.timeRange.start.getTime()) {
              throw new RecurrenceApplicationException({
                code: 'RECURRENCE_INVALID_INPUT',
                message: `Contradictory cutoff for series '${existingSeries.id.toString()}': fromDate ${cutoff.toISOString()} precedes or equals previous occurrence ${fromOccurrenceIndex - 1}.`,
                category: 'VALIDATION',
              });
            }
          }

          if (typeof this.appointmentRepository.findBySeriesId !== 'function') {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
              message:
                'AppointmentRepository.findBySeriesId is required to verify series child ownership.',
              category: 'INFRASTRUCTURE',
            });
          }

          const allSeriesAppts = await this.appointmentRepository.findBySeriesId(
            existingSeries.id.toString(),
          );
          const unsafeChild = allSeriesAppts.find(
            (appt) =>
              !appt.isDetachedFromSeries &&
              (appt.ownershipStatus === LegacyOwnershipStatus.UNRESOLVED ||
                appt.tenantId !== trustedTenantId),
          );
          if (unsafeChild) {
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_UNSAFE_OWNERSHIP',
              message: `Cannot edit future occurrences for series '${existingSeries.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
              category: 'CONFLICT',
            });
          }
          const existingAppts = allSeriesAppts.filter(
            (appt) =>
              appt.tenantId === trustedTenantId &&
              appt.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
          );

          existingSeries.terminateAt(cutoff, this.clock);
          await this.recurrenceSeriesRepository.save(existingSeries);

          let cancelledCount = 0;
          for (const appt of existingAppts) {
            const isTargetAppt =
              appt.seriesId === existingSeries.id.toString() &&
              !appt.isDetachedFromSeries &&
              appt.timeRange.start.getTime() >= cutoff.getTime() &&
              (appt.status === AppointmentStatus.SCHEDULED ||
                appt.status === AppointmentStatus.CONFIRMED);

            if (isTargetAppt) {
              const trustedAppt = await findAppointmentForTrustedTenant(
                this.appointmentRepository,
                appt.id,
                trustedTenantId,
              );
              if (!trustedAppt) {
                throw new RecurrenceApplicationException({
                  code: 'APPOINTMENT_NOT_FOUND',
                  message: `Appointment '${appt.id.getValue()}' was not found.`,
                  category: 'NOT_FOUND',
                });
              }
              trustedAppt.cancel(
                reason ?? 'Cancelled due to future recurrence series modification',
                this.clock,
              );
              await this.appointmentRepository.save(trustedAppt);
              cancelledCount++;
            }
          }

          const resolvedEndDate = newEndDate
            ? new Date(newEndDate)
            : originalPatternVal.endDate && originalPatternVal.endDate.getTime() > cutoff.getTime()
              ? originalPatternVal.endDate
              : undefined;

          const newPattern = runRecurrenceInputValidation(() =>
            RecurrencePattern.create({
              frequency: newFrequency ?? originalPatternVal.frequency,
              startDate: cutoff,
              endDate: resolvedEndDate,
              maxOccurrences:
                newMaxOccurrences !== undefined
                  ? newMaxOccurrences
                  : originalPatternVal.maxOccurrences
                    ? Math.max(1, originalPatternVal.maxOccurrences - fromOccurrenceIndex)
                    : undefined,
              localStartTime: newLocalStartTime ?? originalPatternVal.localStartTime,
              durationMinutes: newDurationMinutes ?? originalPatternVal.durationMinutes,
              timezone: originalPatternVal.timezone,
            }),
          );

          const resolvedServiceType = newServiceType
            ? runRecurrenceInputValidation(() => AppointmentType.create(newServiceType)).getValue()
            : existingSeries.serviceType;

          const newSeries = RecurrenceSeries.create(
            {
              tenantId: trustedTenantId,
              createdBy: command.trustedContext?.actorId ?? null,
              pattern: newPattern,
              clientId: existingSeries.clientId,
              therapistId: newTherapistId ?? existingSeries.therapistId,
              roomId: newRoomId ?? existingSeries.roomId,
              serviceType: resolvedServiceType,
            },
            this.clock,
          );

          await this.recurrenceSeriesRepository.save(newSeries);

          const genResult = await this.generationHandler.executeTransactional(
            new GenerateRecurringOccurrencesCommand(
              {
                seriesId: newSeries.id.toString(),
                windowStart: cutoff,
              },
              undefined,
              undefined,
              command.trustedContext,
              'EDIT_FUTURE_OCCURRENCES',
            ),
          );

          if (!genResult.isSuccess) {
            throwPropagatedRecurrenceFailure(genResult);
          }

          const genVal = genResult.getValue();
          return {
            oldSeriesId: existingSeries.id.toString(),
            newSeriesId: newSeries.id.toString(),
            cutoffDate: cutoff.toISOString(),
            cancelledAppointmentsCount: cancelledCount,
            newSeriesGeneratedCount: genVal.generatedCount,
            newSeriesConflictCount: genVal.conflictCount,
            newSeriesConflictingOccurrences: genVal.conflictingOccurrences,
          };
        },
      });

      safeEmitRecurrenceEvent(this.observability, {
        eventName: replayed ? 'recurrence.operation.replayed' : 'recurrence.operation.succeeded',
        operationType: 'EDIT_FUTURE_OCCURRENCES',
        outcome: replayed ? 'REPLAYED' : 'SUCCEEDED',
        tenantId: trustedTenantId,
        actorId,
        seriesId: result.newSeriesId,
        occurrenceIndex: fromOccurrenceIndex,
        correlationId,
        idempotencyOperationId,
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });

      return ApplicationResult.ok(result);
    } catch (error: unknown) {
      const failure = toRecurrenceApplicationFailure<EditFutureOccurrencesResultDTO>(error);
      const details = failure.getErrorDetails();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.failed',
        operationType: 'EDIT_FUTURE_OCCURRENCES',
        outcome: mapErrorCategoryToOutcome(details?.category),
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId: command.input.seriesId,
        occurrenceIndex: command.input.fromOccurrenceIndex,
        correlationId,
        idempotencyOperationId,
        errorCode: details?.code ?? 'RECURRENCE_INFRASTRUCTURE_ERROR',
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });
      return failure;
    }
  }
}
