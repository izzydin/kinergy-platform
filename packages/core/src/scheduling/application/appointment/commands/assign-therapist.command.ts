import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for AssignTherapistCommand */
export interface AssignTherapistCommandInput {
  readonly appointmentId: string;
  readonly newTherapistId: string;
  readonly expectedVersion: number;
}

/**
 * CQRS Command payload to assign or reassign a therapist to an appointment.
 */
export class AssignTherapistCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: AssignTherapistCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: AssignTherapistCommandInput,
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
