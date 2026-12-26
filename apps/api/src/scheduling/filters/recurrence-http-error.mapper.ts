import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  ApplicationErrorDetails,
  ApplicationResult,
  GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
} from '@kinergy-platform/core';

const CODE_TO_STATUS: Readonly<Record<string, HttpStatus>> = {
  IDEMPOTENCY_KEY_REQUIRED: HttpStatus.BAD_REQUEST,
  RECURRENCE_INVALID_INPUT: HttpStatus.BAD_REQUEST,
  TRUSTED_CONTEXT_REQUIRED: HttpStatus.UNAUTHORIZED,
  RECURRENCE_DISABLED: HttpStatus.FORBIDDEN,
  RECURRENCE_SERIES_NOT_FOUND: HttpStatus.NOT_FOUND,
  APPOINTMENT_NOT_FOUND: HttpStatus.NOT_FOUND,
  IDEMPOTENCY_KEY_REUSE_CONFLICT: HttpStatus.CONFLICT,
  IDEMPOTENCY_OPERATION_IN_PROGRESS: HttpStatus.CONFLICT,
  IDEMPOTENCY_RECONCILIATION_REQUIRED: HttpStatus.CONFLICT,
  DUPLICATE_RECURRENCE_OCCURRENCE: HttpStatus.CONFLICT,
  RECURRENCE_OCCURRENCE_ALREADY_MODIFIED: HttpStatus.CONFLICT,
  OPTIMISTIC_LOCK_CONFLICT: HttpStatus.CONFLICT,
  APPOINTMENT_CONFLICT: HttpStatus.CONFLICT,
  THERAPIST_UNAVAILABLE: HttpStatus.CONFLICT,
  ROOM_UNAVAILABLE: HttpStatus.CONFLICT,
  CLIENT_UNAVAILABLE: HttpStatus.CONFLICT,
  RECURRENCE_SCHEDULING_CONFLICT: HttpStatus.CONFLICT,
  RECURRENCE_UNSAFE_OWNERSHIP: HttpStatus.CONFLICT,
  RECURRENCE_LIFECYCLE_CONFLICT: HttpStatus.UNPROCESSABLE_ENTITY,
  INVALID_APPOINTMENT_TRANSITION: HttpStatus.UNPROCESSABLE_ENTITY,
  INVALID_DURATION: HttpStatus.UNPROCESSABLE_ENTITY,
  INVALID_TIME_RANGE: HttpStatus.UNPROCESSABLE_ENTITY,
  WORKING_HOURS_VIOLATION: HttpStatus.UNPROCESSABLE_ENTITY,
  BOOKING_WINDOW_VIOLATION: HttpStatus.UNPROCESSABLE_ENTITY,
  RECURRENCE_INFRASTRUCTURE_ERROR: HttpStatus.INTERNAL_SERVER_ERROR,
};

function statusFromCategory(details: ApplicationErrorDetails): HttpStatus {
  switch (details.category) {
    case 'VALIDATION':
      return HttpStatus.BAD_REQUEST;
    case 'AUTHENTICATION':
      return HttpStatus.UNAUTHORIZED;
    case 'AUTHORIZATION':
      return HttpStatus.FORBIDDEN;
    case 'NOT_FOUND':
      return HttpStatus.NOT_FOUND;
    case 'CONFLICT':
    case 'RECONCILIATION_REQUIRED':
      return HttpStatus.CONFLICT;
    case 'UNPROCESSABLE':
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case 'INFRASTRUCTURE':
    default:
      return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}

export function buildSafeHttpErrorPayload(details: ApplicationErrorDetails, status: HttpStatus) {
  const isServerError = status >= HttpStatus.INTERNAL_SERVER_ERROR;
  return {
    statusCode: status,
    code: details.code,
    message: isServerError ? GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE : details.message,
    ...(details.metadata && !isServerError ? { metadata: details.metadata } : {}),
  };
}

export function mapErrorDetailsToHttpException(details: ApplicationErrorDetails): HttpException {
  const status = CODE_TO_STATUS[details.code] ?? statusFromCategory(details);
  const payload = buildSafeHttpErrorPayload(details, status);

  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return new BadRequestException(payload);
    case HttpStatus.UNAUTHORIZED:
      return new UnauthorizedException(payload);
    case HttpStatus.FORBIDDEN:
      return new ForbiddenException(payload);
    case HttpStatus.NOT_FOUND:
      return new NotFoundException(payload);
    case HttpStatus.CONFLICT:
      return new ConflictException(payload);
    case HttpStatus.UNPROCESSABLE_ENTITY:
      return new UnprocessableEntityException(payload);
    case HttpStatus.INTERNAL_SERVER_ERROR:
    default:
      return new InternalServerErrorException(payload);
  }
}

export function mapRecurrenceFailureToHttpException(
  result: ApplicationResult<unknown>,
): HttpException {
  if (result.isSuccess) {
    throw new Error('Cannot map a successful ApplicationResult to an HttpException.');
  }
  const details = result.getErrorDetails();
  if (!details) {
    return new InternalServerErrorException({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
      message: GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
    });
  }
  return mapErrorDetailsToHttpException(details);
}
