import type {
  AppointmentDiscoveryQuery,
  AppointmentDiscoveryResult,
} from '../contracts/scheduling-appointment-discovery.contract';
import type { TrustedGraphExecutionContext } from './langgraph-execution.port';

export const SCHEDULING_APPOINTMENT_DISCOVERY_PORT = Symbol('ISchedulingAppointmentDiscoveryPort');

export interface ISchedulingAppointmentDiscoveryPort {
  discoverAppointments(params: {
    readonly query: AppointmentDiscoveryQuery;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AppointmentDiscoveryResult>;
}
