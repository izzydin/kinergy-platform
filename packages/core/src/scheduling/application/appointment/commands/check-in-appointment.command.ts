import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for CheckInAppointmentCommand */
export interface CheckInAppointmentCommandInput {
  readonly appointmentId: string;
  readonly expectedVersion: number;
}

/**
 * CQRS Command payload to check in a client upon arrival at the clinic.
 */
export class CheckInAppointmentCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: CheckInAppointmentCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: CheckInAppointmentCommandInput,
    commandId?: string,
    timestamp: Date = new Date(),
    trustedContext?: TrustedAppointmentCommandContext,
  ) {
    this.commandId = commandId ?? `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.timestamp = timestamp;
    this.input = input;
    this.trustedContext = trustedContext ? Object.freeze({ ...trustedContext }) : undefined;
    Object.freeze(this);
  }
}
