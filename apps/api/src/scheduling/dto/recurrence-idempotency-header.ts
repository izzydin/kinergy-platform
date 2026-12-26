import { mapErrorDetailsToHttpException } from '../filters/recurrence-http-error.mapper';

export const RECURRENCE_IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const RECURRENCE_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const RECURRENCE_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Validates the `Idempotency-Key` HTTP header for recurrence commands that require
 * command-level idempotency (Create and EditFuture).
 *
 * - Rejects missing, blank, or array headers with HTTP 400 (`IDEMPOTENCY_KEY_REQUIRED`).
 * - Rejects malformed keys (whitespace, control chars, >128 chars) with HTTP 400 (`RECURRENCE_INVALID_INPUT`).
 * - Rejects unsupported body-supplied `idempotencyKey` fields with HTTP 400 (`RECURRENCE_INVALID_INPUT`).
 * - Never generates a replacement key.
 */
export function validateRecurrenceIdempotencyKeyHeader(
  headerValue: string | string[] | undefined,
  body?: unknown,
): string {
  if (
    body !== null &&
    typeof body === 'object' &&
    Object.prototype.hasOwnProperty.call(body, 'idempotencyKey') &&
    (body as Record<string, unknown>).idempotencyKey !== undefined
  ) {
    throw mapErrorDetailsToHttpException({
      code: 'RECURRENCE_INVALID_INPUT',
      message: `idempotencyKey must be supplied via the '${RECURRENCE_IDEMPOTENCY_KEY_HEADER}' HTTP header, not the request body.`,
      category: 'VALIDATION',
    });
  }

  if (Array.isArray(headerValue)) {
    throw mapErrorDetailsToHttpException({
      code: 'RECURRENCE_INVALID_INPUT',
      message: `Duplicate '${RECURRENCE_IDEMPOTENCY_KEY_HEADER}' headers are not allowed.`,
      category: 'VALIDATION',
    });
  }

  const trimmed = typeof headerValue === 'string' ? headerValue.trim() : '';
  if (!trimmed) {
    throw mapErrorDetailsToHttpException({
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: `A non-empty '${RECURRENCE_IDEMPOTENCY_KEY_HEADER}' HTTP header is required.`,
      category: 'VALIDATION',
    });
  }

  if (
    trimmed.length > RECURRENCE_IDEMPOTENCY_KEY_MAX_LENGTH ||
    !RECURRENCE_IDEMPOTENCY_KEY_PATTERN.test(trimmed)
  ) {
    throw mapErrorDetailsToHttpException({
      code: 'RECURRENCE_INVALID_INPUT',
      message: `Invalid '${RECURRENCE_IDEMPOTENCY_KEY_HEADER}' header: must be 1-${RECURRENCE_IDEMPOTENCY_KEY_MAX_LENGTH} characters matching [A-Za-z0-9._:-].`,
      category: 'VALIDATION',
    });
  }

  return trimmed;
}
