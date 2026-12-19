import type {
  CancelExecutionResult,
  RescheduleExecutionResult,
} from '../contracts/scheduling-modification-execution.contract';
import type {
  PendingCancelOperation,
  PendingRescheduleOperation,
} from '../contracts/scheduling-modification-operation.contract';
import type { TrustedGraphExecutionContext } from './langgraph-execution.port';

export const SCHEDULING_MODIFICATION_EXECUTION_PORT = Symbol(
  'ISchedulingModificationExecutionPort',
);

export interface ISchedulingModificationExecutionPort {
  executeConfirmedReschedule(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<RescheduleExecutionResult>;

  executeConfirmedCancel(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<CancelExecutionResult>;

  reconcileRescheduleOperation(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<RescheduleExecutionResult>;

  reconcileCancelOperation(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<CancelExecutionResult>;
}
