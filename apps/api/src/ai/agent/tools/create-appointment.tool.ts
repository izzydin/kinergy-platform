import { Inject, Injectable } from '@nestjs/common';
import {
  BookingExecutionResult,
  CreateAppointmentToolInput,
  createAppointmentToolInputSchema,
  createAppointmentToolOutputSchema,
} from '../contracts/scheduling-booking.contract';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { ISchedulingBookingPort, SCHEDULING_BOOKING_PORT } from '../ports/scheduling-booking.port';

/**
 * Confirmation-gated appointment creation tool (AI-13.6.4).
 *
 * Accepts ONLY a validated, confirmed PendingBookingOperation and delegates
 * execution to ISchedulingBookingPort. Never exposed to unrestricted LLM calls.
 */
@Injectable()
export class CreateAppointmentToolHandler implements ISchedulingToolHandler<
  CreateAppointmentToolInput,
  BookingExecutionResult
> {
  public readonly definition: SchedulingToolDefinition<
    CreateAppointmentToolInput,
    BookingExecutionResult
  > = {
    name: 'create_appointment',
    description:
      'Confirmation-gated appointment creation tool. Requires an explicitly confirmed, unexpired PendingBookingOperation and trusted backend execution context.',
    accessMode: 'MUTATING',
    requiredPermissions: ['appointments.create'],
    requiresConfirmation: true,
    inputSchema: createAppointmentToolInputSchema,
    outputSchema: createAppointmentToolOutputSchema,
  };

  constructor(
    @Inject(SCHEDULING_BOOKING_PORT)
    private readonly bookingPort: ISchedulingBookingPort,
  ) {}

  public async execute(
    input: CreateAppointmentToolInput,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<BookingExecutionResult> {
    return this.bookingPort.executeConfirmedBooking({
      operation: input.operation,
      trustedContext,
    });
  }
}
