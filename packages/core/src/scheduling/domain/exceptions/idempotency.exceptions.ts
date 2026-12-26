import { SchedulingDomainException } from './scheduling.exception';

export class IdempotencyKeyRequiredException extends SchedulingDomainException {
  public readonly code = 'IDEMPOTENCY_KEY_REQUIRED';

  constructor(operationType: string) {
    super(`A non-empty idempotencyKey is required for '${operationType}'.`);
  }
}

export class IdempotencyKeyReuseException extends SchedulingDomainException {
  public readonly code = 'IDEMPOTENCY_KEY_REUSE_CONFLICT';

  constructor(operationType: string, idempotencyKey: string) {
    super(
      `Idempotency key '${idempotencyKey}' was already used for '${operationType}' with different parameters.`,
    );
  }
}

export class IdempotencyOperationInProgressException extends SchedulingDomainException {
  public readonly code = 'IDEMPOTENCY_OPERATION_IN_PROGRESS';

  constructor(operationType: string, idempotencyKey: string) {
    super(
      `Recurrence operation '${operationType}' for idempotency key '${idempotencyKey}' is currently in progress.`,
    );
  }
}

export class IdempotencyReconciliationRequiredException extends SchedulingDomainException {
  public readonly code = 'IDEMPOTENCY_RECONCILIATION_REQUIRED';

  constructor(operationType: string, idempotencyKey: string) {
    super(
      `Recurrence operation '${operationType}' for idempotency key '${idempotencyKey}' has an ambiguous outcome and requires reconciliation before retry.`,
    );
  }
}
