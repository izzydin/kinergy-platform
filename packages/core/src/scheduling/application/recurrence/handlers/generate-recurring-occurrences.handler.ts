import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  findSeriesForTrustedTenantLocked,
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
import { LegacyOwnershipStatus } from '../../../domain/value-objects/legacy-ownership-status.enum';
import { RecurrenceOwnershipStatus } from '../../../domain/value-objects/recurrence-ownership-status.enum';
import { TimeRange } from '../../../domain/value-objects/time-range.vo';
import { Appointment } from '../../../domain/appointment/appointment.aggregate';
import { Clock, SystemClock } from '../../../domain/shared/clock';
import { failRecurrence, toRecurrenceApplicationFailure } from '../recurrence-application-error';
import {
  NOOP_RECURRENCE_OBSERVABILITY,
  RecurrenceObservabilityPort,
  mapErrorCategoryToOutcome,
  safeEmitRecurrenceEvent,
} from '../recurrence-observability.port';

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
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for GenerateRecurringOccurrencesHandler.');
    }
  }

  public async execute(
    command: GenerateRecurringOccurrencesCommand,
  ): Promise<ApplicationResult<OccurrenceGenerationResultDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'GENERATE_RECURRING_OCCURRENCES',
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
    command: GenerateRecurringOccurrencesCommand,
  ): Promise<ApplicationResult<OccurrenceGenerationResultDTO>> {
    const startedAt = Date.now();
    const { input, trustedContext, parentOperationType } = command;
    const trustedTenantId = requireTrustedTenantId(trustedContext);
    const actorId = trustedContext?.actorId;
    const correlationId = trustedContext?.correlationId;
    const isNested = parentOperationType !== undefined;

    if (!isNested) {
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.started',
        operationType: 'GENERATE_RECURRING_OCCURRENCES',
        outcome: 'STARTED',
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId: input.seriesId,
        correlationId,
        durationMs: 0,
        timestamp: this.clock.now().toISOString(),
      });
    }

    const emitFailure = (res: ApplicationResult<OccurrenceGenerationResultDTO>) => {
      if (!isNested) {
        const details = res.getErrorDetails();
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.operation.failed',
          operationType: 'GENERATE_RECURRING_OCCURRENCES',
          outcome: mapErrorCategoryToOutcome(details?.category),
          tenantId: trustedTenantId ?? undefined,
          actorId,
          seriesId: input.seriesId,
          correlationId,
          errorCode: details?.code ?? 'RECURRENCE_INFRASTRUCTURE_ERROR',
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });
      }
      return res;
    };

    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return emitFailure(
          failRecurrence({
            code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
            message:
              'A transactional SchedulingUnitOfWork is required to generate appointment occurrences.',
            category: 'INFRASTRUCTURE',
          }),
        );
      }

      if (!trustedTenantId) {
        return emitFailure(
          failRecurrence({
            code: 'TRUSTED_CONTEXT_REQUIRED',
            message: 'Trusted tenant context is required to generate appointment occurrences.',
            category: 'AUTHENTICATION',
          }),
        );
      }

      const txResult = await this.unitOfWork.executeInTransaction<
        ApplicationResult<OccurrenceGenerationResultDTO>
      >(async () => {
        const lockStartMs = Date.now();
        const series = await findSeriesForTrustedTenantLocked(
          this.recurrenceSeriesRepository,
          input.seriesId,
          trustedTenantId,
        );
        if (!series) {
          return failRecurrence<OccurrenceGenerationResultDTO>({
            code: 'RECURRENCE_SERIES_NOT_FOUND',
            message: `Recurrence series '${input.seriesId}' was not found.`,
            category: 'NOT_FOUND',
          });
        }
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.series_lock.acquired',
          operationType: 'GENERATE_RECURRING_OCCURRENCES',
          outcome: 'STARTED',
          tenantId: trustedTenantId,
          actorId,
          seriesId: series.id.toString(),
          correlationId,
          parentOperationType,
          lockWaitMs: Date.now() - lockStartMs,
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });

        if (
          series.tenantId !== trustedTenantId ||
          (series.ownershipStatus !== RecurrenceOwnershipStatus.VERIFIED &&
            series.ownershipStatus !== RecurrenceOwnershipStatus.RECONCILED)
        ) {
          return failRecurrence({
            code: 'RECURRENCE_SERIES_NOT_FOUND',
            message: `Recurrence series '${input.seriesId}' was not found.`,
            category: 'NOT_FOUND',
          });
        }

        if (series.status !== SeriesStatus.ACTIVE) {
          return failRecurrence({
            code: 'RECURRENCE_LIFECYCLE_CONFLICT',
            message: `Cannot generate occurrences for non-active recurrence series (Status: '${series.status}').`,
            category: 'UNPROCESSABLE',
          });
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
            message: `Cannot generate occurrences for series '${series.id.toString()}' because it contains unresolved or cross-tenant child appointments.`,
            category: 'CONFLICT',
          });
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
                appt.seriesId === series.id.toString() && appt.occurrenceIndex !== undefined,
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

      if (!txResult.isSuccess) {
        return emitFailure(txResult);
      }

      safeEmitRecurrenceEvent(this.observability, {
        eventName: isNested
          ? 'recurrence.nested_generation.completed'
          : 'recurrence.operation.succeeded',
        operationType: 'GENERATE_RECURRING_OCCURRENCES',
        outcome: 'SUCCEEDED',
        tenantId: trustedTenantId,
        actorId,
        seriesId: input.seriesId,
        correlationId,
        parentOperationType,
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });

      return txResult;
    } catch (error: unknown) {
      return emitFailure(toRecurrenceApplicationFailure(error));
    }
  }
}
