import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  findAppointmentForTrustedTenant,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { AssignRoomCommand } from '../commands/assign-room.command';
import { AppointmentDTO } from '../dtos/appointment.dto';
import { AppointmentMapper } from '../mappers/appointment.mapper';
import { AppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { RoomRepository } from '../../../domain/repositories/room.repository';
import { RoomAvailabilitySpecification } from '../../../domain/specifications/room-availability.specification';
import { ConflictDetectionService } from '../../../domain/services/conflict-detection.service';
import { Clock } from '../../../domain/shared/clock';
import { AppointmentId } from '../../../domain/appointment/appointment-id.vo';
import { RoomId } from '../../../domain/room/room-id.vo';
import { AppointmentConflictException } from '../../../domain/exceptions/appointment-conflict.exception';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';

/**
 * CQRS Command Handler executing room reassignment workflows.
 */
export class AssignRoomHandler implements CommandHandler<
  AssignRoomCommand,
  ApplicationResult<AppointmentDTO>
> {
  constructor(
    private readonly appointmentRepository: AppointmentRepository,
    private readonly roomRepository: RoomRepository,
    private readonly conflictDetectionService: ConflictDetectionService,
    private readonly roomAvailabilitySpec: RoomAvailabilitySpecification,
    private readonly clock: Clock,
  ) {}

  /** Executes room reassignment with suitability and conflict checks */
  public async execute(command: AssignRoomCommand): Promise<ApplicationResult<AppointmentDTO>> {
    try {
      const tenantId = requireTrustedTenantId(command.trustedContext);
      if (!tenantId) {
        return ApplicationResult.fail('Trusted tenant context is required.');
      }
      const { input } = command;
      const apptId = AppointmentId.create(input.appointmentId);
      const appointment = await findAppointmentForTrustedTenant(
        this.appointmentRepository,
        apptId,
        tenantId,
      );

      if (!appointment) {
        return ApplicationResult.fail(`Appointment with ID '${input.appointmentId}' not found.`);
      }

      if (appointment.version !== input.expectedVersion) {
        return ApplicationResult.fail(
          `Concurrency version mismatch: expected ${input.expectedVersion}, but aggregate is at version ${appointment.version}.`,
        );
      }

      if (
        appointment.status === AppointmentStatus.COMPLETED ||
        appointment.status === AppointmentStatus.CANCELLED ||
        appointment.status === AppointmentStatus.NO_SHOW
      ) {
        return ApplicationResult.fail(
          `Cannot assign room to appointment in terminal '${appointment.status}' status.`,
        );
      }

      // Check room specifications (capacity, features, status)
      const roomId = RoomId.create(input.newRoomId);
      const room = await this.roomRepository.findById(roomId);
      if (room) {
        const isSuitable = this.roomAvailabilitySpec.isSatisfiedBy({
          room,
          range: appointment.timeRange,
          requiredCapacity: input.requiredCapacity,
          requiredFeatures: input.requiredFeatures,
        });

        if (!isSuitable) {
          return ApplicationResult.fail(
            `Room '${input.newRoomId}' does not satisfy availability or required specifications.`,
          );
        }
      }

      // Check conflicts
      const conflicts = await this.conflictDetectionService.detectConflicts({
        therapistId: appointment.therapistId,
        roomId: input.newRoomId,
        clientId: appointment.clientId,
        requestedRange: appointment.timeRange,
        excludeAppointmentId: appointment.id.getValue(),
      });

      if (conflicts.length > 0) {
        throw new AppointmentConflictException(conflicts);
      }

      appointment.assignRoom(input.newRoomId, this.clock);
      await this.appointmentRepository.save(appointment);

      return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
    } catch (err: unknown) {
      if (err instanceof AppointmentConflictException) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return ApplicationResult.fail(message);
    }
  }
}
