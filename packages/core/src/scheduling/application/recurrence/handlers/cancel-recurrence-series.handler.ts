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
import { CancelRecurrenceSeriesCommand } from '../commands/cancel-recurrence-series.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { Appointment } from '../../../domain/appointment/appointment.aggregate';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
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

export interface CancelRecurrenceSeriesResultDTO {
  readonly seriesId: string;
  readonly reason: string;
  readonly cancelledAppointmentsCount: number;
  readonly preservedCompletedCount?: number;
}

export class CancelRecurrenceSeriesHandler implements CommandHandler<
  CancelRecurrenceSeriesCommand,
  ApplicationResult<CancelRecurrenceSeriesResultDTO>
> {
  constructor(
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly appointmentRepository: SeriesScopedAppointmentRepository,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for CancelRecurrenceSeriesHandler.');
    }
  }

  public async execute(
    command: CancelRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CancelRecurrenceSeriesResultDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'CANCEL_RECURRENCE_SERIES',
      outcome: 'UNAUTHORIZED',
      tenantId: command.trustedContext?.tenantId,
      actorId: command.trustedContext?.actorId,
      seriesId: command.input.seriesId,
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
    command: CancelRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CancelRecurrenceSeriesResultDTO>> {
    const startedAt = Date.now();
    const trustedTenantId = requireTrustedTenantId(command.trustedContext);
    const actorId = command.trustedContext?.actorId;
    const correlationId = command.trustedContext?.correlationId;
    const { seriesId, reason, cancelFutureMaterialized = true } = command.input;

    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.started',
      operationType: 'CANCEL_RECURRENCE_SERIES',
      outcome: 'STARTED',
      tenantId: trustedTenantId ?? undefined,
      actorId,
      seriesId,
      correlationId,
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });

    const emitFailure = (res: ApplicationResult<CancelRecurrenceSeriesResultDTO>) => {
      const details = res.getErrorDetails();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.failed',
        operationType: 'CANCEL_RECURRENCE_SERIES',
        outcome: mapErrorCategoryToOutcome(details?.category),
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId,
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
              'A transactional SchedulingUnitOfWork is required to cancel a recurrence series.',
            category: 'INFRASTRUCTURE',
          }),
        );
      }

      if (!trustedTenantId) {
        return emitFailure(
          failRecurrence({
            code: 'TRUSTED_CONTEXT_REQUIRED',
            message: 'Trusted tenant context is required to cancel a recurrence series.',
            category: 'AUTHENTICATION',
          }),
        );
      }

      const txResult = await this.unitOfWork.executeInTransaction<
        ApplicationResult<CancelRecurrenceSeriesResultDTO>
      >(async () => {
        const lockStartMs = Date.now();
        const series = await findSeriesForTrustedTenantLocked(
          this.recurrenceSeriesRepository,
          seriesId,
          trustedTenantId,
        );
        if (!series) {
          return failRecurrence<CancelRecurrenceSeriesResultDTO>({
            code: 'RECURRENCE_SERIES_NOT_FOUND',
            message: `Recurrence series '${seriesId}' was not found.`,
            category: 'NOT_FOUND',
          });
        }
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.series_lock.acquired',
          operationType: 'CANCEL_RECURRENCE_SERIES',
          outcome: 'STARTED',
          tenantId: trustedTenantId,
          actorId,
          seriesId: series.id.toString(),
          correlationId,
          lockWaitMs: Date.now() - lockStartMs,
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });

        const now = this.clock.now();
        let appts: Appointment[] = [];
        if (cancelFutureMaterialized) {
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
          const unsafeChild = allSeriesAppts.find(
            (appt) =>
              !appt.isDetachedFromSeries &&
              (appt.ownershipStatus === LegacyOwnershipStatus.UNRESOLVED ||
                appt.tenantId !== trustedTenantId),
          );
          if (unsafeChild) {
            return failRecurrence({
              code: 'RECURRENCE_UNSAFE_OWNERSHIP',
              message: `Cannot cancel series '${series.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
              category: 'CONFLICT',
            });
          }
          appts = allSeriesAppts.filter(
            (appt) =>
              appt.tenantId === trustedTenantId &&
              appt.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
          );
        }

        series.cancel(reason, this.clock);
        await this.recurrenceSeriesRepository.save(series);

        let cancelledAppointmentsCount = 0;
        let preservedCompletedCount: number | undefined;
        if (cancelFutureMaterialized) {
          preservedCompletedCount = appts.filter(
            (appt) => appt.status === AppointmentStatus.COMPLETED,
          ).length;

          for (const appt of appts) {
            const isTargetAppt =
              appt.seriesId === series.id.toString() &&
              !appt.isDetachedFromSeries &&
              appt.timeRange.start.getTime() >= now.getTime() &&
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
              trustedAppt.cancel(reason, this.clock);
              await this.appointmentRepository.save(trustedAppt);
              cancelledAppointmentsCount++;
            }
          }
        }

        return ApplicationResult.ok({
          seriesId: series.id.toString(),
          reason,
          cancelledAppointmentsCount,
          ...(preservedCompletedCount !== undefined ? { preservedCompletedCount } : {}),
        });
      });

      if (!txResult.isSuccess) {
        return emitFailure(txResult);
      }

      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.succeeded',
        operationType: 'CANCEL_RECURRENCE_SERIES',
        outcome: 'SUCCEEDED',
        tenantId: trustedTenantId,
        actorId,
        seriesId,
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
