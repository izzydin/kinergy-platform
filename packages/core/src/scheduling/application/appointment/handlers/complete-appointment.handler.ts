import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  findAppointmentForTrustedTenant,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { CompleteAppointmentCommand } from '../commands/complete-appointment.command';
import { AppointmentDTO } from '../dtos/appointment.dto';
import { AppointmentMapper } from '../mappers/appointment.mapper';
import { AppointmentRepository } from '../../../domain/repositories/appointment.repository';
import { Clock } from '../../../domain/shared/clock';
import { AppointmentId } from '../../../domain/appointment/appointment-id.vo';
import { AppointmentStatus } from '../../../domain/value-objects/appointment-status.enum';

/**
 * CQRS Command Handler executing appointment completion transitions.
 */
export class CompleteAppointmentHandler implements CommandHandler<
  CompleteAppointmentCommand,
  ApplicationResult<AppointmentDTO>
> {
  constructor(
    private readonly appointmentRepository: AppointmentRepository,
    private readonly clock: Clock,
  ) {}

  /** Executes appointment completion transition */
  public async execute(
    command: CompleteAppointmentCommand,
  ): Promise<ApplicationResult<AppointmentDTO>> {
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

      if (appointment.status === AppointmentStatus.COMPLETED) {
        return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
      }

      if (appointment.version !== input.expectedVersion) {
        return ApplicationResult.fail(
          `Concurrency version mismatch: expected ${input.expectedVersion}, but aggregate is at version ${appointment.version}.`,
        );
      }

      appointment.complete(this.clock);
      await this.appointmentRepository.save(appointment);

      return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return ApplicationResult.fail(message);
    }
  }
}
