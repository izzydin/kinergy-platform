import type {
  AvailabilityCheckResult,
  CheckAppointmentAvailabilityInput,
} from '../contracts/scheduling-availability.contract';
import type { TrustedGraphExecutionContext } from './langgraph-execution.port';

export const SCHEDULING_AVAILABILITY_PORT = Symbol('ISchedulingAvailabilityPort');

/**
 * Read-only application boundary for checking kinesiology appointment availability.
 * Never reserves, locks, or mutates appointments.
 */
export interface ISchedulingAvailabilityPort {
  checkAvailability(params: {
    readonly input: CheckAppointmentAvailabilityInput;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AvailabilityCheckResult>;
}
