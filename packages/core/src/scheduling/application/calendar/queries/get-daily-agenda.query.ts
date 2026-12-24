import { Query } from '../../shared/query.interface';
import type { TrustedAppointmentCommandContext } from '../../appointment/commands/create-appointment.command';

export interface GetDailyAgendaQueryInput {
  readonly date: string | Date;
  readonly therapistId?: string;
  readonly roomId?: string;
  readonly timezone?: string;
}

/**
 * CQRS Read Query retrieving structured daily agenda grid view.
 */
export class GetDailyAgendaQuery implements Query {
  public readonly queryId: string;
  public readonly timestamp: Date;
  public readonly input: GetDailyAgendaQueryInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: GetDailyAgendaQueryInput,
    queryId?: string,
    timestamp: Date = new Date(),
    trustedContext?: TrustedAppointmentCommandContext,
  ) {
    if (!input || !input.date) {
      throw new Error('Target date is required for GetDailyAgendaQuery.');
    }
    this.queryId =
      queryId ?? `qry_daily_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.timestamp = timestamp;
    this.input = input;
    this.trustedContext = trustedContext ? Object.freeze({ ...trustedContext }) : undefined;
    Object.freeze(this);
  }
}
