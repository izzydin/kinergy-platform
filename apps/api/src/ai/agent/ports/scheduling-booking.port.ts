import type { BookingExecutionResult } from '../contracts/scheduling-booking.contract';
import type { PendingBookingOperation } from '../contracts/scheduling-booking-operation.contract';
import type { TrustedGraphExecutionContext } from './langgraph-execution.port';

export const SCHEDULING_BOOKING_PORT = Symbol('ISchedulingBookingPort');

export interface ISchedulingBookingPort {
  executeConfirmedBooking(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<BookingExecutionResult>;

  reconcileOperation?(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<BookingExecutionResult>;
}
