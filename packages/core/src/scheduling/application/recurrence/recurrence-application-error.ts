import {
  ApplicationErrorCategory,
  ApplicationErrorDetails,
  ApplicationResult,
} from '../shared/application-result';
import {
  AppointmentConflictException,
  BookingWindowViolationException,
  ClientUnavailableException,
  DuplicateOccurrenceException,
  IdempotencyKeyRequiredException,
  IdempotencyKeyReuseException,
  IdempotencyOperationInProgressException,
  IdempotencyReconciliationRequiredException,
  InvalidAppointmentTransitionException,
  InvalidDurationException,
  InvalidTimeRangeException,
  OccurrenceAlreadyModifiedException,
  OptimisticLockException,
  RoomUnavailableException,
  SchedulingDomainException,
  TherapistUnavailableException,
  WorkingHoursViolationException,
} from '../../domain/exceptions';

export const GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE =
  'An unexpected error occurred while processing the recurrence operation.';

export class RecurrenceApplicationException extends Error {
  public readonly details: ApplicationErrorDetails;

  constructor(details: ApplicationErrorDetails) {
    super(details.message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'RecurrenceApplicationException';
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function failRecurrence<T>(details: ApplicationErrorDetails): ApplicationResult<T> {
  return ApplicationResult.fail<T>(details.message, details);
}

function classifyDomainExceptionCategory(
  error: SchedulingDomainException,
): ApplicationErrorCategory {
  if (error instanceof IdempotencyKeyRequiredException) {
    return 'VALIDATION';
  }
  if (error instanceof IdempotencyReconciliationRequiredException) {
    return 'RECONCILIATION_REQUIRED';
  }
  if (
    error instanceof IdempotencyKeyReuseException ||
    error instanceof IdempotencyOperationInProgressException ||
    error instanceof DuplicateOccurrenceException ||
    error instanceof OccurrenceAlreadyModifiedException ||
    error instanceof OptimisticLockException ||
    error instanceof AppointmentConflictException ||
    error instanceof TherapistUnavailableException ||
    error instanceof RoomUnavailableException ||
    error instanceof ClientUnavailableException
  ) {
    return 'CONFLICT';
  }
  if (
    error instanceof InvalidAppointmentTransitionException ||
    error instanceof InvalidDurationException ||
    error instanceof InvalidTimeRangeException ||
    error instanceof WorkingHoursViolationException ||
    error instanceof BookingWindowViolationException
  ) {
    return 'UNPROCESSABLE';
  }
  return 'VALIDATION';
}

function extractSafeDomainMetadata(
  error: SchedulingDomainException,
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (error instanceof DuplicateOccurrenceException) {
    const meta: Record<string, string | number | boolean> = {};
    if (error.seriesId !== undefined) meta.seriesId = error.seriesId;
    if (error.occurrenceIndex !== undefined) meta.occurrenceIndex = error.occurrenceIndex;
    return Object.keys(meta).length > 0 ? meta : undefined;
  }
  if (error instanceof OccurrenceAlreadyModifiedException) {
    return { seriesId: error.seriesId, occurrenceIndex: error.occurrenceIndex };
  }
  return undefined;
}

export function toRecurrenceApplicationFailure<T>(error: unknown): ApplicationResult<T> {
  if (error instanceof RecurrenceApplicationException) {
    return ApplicationResult.fail<T>(error.message, error.details);
  }

  if (error instanceof SchedulingDomainException) {
    return ApplicationResult.fail<T>(error.message, {
      code: error.code,
      message: error.message,
      category: classifyDomainExceptionCategory(error),
      metadata: extractSafeDomainMetadata(error),
      cause: error,
    });
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  return ApplicationResult.fail<T>(rawMessage, {
    code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
    message: GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
    category: 'INFRASTRUCTURE',
    cause: error,
  });
}

export function throwPropagatedRecurrenceFailure(
  result: ApplicationResult<unknown>,
  fallbackCode = 'RECURRENCE_UNPROCESSABLE',
  fallbackCategory: ApplicationErrorCategory = 'UNPROCESSABLE',
): never {
  const details = result.getErrorDetails();
  if (details) {
    throw new RecurrenceApplicationException(details);
  }
  throw new RecurrenceApplicationException({
    code: fallbackCode,
    message: result.getError(),
    category: fallbackCategory,
  });
}

/**
 * Executes a synchronous domain value-object factory for user-controlled recurrence input.
 * Preserves existing SchedulingDomainException / RecurrenceApplicationException instances and
 * wraps untyped input-validation Errors from legacy VO factories as RECURRENCE_INVALID_INPUT.
 */
export function runRecurrenceInputValidation<T>(factory: () => T): T {
  try {
    return factory();
  } catch (error: unknown) {
    if (
      error instanceof RecurrenceApplicationException ||
      error instanceof SchedulingDomainException
    ) {
      throw error;
    }
    const message = error instanceof Error ? error.message : 'Invalid recurrence input.';
    throw new RecurrenceApplicationException({
      code: 'RECURRENCE_INVALID_INPUT',
      message,
      category: 'VALIDATION',
      cause: error,
    });
  }
}
