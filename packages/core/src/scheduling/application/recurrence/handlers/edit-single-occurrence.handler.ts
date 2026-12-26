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
  toOpaqueSchedulingConflict,
} from '../../shared/tenant-appointment-lookup';
import { EditSingleOccurrenceCommand } from '../commands/edit-single-occurrence.command';
import { AppointmentDTO } from '../../appointment/dtos/appointment.dto';
import { AppointmentMapper } from '../../appointment/mappers/appointment.mapper';
import { AppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { SeriesStatus } from '../../../domain/recurrence/value-objects/series-status.enum';
import { TimeRange } from '../../../domain/value-objects/time-range.vo';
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

export class EditSingleOccurrenceHandler implements CommandHandler<
  EditSingleOccurrenceCommand,
  ApplicationResult<AppointmentDTO>
> {
  constructor(
    private readonly appointmentRepository: AppointmentRepository,
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly conflictDetectionService: ConflictDetectionService,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for EditSingleOccurrenceHandler.');
    }
  }

  public async execute(
    command: EditSingleOccurrenceCommand,
  ): Promise<ApplicationResult<AppointmentDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'EDIT_SINGLE_OCCURRENCE',
      outcome: 'UNAUTHORIZED',
      tenantId: command.trustedContext?.tenantId,
      actorId: command.trustedContext?.actorId,
      appointmentId: command.input.appointmentId,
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
    command: EditSingleOccurrenceCommand,
  ): Promise<ApplicationResult<AppointmentDTO>> {
    const startedAt = Date.now();
    const trustedTenantId = requireTrustedTenantId(command.trustedContext);
    const actorId = command.trustedContext?.actorId;
    const correlationId = command.trustedContext?.correlationId;
    const { appointmentId, startTime, endTime, therapistId, roomId, notes, reason } = command.input;
    let resolvedSeriesId: string | undefined;
    let resolvedOccurrenceIndex: number | undefined;

    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.started',
      operationType: 'EDIT_SINGLE_OCCURRENCE',
      outcome: 'STARTED',
      tenantId: trustedTenantId ?? undefined,
      actorId,
      appointmentId,
      correlationId,
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });

    const emitFailure = (res: ApplicationResult<AppointmentDTO>) => {
      const details = res.getErrorDetails();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.failed',
        operationType: 'EDIT_SINGLE_OCCURRENCE',
        outcome: mapErrorCategoryToOutcome(details?.category),
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId: resolvedSeriesId,
        appointmentId,
        occurrenceIndex: resolvedOccurrenceIndex,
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
              'A transactional SchedulingUnitOfWork is required to edit a recurrence occurrence.',
            category: 'INFRASTRUCTURE',
          }),
        );
      }

      if (!trustedTenantId) {
        return emitFailure(
          failRecurrence({
            code: 'TRUSTED_CONTEXT_REQUIRED',
            message: 'Trusted tenant context is required to edit a recurrence occurrence.',
            category: 'AUTHENTICATION',
          }),
        );
      }

      const txResult = await this.unitOfWork.executeInTransaction(async () => {
        const appointment = await findAppointmentForTrustedTenant(
          this.appointmentRepository,
          appointmentId,
          trustedTenantId,
        );
        if (!appointment) {
          return failRecurrence<AppointmentDTO>({
            code: 'APPOINTMENT_NOT_FOUND',
            message: `Appointment '${appointmentId}' was not found.`,
            category: 'NOT_FOUND',
          });
        }

        const seriesId = appointment.seriesId;
        const occurrenceIndex = appointment.occurrenceIndex;
        resolvedSeriesId = seriesId;
        resolvedOccurrenceIndex = occurrenceIndex;

        if (seriesId && occurrenceIndex !== undefined) {
          const lockStartMs = Date.now();
          const series = await findSeriesForTrustedTenantLocked(
            this.recurrenceSeriesRepository,
            seriesId,
            trustedTenantId,
          );
          if (!series) {
            return failRecurrence<AppointmentDTO>({
              code: 'RECURRENCE_SERIES_NOT_FOUND',
              message: `Recurrence series '${seriesId}' was not found.`,
              category: 'NOT_FOUND',
            });
          }
          safeEmitRecurrenceEvent(this.observability, {
            eventName: 'recurrence.series_lock.acquired',
            operationType: 'EDIT_SINGLE_OCCURRENCE',
            outcome: 'STARTED',
            tenantId: trustedTenantId,
            actorId,
            seriesId: series.id.toString(),
            appointmentId,
            occurrenceIndex,
            correlationId,
            lockWaitMs: Date.now() - lockStartMs,
            durationMs: Date.now() - startedAt,
            timestamp: this.clock.now().toISOString(),
          });
          appointment.detachFromSeries(this.clock);
          if (series.status === SeriesStatus.ACTIVE) {
            const changed = series.recordModifiedException(
              occurrenceIndex,
              appointment.timeRange.start,
              reason ?? 'Single occurrence manually edited',
              this.clock,
            );
            if (changed) {
              await this.recurrenceSeriesRepository.save(series);
            }
          }
          await this.appointmentRepository.save(appointment);
        } else if (appointment.seriesId || appointment.isDetachedFromSeries) {
          appointment.detachFromSeries(this.clock);
          await this.appointmentRepository.save(appointment);
        }

        if (startTime) {
          const start = new Date(startTime);
          const end = endTime
            ? new Date(endTime)
            : new Date(start.getTime() + appointment.timeRange.duration().toMilliseconds());

          const newRange = TimeRange.create(start, end);
          const targetTherapistId = therapistId ?? appointment.therapistId;
          const targetRoomId = roomId ?? appointment.roomId;

          const conflicts = await this.conflictDetectionService.detectConflicts({
            therapistId: targetTherapistId,
            roomId: targetRoomId,
            clientId: appointment.clientId,
            requestedRange: newRange,
            appointmentType: appointment.type,
            excludeAppointmentId: appointment.id.getValue(),
          });

          if (conflicts.length > 0) {
            const opaqueReasons = conflicts.map((c) => toOpaqueSchedulingConflict(c).reason);
            throw new RecurrenceApplicationException({
              code: 'RECURRENCE_SCHEDULING_CONFLICT',
              message: `Cannot reschedule occurrence due to conflict: ${opaqueReasons.join(', ')}`,
              category: 'CONFLICT',
              metadata: { conflictCount: conflicts.length },
            });
          }

          appointment.reschedule(newRange, this.clock);
          await this.appointmentRepository.save(appointment);
        }

        if (therapistId && therapistId !== appointment.therapistId) {
          appointment.assignTherapist(therapistId, this.clock);
          await this.appointmentRepository.save(appointment);
        }

        if (roomId && roomId !== appointment.roomId) {
          appointment.assignRoom(roomId, this.clock);
          await this.appointmentRepository.save(appointment);
        }

        if (notes) {
          appointment.addNote(command.trustedContext?.actorId ?? 'system', notes, this.clock);
          await this.appointmentRepository.save(appointment);
        }

        return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
      });

      if (!txResult.isSuccess) {
        return emitFailure(txResult);
      }

      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.succeeded',
        operationType: 'EDIT_SINGLE_OCCURRENCE',
        outcome: 'SUCCEEDED',
        tenantId: trustedTenantId,
        actorId,
        seriesId: resolvedSeriesId,
        appointmentId,
        occurrenceIndex: resolvedOccurrenceIndex,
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
