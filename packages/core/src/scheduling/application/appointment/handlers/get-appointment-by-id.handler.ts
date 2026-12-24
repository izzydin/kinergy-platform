import { QueryHandler } from '../../shared/query-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  findAppointmentForTrustedTenant,
  requireTrustedTenantId,
} from '../../shared/tenant-appointment-lookup';
import { GetAppointmentByIdQuery } from '../queries/get-appointment-by-id.query';
import { AppointmentDTO } from '../dtos/appointment.dto';
import { AppointmentMapper } from '../mappers/appointment.mapper';
import { AppointmentRepository } from '../../../domain/repositories/appointment.repository';

/**
 * CQRS Query Handler retrieving a single appointment by ID.
 */
export class GetAppointmentByIdHandler implements QueryHandler<
  GetAppointmentByIdQuery,
  ApplicationResult<AppointmentDTO>
> {
  constructor(private readonly appointmentRepository: AppointmentRepository) {}

  /** Executes read query by AppointmentId */
  public async execute(query: GetAppointmentByIdQuery): Promise<ApplicationResult<AppointmentDTO>> {
    try {
      const tenantId = requireTrustedTenantId(query.trustedContext);
      if (!tenantId) {
        return ApplicationResult.fail('Trusted tenant context is required.');
      }

      const appointment = await findAppointmentForTrustedTenant(
        this.appointmentRepository,
        query.input.appointmentId,
        tenantId,
      );
      if (!appointment) {
        return ApplicationResult.fail(
          `Appointment with ID '${query.input.appointmentId}' not found.`,
        );
      }

      return ApplicationResult.ok(AppointmentMapper.toDTO(appointment));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return ApplicationResult.fail(message);
    }
  }
}
