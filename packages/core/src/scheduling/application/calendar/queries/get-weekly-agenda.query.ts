import { Query } from '../../shared/query.interface';
import type { TrustedAppointmentCommandContext } from '../../appointment/commands/create-appointment.command';

export interface GetWeeklyAgendaQueryInput {
  readonly startDate: string | Date;
  readonly therapistId?: string;
  readonly roomId?: string;
  readonly timezone?: string;
}

/**
 * CQRS Read Query retrieving structured 7-day weekly agenda view.
 */
export class GetWeeklyAgendaQuery implements Query {
  public readonly queryId: string;
  public readonly timestamp: Date;
  public readonly input: GetWeeklyAgendaQueryInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: GetWeeklyAgendaQueryInput,
    queryId?: string,
    timestamp: Date = new Date(),
    trustedContext?: TrustedAppointmentCommandContext,
  ) {
    if (!input || !input.startDate) {
      throw new Error('Target startDate is required for GetWeeklyAgendaQuery.');
    }
    this.queryId =
      queryId ?? `qry_weekly_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.timestamp = timestamp;
    this.input = input;
    this.trustedContext = trustedContext ? Object.freeze({ ...trustedContext }) : undefined;
    Object.freeze(this);
  }
}
