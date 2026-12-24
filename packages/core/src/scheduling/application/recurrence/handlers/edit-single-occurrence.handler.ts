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
  toOpaqueSchedulingConflict,
} from '../../shared/tenant-appointment-lookup';
import { EditSingleOccurrenceCommand } from '../commands/edit-single-occurrence.command';
import { AppointmentDTO } from '../../appointment/dtos/appointment.dto';
import { AppointmentMapper } from '../../appointment/mappers/appointment.mapper';
import { AppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { TimeRange } from '../../../domain/value-objects/time-range.vo';
import { Clock, SystemClock } from '../../../domain/shared/clock';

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
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for EditSingleOccurrenceHandler.');
    }
  }

  public async execute(
    _command: EditSingleOccurrenceCommand,
  ): Promise<ApplicationResult<AppointmentDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: EditSingleOccurrenceCommand,
  ): Promise<ApplicationResult<AppointmentDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to edit a recurrence occurrence.',
        );
      }

      const trustedTenantId = requireTrustedTenantId(command.trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to edit a recurrence occurrence.',
        );
      }

      const { appointmentId, startTime, endTime, therapistId, roomId, notes, reason } =
        command.input;

      return await this.unitOfWork.executeInTransaction(async () => {
        const appointment = await findAppointmentForTrustedTenant(
          this.appointmentRepository,
          appointmentId,
          trustedTenantId,
        );
        if (!appointment) {
          return ApplicationResult.fail(`Appointment '${appointmentId}' was not found.`);
        }

        const seriesId = appointment.seriesId;
        const occurrenceIndex = appointment.occurrenceIndex;

        appointment.detachFromSeries(this.clock);

        if (seriesId && occurrenceIndex !== undefined) {
          const series = await findSeriesForTrustedTenant(
            this.recurrenceSeriesRepository,
            seriesId,
            trustedTenantId,
          );
          if (!series) {
            return ApplicationResult.fail(`Recurrence series '${seriesId}' was not found.`);
          }
          series.recordModifiedException(
            occurrenceIndex,
            appointment.timeRange.start,
            reason ?? 'Single occurrence manually edited',
            this.clock,
          );
          await this.recurrenceSeriesRepository.save(series);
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
            throw new Error(
              `Cannot reschedule occurrence due to conflict: ${conflicts.map((c) => toOpaqueSchedulingConflict(c).reason).join(', ')}`,
            );
          }

          appointment.reschedule(newRange, this.clock);
        }

        if (therapistId && therapistId !== appointment.therapistId) {
          appointment.assignTherapist(therapistId, this.clock);
        }

        if (roomId && roomId !== appointment.roomId) {
          appointment.assignRoom(roomId, this.clock);
        }

        if (notes) {
          appointment.addNote(command.trustedContext?.actorId ?? 'system', notes, this.clock);
        }

        await this.appointmentRepository.save(appointment);

        return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
