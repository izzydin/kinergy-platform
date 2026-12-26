import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  findAppointmentForTrustedTenant,
  findSeriesForTrustedTenantLocked,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { SkipRecurrenceOccurrenceCommand } from '../commands/skip-recurrence-occurrence.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { OccurrenceAlreadyModifiedException } from '../../../domain/exceptions/recurrence-occurrence-conflict.exception';
import { Clock, SystemClock } from '../../../domain/shared/clock';
import {
  RecurrenceApplicationException,
  failRecurrence,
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

export interface SkipRecurrenceOccurrenceResultDTO {
  readonly seriesId: string;
  readonly occurrenceIndex: number;
  readonly date: string;
  readonly isNewlySkipped: boolean;
  readonly cancelledAppointmentId?: string;
}

export class SkipRecurrenceOccurrenceHandler implements CommandHandler<
  SkipRecurrenceOccurrenceCommand,
  ApplicationResult<SkipRecurrenceOccurrenceResultDTO>
> {
  constructor(
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly appointmentRepository: SeriesScopedAppointmentRepository,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for SkipRecurrenceOccurrenceHandler.');
    }
  }

  public async execute(
    command: SkipRecurrenceOccurrenceCommand,
  ): Promise<ApplicationResult<SkipRecurrenceOccurrenceResultDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'SKIP_RECURRENCE_OCCURRENCE',
      outcome: 'UNAUTHORIZED',
      tenantId: command.trustedContext?.tenantId,
      actorId: command.trustedContext?.actorId,
      seriesId: command.input.seriesId,
      occurrenceIndex: command.input.occurrenceIndex,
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
    command: SkipRecurrenceOccurrenceCommand,
  ): Promise<ApplicationResult<SkipRecurrenceOccurrenceResultDTO>> {
    const startedAt = Date.now();
    const trustedTenantId = requireTrustedTenantId(command.trustedContext);
    const actorId = command.trustedContext?.actorId;
    const correlationId = command.trustedContext?.correlationId;
    const { seriesId, occurrenceIndex, reason } = command.input;

    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.started',
      operationType: 'SKIP_RECURRENCE_OCCURRENCE',
      outcome: 'STARTED',
      tenantId: trustedTenantId ?? undefined,
      actorId,
      seriesId,
      occurrenceIndex,
      correlationId,
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });

    const emitFailure = (res: ApplicationResult<SkipRecurrenceOccurrenceResultDTO>) => {
      const details = res.getErrorDetails();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.failed',
        operationType: 'SKIP_RECURRENCE_OCCURRENCE',
        outcome: mapErrorCategoryToOutcome(details?.category),
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId,
        occurrenceIndex,
        correlationId,
        errorCode: details?.code ?? 'RECURRENCE_INFRASTRUCTURE_ERROR',
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });
      return res;
    };

    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return emitFailure(
          failRecurrence({
            code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
            message:
              'A transactional SchedulingUnitOfWork is required to skip a recurrence occurrence.',
            category: 'INFRASTRUCTURE',
          }),
        );
      }

      if (!trustedTenantId) {
        return emitFailure(
          failRecurrence({
            code: 'TRUSTED_CONTEXT_REQUIRED',
            message: 'Trusted tenant context is required to skip a recurrence occurrence.',
            category: 'AUTHENTICATION',
          }),
        );
      }

      const txResult = await this.unitOfWork.executeInTransaction<
        ApplicationResult<SkipRecurrenceOccurrenceResultDTO>
      >(async () => {
        const lockStartMs = Date.now();
        const series = await findSeriesForTrustedTenantLocked(
          this.recurrenceSeriesRepository,
          seriesId,
          trustedTenantId,
        );
        if (!series) {
          return failRecurrence<SkipRecurrenceOccurrenceResultDTO>({
            code: 'RECURRENCE_SERIES_NOT_FOUND',
            message: `Recurrence series '${seriesId}' was not found.`,
            category: 'NOT_FOUND',
          });
        }
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.series_lock.acquired',
          operationType: 'SKIP_RECURRENCE_OCCURRENCE',
          outcome: 'STARTED',
          tenantId: trustedTenantId,
          actorId,
          seriesId: series.id.toString(),
          occurrenceIndex,
          correlationId,
          lockWaitMs: Date.now() - lockStartMs,
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });

        if (series.status !== SeriesStatus.ACTIVE) {
          return failRecurrence({
            code: 'RECURRENCE_LIFECYCLE_CONFLICT',
            message: `Cannot skip occurrence on non-active recurrence series (Status: '${series.status}').`,
            category: 'UNPROCESSABLE',
          });
        }

        if (typeof this.appointmentRepository.findBySeriesId !== 'function') {
          return failRecurrence({
            code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
            message:
              'AppointmentRepository.findBySeriesId is required to verify series child ownership.',
            category: 'INFRASTRUCTURE',
          });
        }

        const allSeriesAppts = await this.appointmentRepository.findBySeriesId(
          series.id.toString(),
        );
        const unsafeMatch = allSeriesAppts.find(
          (a) =>
            a.seriesId === series.id.toString() &&
            a.occurrenceIndex === occurrenceIndex &&
            !a.isDetachedFromSeries &&
            (a.ownershipStatus === LegacyOwnershipStatus.UNRESOLVED ||
              a.tenantId !== trustedTenantId),
        );
        if (unsafeMatch) {
          throw new RecurrenceApplicationException({
            code: 'RECURRENCE_UNSAFE_OWNERSHIP',
            message: `Cannot skip occurrence ${occurrenceIndex}: linked appointment has unresolved or mismatched tenant ownership.`,
            category: 'CONFLICT',
          });
        }

        const hasModifiedException = series.exceptions.some(
          (e) => e.occurrenceIndex === occurrenceIndex && e.type === 'MODIFIED',
        );
        const hasDetachedAppointment = allSeriesAppts.some(
          (a) =>
            a.seriesId === series.id.toString() &&
            a.occurrenceIndex === occurrenceIndex &&
            a.isDetachedFromSeries,
        );
        if (hasModifiedException || hasDetachedAppointment) {
          throw new OccurrenceAlreadyModifiedException(series.id.toString(), occurrenceIndex);
        }

        const existingSkipped = series.exceptions.find(
          (e) => e.occurrenceIndex === occurrenceIndex && e.type === 'SKIPPED',
        );
        if (existingSkipped) {
          return ApplicationResult.ok({
            seriesId: series.id.toString(),
            occurrenceIndex,
            date: existingSkipped.date.toISOString(),
            isNewlySkipped: false,
            cancelledAppointmentId: undefined,
          });
        }

        const occurrenceDates = series.pattern.generateOccurrenceDates(
          undefined,
          occurrenceIndex + 1,
        );
        const targetDate = command.input.date
          ? new Date(command.input.date)
          : (occurrenceDates[occurrenceIndex] ?? new Date());

        const isNewlySkipped = series.skipOccurrence(
          occurrenceIndex,
          targetDate,
          reason ?? 'Skipped by user request',
          this.clock,
        );

        if (isNewlySkipped) {
          await this.recurrenceSeriesRepository.save(series);
        }

        let cancelledAppointmentId: string | undefined;
        if (isNewlySkipped) {
          const existingAppts = allSeriesAppts.filter(
            (a) =>
              a.tenantId === trustedTenantId &&
              a.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
          );

          const matchingAppt = existingAppts.find(
            (a) =>
              a.seriesId === series.id.toString() &&
              a.occurrenceIndex === occurrenceIndex &&
              !a.isDetachedFromSeries &&
              a.status !== AppointmentStatus.CANCELLED,
          );

          if (matchingAppt) {
            const trustedAppt = await findAppointmentForTrustedTenant(
              this.appointmentRepository,
              matchingAppt.id,
              trustedTenantId,
            );
            if (!trustedAppt) {
              throw new RecurrenceApplicationException({
                code: 'APPOINTMENT_NOT_FOUND',
                message: `Appointment '${matchingAppt.id.getValue()}' was not found.`,
                category: 'NOT_FOUND',
              });
            }
            trustedAppt.cancel(reason ?? 'Skipped by recurrence series exception', this.clock);
            await this.appointmentRepository.save(trustedAppt);
            cancelledAppointmentId = trustedAppt.id.getValue();
          }
        }

        return ApplicationResult.ok({
          seriesId: series.id.toString(),
          occurrenceIndex,
          date: targetDate.toISOString(),
          isNewlySkipped,
          cancelledAppointmentId,
        });
      });

      if (!txResult.isSuccess) {
        return emitFailure(txResult);
      }

      const val = txResult.getValue();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: val.isNewlySkipped
          ? 'recurrence.operation.succeeded'
          : 'recurrence.operation.replayed',
        operationType: 'SKIP_RECURRENCE_OCCURRENCE',
        outcome: val.isNewlySkipped ? 'SUCCEEDED' : 'REPLAYED',
        tenantId: trustedTenantId,
        actorId,
        seriesId: val.seriesId,
        occurrenceIndex: val.occurrenceIndex,
        appointmentId: val.cancelledAppointmentId,
        correlationId,
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });

      return txResult;
    } catch (error: unknown) {
      return emitFailure(toRecurrenceApplicationFailure(error));
    }
  }
}
