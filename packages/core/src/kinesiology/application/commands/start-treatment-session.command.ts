import { Command } from '../shared/command.interface';
import { TrustedKinesiologyCommandContext } from '../shared/tenant-session-lookup';

export interface StartTreatmentSessionInput {
  readonly sessionId: string;
}

/**
 * CQRS Command to transition a SCHEDULED TreatmentSession to IN_PROGRESS.
 */
export class StartTreatmentSessionCommand implements Command {
  public readonly commandId: string;
  public readonly timestamp: Date;

  constructor(
    public readonly input: StartTreatmentSessionInput,
    commandId?: string,
    timestamp: Date = new Date(),
    public readonly trustedContext?: TrustedKinesiologyCommandContext,
  ) {
    this.commandId = commandId ?? `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.timestamp = timestamp;
    Object.freeze(this);
  }
}
