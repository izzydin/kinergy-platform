import { Inject, Injectable } from '@nestjs/common';
import {
  AvailabilityCheckResult,
  CheckAppointmentAvailabilityInput,
  DEFAULT_AVAILABILITY_SLOTS_LIMIT,
  MAX_AVAILABILITY_SLOTS_LIMIT,
} from '../contracts/scheduling-availability.contract';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
  checkAppointmentAvailabilityToolInputSchema,
  checkAppointmentAvailabilityToolOutputSchema,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  ISchedulingAvailabilityPort,
  SCHEDULING_AVAILABILITY_PORT,
} from '../ports/scheduling-availability.port';

/**
 * Approved read-only scheduling tool that queries available kinesiology appointment
 * slots through Kynergy's ISchedulingAvailabilityPort application capability (AI-13.5.3).
 *
 * Returned slots are informational point-in-time snapshots only and never reserve,
 * lock, or create appointments.
 */
@Injectable()
export class CheckAppointmentAvailabilityToolHandler implements ISchedulingToolHandler<
  CheckAppointmentAvailabilityInput,
  AvailabilityCheckResult
> {
  public readonly definition: SchedulingToolDefinition<
    CheckAppointmentAvailabilityInput,
    AvailabilityCheckResult
  > = {
    name: 'check_appointment_availability',
    description:
      'Read-only lookup of available kinesiology appointment slots for a resolved therapist, date, and service type. Returned slots are informational only and do not reserve or create appointments.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['appointments.read'],
    requiresConfirmation: false,
    inputSchema: checkAppointmentAvailabilityToolInputSchema,
    outputSchema: checkAppointmentAvailabilityToolOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_AVAILABILITY_PORT)
    private readonly availabilityPort: ISchedulingAvailabilityPort,
  ) {}

  public async execute(
    input: CheckAppointmentAvailabilityInput,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<AvailabilityCheckResult> {
    const requestedLimit = Math.min(
      Math.max(1, input.maxSlots ?? DEFAULT_AVAILABILITY_SLOTS_LIMIT),
      MAX_AVAILABILITY_SLOTS_LIMIT,
    );

    const result = await this.availabilityPort.checkAvailability({
      input: {
        ...input,
        maxSlots: requestedLimit,
      },
      trustedContext,
    });

    if (result.slots.length <= requestedLimit) {
      return result;
    }

    return {
      ...result,
      slots: result.slots.slice(0, requestedLimit),
      truncated: true,
    };
  }
}
