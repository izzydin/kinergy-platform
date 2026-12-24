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
import { EditFutureOccurrencesCommand } from '../commands/edit-future-occurrences.command';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { RecurrenceSeries } from '../../../domain/recurrence/recurrence-series.aggregate';
import { RecurrencePattern } from '../../../domain/recurrence/value-objects/recurrence-pattern.vo';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { GenerateRecurringOccurrencesHandler } from './generate-recurring-occurrences.handler';
import { GenerateRecurringOccurrencesCommand } from '../commands/generate-recurring-occurrences.command';
import { Clock, SystemClock } from '../../../domain/shared/clock';

const RECURRENCE_DISABLED_ERROR =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

export interface EditFutureOccurrencesResultDTO {
  readonly oldSeriesId: string;
  readonly newSeriesId: string;
  readonly cutoffDate: string;
  readonly cancelledAppointmentsCount: number;
  readonly newSeriesGeneratedCount: number;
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
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for EditFutureOccurrencesHandler.');
    }
  }

  public async execute(
    _command: EditFutureOccurrencesCommand,
  ): Promise<ApplicationResult<EditFutureOccurrencesResultDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: EditFutureOccurrencesCommand,
  ): Promise<ApplicationResult<EditFutureOccurrencesResultDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to edit future recurrence occurrences.',
        );
      }

      const trustedTenantId = requireTrustedTenantId(command.trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to edit future recurrence occurrences.',
        );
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
      } = command.input;

      return await this.unitOfWork.executeInTransaction(async () => {
        const existingSeries = await findSeriesForTrustedTenant(
          this.recurrenceSeriesRepository,
          seriesId,
          trustedTenantId,
        );
        if (!existingSeries) {
          return ApplicationResult.fail(`Recurrence series '${seriesId}' was not found.`);
        }

        if (existingSeries.status !== SeriesStatus.ACTIVE) {
          return ApplicationResult.fail(
            `Cannot edit future occurrences of non-active series (Status: '${existingSeries.status}').`,
          );
        }

        const originalPatternVal = existingSeries.pattern.getValue();
        const cutoff = new Date(fromDate);

        if (typeof this.appointmentRepository.findBySeriesId !== 'function') {
          return ApplicationResult.fail(
            'AppointmentRepository.findBySeriesId is required to verify series child ownership.',
          );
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
          return ApplicationResult.fail(
            `Cannot edit future occurrences for series '${existingSeries.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
          );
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
              throw new Error(`Appointment '${appt.id.getValue()}' was not found.`);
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

        const newPattern = RecurrencePattern.create({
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
        });

        const newSeries = RecurrenceSeries.create(
          {
            tenantId: trustedTenantId,
            createdBy: command.trustedContext?.actorId ?? null,
            pattern: newPattern,
            clientId: existingSeries.clientId,
            therapistId: newTherapistId ?? existingSeries.therapistId,
            roomId: newRoomId ?? existingSeries.roomId,
            serviceType: newServiceType ?? existingSeries.serviceType,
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
          ),
        );

        if (!genResult.isSuccess) {
          throw new Error(
            `Replacement series occurrence generation failed: ${genResult.getError()}`,
          );
        }

        return ApplicationResult.ok({
          oldSeriesId: existingSeries.id.toString(),
          newSeriesId: newSeries.id.toString(),
          cutoffDate: cutoff.toISOString(),
          cancelledAppointmentsCount: cancelledCount,
          newSeriesGeneratedCount: genResult.getValue().generatedCount,
        });
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
