import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for AddAppointmentNoteCommand */
export interface AddAppointmentNoteCommandInput {
  readonly appointmentId: string;
  readonly authorId: string;
  readonly noteText: string;
  readonly expectedVersion: number;
}

/**
 * CQRS Command payload to append an operational note to an appointment.
 */
export class AddAppointmentNoteCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: AddAppointmentNoteCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: AddAppointmentNoteCommandInput,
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
