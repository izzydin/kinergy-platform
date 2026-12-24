import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  findSeriesForTrustedTenant,
  requireTrustedTenantId,
  toOpaqueSchedulingConflict,
} from '../../shared/tenant-appointment-lookup';
import { GenerateRecurringOccurrencesCommand } from '../commands/generate-recurring-occurrences.command';
import {
  OccurrenceGenerationResultDTO,
  ConflictingOccurrenceDiagnostic,
} from '../dtos/occurrence-generation-result.dto';
import { AppointmentDTO } from '../../appointment/dtos/appointment.dto';
import { AppointmentMapper } from '../../appointment/mappers/appointment.mapper';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { SeriesScopedAppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { RecurrenceCalculationEngine } from '../../../domain/recurrence/services/recurrence-calculation.engine';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { AppointmentType } from '../../../domain/value-objects/appointment-type.vo';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { RecurrenceOwnershipStatus } from '../../../domain/value-objects/recurrence-ownership-status.enum';
import { TimeRange } from '../../../domain/value-objects/time-range.vo';
import { Appointment } from '../../../domain/appointment/appointment.aggregate';
import { Clock, SystemClock } from '../../../domain/shared/clock';

const RECURRENCE_DISABLED_ERROR =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

export class GenerateRecurringOccurrencesHandler implements CommandHandler<
  GenerateRecurringOccurrencesCommand,
  ApplicationResult<OccurrenceGenerationResultDTO>
> {
  private static readonly DEFAULT_HORIZON_DAYS = 60;
  private static readonly MAX_HORIZON_DAYS = 90;

  constructor(
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly appointmentRepository: SeriesScopedAppointmentRepository,
    private readonly conflictDetectionService: ConflictDetectionService,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for GenerateRecurringOccurrencesHandler.');
    }
  }

  public async execute(
    _command: GenerateRecurringOccurrencesCommand,
  ): Promise<ApplicationResult<OccurrenceGenerationResultDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: GenerateRecurringOccurrencesCommand,
  ): Promise<ApplicationResult<OccurrenceGenerationResultDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to generate appointment occurrences.',
        );
      }

      const { input, trustedContext } = command;
      const trustedTenantId = requireTrustedTenantId(trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to generate appointment occurrences.',
        );
      }

      return await this.unitOfWork.executeInTransaction(async () => {
        const series = await findSeriesForTrustedTenant(
          this.recurrenceSeriesRepository,
          input.seriesId,
          trustedTenantId,
        );
        if (!series) {
          return ApplicationResult.fail(`Recurrence series '${input.seriesId}' was not found.`);
        }

        if (
          series.tenantId !== trustedTenantId ||
          (series.ownershipStatus !== RecurrenceOwnershipStatus.VERIFIED &&
            series.ownershipStatus !== RecurrenceOwnershipStatus.RECONCILED)
        ) {
          return ApplicationResult.fail(`Recurrence series '${input.seriesId}' was not found.`);
        }

        if (series.status !== SeriesStatus.ACTIVE) {
          return ApplicationResult.fail(
            `Cannot generate occurrences for non-active recurrence series (Status: '${series.status}').`,
          );
        }

        const now = this.clock.now();
        const horizonDays = Math.min(
          input.horizonDays ?? GenerateRecurringOccurrencesHandler.DEFAULT_HORIZON_DAYS,
          GenerateRecurringOccurrencesHandler.MAX_HORIZON_DAYS,
        );

        const wStart = input.windowStart
          ? new Date(input.windowStart)
          : new Date(Math.max(series.pattern.startDate.getTime(), now.getTime()));

        const wEnd = input.windowEnd
          ? new Date(input.windowEnd)
          : new Date(wStart.getTime() + horizonDays * 24 * 60 * 60 * 1000);

        const window = TimeRange.create(wStart, wEnd);

        const calculationResult = RecurrenceCalculationEngine.calculate({
          seriesId: series.id.toString(),
          pattern: series.pattern,
          window,
          exceptions: series.exceptions,
        });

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
            `Cannot generate occurrences for series '${series.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
          );
        }
        const existingAppointments = allSeriesAppts.filter(
          (appt) =>
            appt.tenantId === trustedTenantId &&
            appt.ownershipStatus !== LegacyOwnershipStatus.UNRESOLVED,
        );

        const existingOccurrenceIndices = new Set<number>(
          existingAppointments
            .filter(
              (appt) =>
                appt.seriesId === series.id.toString() &&
                appt.status !== AppointmentStatus.CANCELLED &&
                appt.occurrenceIndex !== undefined,
            )
            .map((appt) => appt.occurrenceIndex!),
        );

        const generatedAppointments: AppointmentDTO[] = [];
        const conflictingOccurrences: ConflictingOccurrenceDiagnostic[] = [];
        let generatedCount = 0;
        let skippedCount = 0;
        let conflictCount = 0;
        let existingCount = 0;

        const apptType = AppointmentType.create(series.serviceType);

        for (const slot of calculationResult.slots) {
          if (slot.isSkipped) {
            skippedCount++;
            continue;
          }

          if (existingOccurrenceIndices.has(slot.occurrenceIndex)) {
            existingCount++;
            continue;
          }

          const conflicts = await this.conflictDetectionService.detectConflicts({
            therapistId: series.therapistId,
            roomId: series.roomId,
            clientId: series.clientId,
            requestedRange: slot.timeRange,
            appointmentType: apptType,
          });

          if (conflicts.length > 0) {
            conflictCount++;
            conflictingOccurrences.push({
              occurrenceIndex: slot.occurrenceIndex,
              timeRange: {
                start: slot.timeRange.start.toISOString(),
                end: slot.timeRange.end.toISOString(),
              },
              conflicts: conflicts.map((c) => {
                const opaque = toOpaqueSchedulingConflict(c);
                return {
                  conflictType: opaque.conflictType,
                  message: opaque.reason,
                };
              }),
            });
            continue;
          }

          const appointment = Appointment.create(
            {
              tenantId: trustedTenantId,
              clientId: series.clientId,
              therapistId: series.therapistId,
              roomId: series.roomId,
              type: apptType,
              timeRange: slot.timeRange,
              seriesId: series.id.toString(),
              occurrenceIndex: slot.occurrenceIndex,
            },
            this.clock,
          );

          await this.appointmentRepository.save(appointment);

          existingOccurrenceIndices.add(slot.occurrenceIndex);
          generatedCount++;
          generatedAppointments.push(AppointmentMapper.toDTO(appointment));
        }

        return ApplicationResult.ok({
          seriesId: series.id.toString(),
          requestedWindow: {
            start: window.start.toISOString(),
            end: window.end.toISOString(),
          },
          generatedCount,
          skippedCount,
          conflictCount,
          existingCount,
          isSeriesCompleted: calculationResult.isSeriesCompleted,
          generatedAppointments,
          conflictingOccurrences,
        });
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
