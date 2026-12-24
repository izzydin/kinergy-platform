import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for UpdateAppointmentCommand */
export interface UpdateAppointmentCommandInput {
  readonly appointmentId: string;
  readonly expectedVersion: number;
  readonly newTimeRange?: {
    readonly startTime: string;
    readonly endTime: string;
  };
  readonly newTherapistId?: string;
  readonly newRoomId?: string;
}

/**
 * CQRS Command payload to update an existing appointment's schedule, therapist, or room.
 */
export class UpdateAppointmentCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: UpdateAppointmentCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: UpdateAppointmentCommandInput,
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
