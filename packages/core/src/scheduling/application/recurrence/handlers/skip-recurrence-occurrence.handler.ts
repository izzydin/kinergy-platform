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
import { SkipRecurrenceOccurrenceCommand } from '../commands/skip-recurrence-occurrence.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { Clock, SystemClock } from '../../../domain/shared/clock';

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
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for SkipRecurrenceOccurrenceHandler.');
    }
  }

  public async execute(
    _command: SkipRecurrenceOccurrenceCommand,
  ): Promise<ApplicationResult<SkipRecurrenceOccurrenceResultDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: SkipRecurrenceOccurrenceCommand,
  ): Promise<ApplicationResult<SkipRecurrenceOccurrenceResultDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to skip a recurrence occurrence.',
        );
      }

      const trustedTenantId = requireTrustedTenantId(command.trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to skip a recurrence occurrence.',
        );
      }

      const { seriesId, occurrenceIndex, reason } = command.input;

      return await this.unitOfWork.executeInTransaction(async () => {
        const series = await findSeriesForTrustedTenant(
          this.recurrenceSeriesRepository,
          seriesId,
          trustedTenantId,
        );
        if (!series) {
          return ApplicationResult.fail(`Recurrence series '${seriesId}' was not found.`);
        }

        if (series.status !== SeriesStatus.ACTIVE) {
          return ApplicationResult.fail(
            `Cannot skip occurrence on non-active recurrence series (Status: '${series.status}').`,
          );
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

        await this.recurrenceSeriesRepository.save(series);

        let cancelledAppointmentId: string | undefined;
        if (typeof this.appointmentRepository.findBySeriesId !== 'function') {
          return ApplicationResult.fail(
            'AppointmentRepository.findBySeriesId is required to verify series child ownership.',
          );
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
          throw new Error(
            `Cannot skip occurrence ${occurrenceIndex}: linked appointment has unresolved or mismatched tenant ownership.`,
          );
        }
        const existingAppts = allSeriesAppts.filter(
          (a) =>
            a.tenantId === trustedTenantId &&
            a.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
        );

        const matchingAppt = existingAppts.find(
          (a) =>
            a.seriesId === series.id.toString() &&
            a.occurrenceIndex === occurrenceIndex &&
            a.status !== AppointmentStatus.CANCELLED,
        );

        if (matchingAppt) {
          const trustedAppt = await findAppointmentForTrustedTenant(
            this.appointmentRepository,
            matchingAppt.id,
            trustedTenantId,
          );
          if (!trustedAppt) {
            throw new Error(`Appointment '${matchingAppt.id.getValue()}' was not found.`);
          }
          trustedAppt.cancel(reason ?? 'Skipped by recurrence series exception', this.clock);
          await this.appointmentRepository.save(trustedAppt);
          cancelledAppointmentId = trustedAppt.id.getValue();
        }

        return ApplicationResult.ok({
          seriesId: series.id.toString(),
          occurrenceIndex,
          date: targetDate.toISOString(),
          isNewlySkipped,
          cancelledAppointmentId,
        });
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
