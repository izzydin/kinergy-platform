import { Command } from '../../shared/command.interface';
import type { TrustedAppointmentCommandContext } from './create-appointment.command';

/** Input payload for RescheduleAppointmentCommand */
export interface RescheduleAppointmentCommandInput {
  readonly appointmentId: string;
  readonly newStartTime: string;
  readonly newEndTime: string;
  readonly expectedVersion: number;
  readonly newRoomId?: string;
  readonly requiredCapacity?: number;
  readonly requiredFeatures?: string[];
}

/**
 * CQRS Command payload to reschedule an existing appointment to a new time range.
 */
export class RescheduleAppointmentCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;
  public readonly input: RescheduleAppointmentCommandInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: RescheduleAppointmentCommandInput,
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
