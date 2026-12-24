import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for MarkNoShowCommand */
export interface MarkNoShowCommandInput {
  readonly appointmentId: string;
  readonly expectedVersion: number;
  readonly reason?: string;
}

/**
 * CQRS Command payload to tag an appointment as NO_SHOW.
 */
export class MarkNoShowCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: MarkNoShowCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: MarkNoShowCommandInput,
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
