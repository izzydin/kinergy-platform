import { ApplicationErrorCategory } from '../shared/application-result';

export type RecurrenceOperationType =
  | 'CREATE_RECURRENCE_SERIES'
  | 'GENERATE_RECURRING_OCCURRENCES'
  | 'SKIP_RECURRENCE_OCCURRENCE'
  | 'EDIT_SINGLE_OCCURRENCE'
  | 'EDIT_FUTURE_OCCURRENCES'
  | 'CANCEL_RECURRENCE_SERIES';

export type RecurrenceObservabilityOutcome =
  | 'STARTED'
  | 'SUCCEEDED'
  | 'REPLAYED'
  | 'CONFLICT'
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'UNPROCESSABLE'
  | 'RECONCILIATION_REQUIRED'
  | 'INFRASTRUCTURE_FAILED';

export type RecurrenceEventName =
  | 'recurrence.operation.started'
  | 'recurrence.operation.succeeded'
  | 'recurrence.operation.replayed'
  | 'recurrence.operation.failed'
  | 'recurrence.nested_generation.completed'
  | 'recurrence.series_lock.acquired'
  | 'recurrence.idempotency.evaluated';

export interface RecurrenceObservabilityEvent {
  readonly eventName: RecurrenceEventName;
  readonly operationType: RecurrenceOperationType;
  readonly outcome: RecurrenceObservabilityOutcome;
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly seriesId?: string;
  readonly appointmentId?: string;
  readonly occurrenceIndex?: number;
  readonly correlationId?: string;
  readonly parentOperationType?: RecurrenceOperationType;
  readonly idempotencyOperationId?: string;
  readonly errorCode?: string;
  readonly lockWaitMs?: number;
  readonly durationMs: number;
  readonly timestamp: string;
}

export interface RecurrenceObservabilityPort {
  emit(event: RecurrenceObservabilityEvent): void;
}

export const RECURRENCE_OBSERVABILITY_PORT = Symbol('RecurrenceObservabilityPort');

export const NOOP_RECURRENCE_OBSERVABILITY: RecurrenceObservabilityPort = {
  emit: () => undefined,
};

export function mapErrorCategoryToOutcome(
  category?: ApplicationErrorCategory,
): RecurrenceObservabilityOutcome {
  switch (category) {
    case 'VALIDATION':
      return 'VALIDATION_FAILED';
    case 'AUTHENTICATION':
    case 'AUTHORIZATION':
      return 'UNAUTHORIZED';
    case 'NOT_FOUND':
      return 'NOT_FOUND';
    case 'CONFLICT':
      return 'CONFLICT';
    case 'RECONCILIATION_REQUIRED':
      return 'RECONCILIATION_REQUIRED';
    case 'UNPROCESSABLE':
      return 'UNPROCESSABLE';
    case 'INFRASTRUCTURE':
    default:
      return 'INFRASTRUCTURE_FAILED';
  }
}

/**
 * Strict allowlist projection ensuring no PII, free-text reasons/notes, raw idempotency keys,
 * fingerprints, SQL parameters, or arbitrary exception messages can ever be emitted.
 */
export function sanitizeRecurrenceObservabilityEvent(
  event: RecurrenceObservabilityEvent,
): RecurrenceObservabilityEvent {
  return {
    eventName: event.eventName,
    operationType: event.operationType,
    outcome: event.outcome,
    ...(event.tenantId ? { tenantId: event.tenantId } : {}),
    ...(event.actorId ? { actorId: event.actorId } : {}),
    ...(event.seriesId ? { seriesId: event.seriesId } : {}),
    ...(event.appointmentId ? { appointmentId: event.appointmentId } : {}),
    ...(event.occurrenceIndex !== undefined ? { occurrenceIndex: event.occurrenceIndex } : {}),
    ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    ...(event.parentOperationType ? { parentOperationType: event.parentOperationType } : {}),
    ...(event.idempotencyOperationId
      ? { idempotencyOperationId: event.idempotencyOperationId }
      : {}),
    ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    ...(event.lockWaitMs !== undefined ? { lockWaitMs: event.lockWaitMs } : {}),
    durationMs: Math.max(0, Math.round(event.durationMs)),
    timestamp: event.timestamp,
  };
}

/**
 * Emits a sanitized observability event while swallowing any telemetry failure so logging
 * errors never alter business outcomes or prevent transaction rollback.
 */
export function safeEmitRecurrenceEvent(
  port: RecurrenceObservabilityPort | undefined,
  event: RecurrenceObservabilityEvent,
): void {
  if (!port) {
    return;
  }
  try {
    port.emit(sanitizeRecurrenceObservabilityEvent(event));
  } catch {
    // Telemetry failures must never affect business execution or transaction rollback
  }
}
