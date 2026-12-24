import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  findAppointmentForTrustedTenant,
  findSeriesForTrustedTenant,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { CancelRecurrenceSeriesCommand } from '../commands/cancel-recurrence-series.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { Appointment } from '../../../domain/appointment/appointment.aggregate';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { Clock, SystemClock } from '../../../domain/shared/clock';

const RECURRENCE_DISABLED_ERROR =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

export interface CancelRecurrenceSeriesResultDTO {
  readonly seriesId: string;
  readonly reason: string;
  readonly cancelledAppointmentsCount: number;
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
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for CancelRecurrenceSeriesHandler.');
    }
  }

  public async execute(
    _command: CancelRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CancelRecurrenceSeriesResultDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: CancelRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CancelRecurrenceSeriesResultDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to cancel a recurrence series.',
        );
      }

      const trustedTenantId = requireTrustedTenantId(command.trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to cancel a recurrence series.',
        );
      }

      const { seriesId, reason, cancelFutureMaterialized = true } = command.input;

      return await this.unitOfWork.executeInTransaction(async () => {
        const series = await findSeriesForTrustedTenant(
          this.recurrenceSeriesRepository,
          seriesId,
          trustedTenantId,
        );
        if (!series) {
          return ApplicationResult.fail(`Recurrence series '${seriesId}' was not found.`);
        }

        const now = this.clock.now();
        let appts: Appointment[] = [];
        if (cancelFutureMaterialized) {
          if (typeof this.appointmentRepository.findBySeriesId !== 'function') {
            return ApplicationResult.fail(
              'AppointmentRepository.findBySeriesId is required to verify series child ownership.',
            );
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
            return ApplicationResult.fail(
              `Cannot cancel series '${series.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
            );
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
        if (cancelFutureMaterialized) {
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
                throw new Error(`Appointment '${appt.id.getValue()}' was not found.`);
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
        });
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
