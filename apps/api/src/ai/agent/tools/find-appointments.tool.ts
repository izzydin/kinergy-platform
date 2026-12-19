import { Inject, Injectable } from '@nestjs/common';
import {
  AppointmentDiscoveryQuery,
  AppointmentDiscoveryResult,
} from '../contracts/scheduling-appointment-discovery.contract';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
  findAppointmentsToolInputSchema,
  findAppointmentsToolOutputSchema,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  ISchedulingAppointmentDiscoveryPort,
  SCHEDULING_APPOINTMENT_DISCOVERY_PORT,
} from '../ports/scheduling-appointment-discovery.port';

/**
 * Approved read-only scheduling tool that discovers existing appointments
 * within the authenticated actor's authorized tenant/facility scope (AI-13.7.2).
 */
@Injectable()
export class FindAppointmentsToolHandler implements ISchedulingToolHandler<
  AppointmentDiscoveryQuery,
  AppointmentDiscoveryResult
> {
  public readonly definition: SchedulingToolDefinition<
    AppointmentDiscoveryQuery,
    AppointmentDiscoveryResult
  > = {
    name: 'find_appointments',
    description:
      'Read-only lookup of existing kinesiology appointments by resolved client, professional, appointment ID, or bounded date range. Never modifies appointments.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['appointments.read'],
    requiresConfirmation: false,
    inputSchema: findAppointmentsToolInputSchema,
    outputSchema: findAppointmentsToolOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_APPOINTMENT_DISCOVERY_PORT)
    private readonly discoveryPort: ISchedulingAppointmentDiscoveryPort,
  ) {}

  public async execute(
    input: AppointmentDiscoveryQuery,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<AppointmentDiscoveryResult> {
    return await this.discoveryPort.discoverAppointments({
      query: input,
      trustedContext,
    });
  }
}
