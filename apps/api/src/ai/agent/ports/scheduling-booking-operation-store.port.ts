import type {
  BookingOperationLifecycleStatus,
  PendingBookingOperation,
} from '../contracts/scheduling-booking-operation.contract';
import type {
  PendingCancelOperation,
  PendingRescheduleOperation,
} from '../contracts/scheduling-modification-operation.contract';
import type { TrustedGraphExecutionContext } from './langgraph-execution.port';

export type DurableOperationInput =
  PendingBookingOperation | PendingRescheduleOperation | PendingCancelOperation;

export const SCHEDULING_BOOKING_OPERATION_STORE_PORT = Symbol(
  'ISchedulingBookingOperationStorePort',
);

export interface DurableBookingOperationRecord {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly facilityId: string | null;
  readonly actorId: string;
  readonly conversationId: string;
  readonly proposalHash: string;
  readonly status: BookingOperationLifecycleStatus;
  readonly appointmentId: string | null;
  readonly appointmentStatus: string | null;
  readonly errorCode: string | null;
  readonly message: string | null;
}

export type AcquireOperationOutcome =
  | { readonly outcome: 'ACQUIRED' }
  | {
      readonly outcome: 'ALREADY_SUCCEEDED';
      readonly appointmentId: string | null;
      readonly appointmentStatus: string | null;
    }
  | { readonly outcome: 'IN_FLIGHT' }
  | { readonly outcome: 'PAYLOAD_MISMATCH' }
  | { readonly outcome: 'OUTCOME_UNKNOWN' };

export interface ISchedulingBookingOperationStorePort {
  acquireForExecution(params: {
    readonly operation: DurableOperationInput;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AcquireOperationOutcome>;

  recordOutcome(params: {
    readonly operationId: string;
    readonly proposalHash: string;
    readonly status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN';
    readonly appointmentId: string | null;
    readonly appointmentStatus: string | null;
    readonly errorCode: string | null;
    readonly message: string | null;
  }): Promise<void>;

  getOperationRecord(params: {
    readonly operationId: string;
    readonly tenantId: string;
  }): Promise<DurableBookingOperationRecord | null>;

  withSlotLock<T>(
    params: {
      readonly therapistId: string;
      readonly roomId: string;
      readonly startTimeIso: string;
    },
    fn: () => Promise<T>,
  ): Promise<T>;
}
