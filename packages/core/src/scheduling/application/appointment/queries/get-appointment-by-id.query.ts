import { Query } from '../../shared/query.interface';
import type { TrustedAppointmentCommandContext } from '../commands/create-appointment.command';

/** Input payload for GetAppointmentByIdQuery */
export interface GetAppointmentByIdQueryInput {
  readonly appointmentId: string;
}

/**
 * CQRS Read Query payload to fetch a single appointment by ID.
 */
export class GetAppointmentByIdQuery implements Query {
  public readonly queryId: string;
  public readonly timestamp: Date;
  public readonly input: GetAppointmentByIdQueryInput;
  public readonly trustedContext?: TrustedAppointmentCommandContext;

  constructor(
    input: GetAppointmentByIdQueryInput,
    queryId?: string,
    timestamp: Date = new Date(),
    trustedContext?: TrustedAppointmentCommandContext,
  ) {
    this.queryId = queryId ?? `qry_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.timestamp = timestamp;
    this.input = input;
    this.trustedContext = trustedContext ? Object.freeze({ ...trustedContext }) : undefined;
    Object.freeze(this);
  }
}
