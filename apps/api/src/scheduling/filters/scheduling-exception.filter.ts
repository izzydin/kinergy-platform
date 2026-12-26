import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import {
  SchedulingDomainException,
  OptimisticLockException,
  AppointmentConflictException,
  TherapistUnavailableException,
  RoomUnavailableException,
  ClientUnavailableException,
  InvalidAppointmentTransitionException,
  InvalidDurationException,
  InvalidTimeRangeException,
  WorkingHoursViolationException,
  BookingWindowViolationException,
  IdempotencyKeyRequiredException,
  IdempotencyKeyReuseException,
  IdempotencyOperationInProgressException,
  IdempotencyReconciliationRequiredException,
  DuplicateOccurrenceException,
  OccurrenceAlreadyModifiedException,
  RecurrenceApplicationException,
} from '@kinergy-platform/core';
import { mapErrorDetailsToHttpException } from './recurrence-http-error.mapper';

@Catch()
export class SchedulingExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (exception instanceof RecurrenceApplicationException) {
      const httpEx = mapErrorDetailsToHttpException(exception.details);
      response.status(httpEx.getStatus()).json(httpEx.getResponse());
      return;
    }

    if (
      exception instanceof IdempotencyKeyReuseException ||
      exception instanceof IdempotencyOperationInProgressException ||
      exception instanceof IdempotencyReconciliationRequiredException ||
      exception instanceof DuplicateOccurrenceException ||
      exception instanceof OccurrenceAlreadyModifiedException
    ) {
      const conflictEx = exception as SchedulingDomainException;
      response.status(HttpStatus.CONFLICT).json({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: conflictEx.code,
        message: conflictEx.message,
      });
      return;
    }

    if (exception instanceof IdempotencyKeyRequiredException) {
      response.status(HttpStatus.BAD_REQUEST).json({
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        code: exception.code,
        message: exception.message,
      });
      return;
    }

    if (exception instanceof OptimisticLockException) {
      response.status(HttpStatus.CONFLICT).json({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: exception.code,
        message: exception.message,
      });
      return;
    }

    if (
      exception instanceof AppointmentConflictException ||
      exception instanceof TherapistUnavailableException ||
      exception instanceof RoomUnavailableException ||
      exception instanceof ClientUnavailableException
    ) {
      const conflictEx = exception as SchedulingDomainException;
      const opaqueReasons: Record<string, string> = {
        ROOM: 'Requested room is unavailable for the selected time range.',
        CLIENT: 'Client is unavailable for the selected time range.',
        THERAPIST: 'Requested professional is unavailable for the selected time range.',
        WORKING_HOURS: 'Requested time falls outside clinic operating hours.',
        VACATION: 'Requested professional is unavailable for the selected time range.',
        HOLIDAY: 'Clinic is closed on the requested date.',
        BUFFER: 'Requested time conflicts with required turnaround buffer.',
      };
      const conflicts =
        exception instanceof AppointmentConflictException
          ? exception.conflicts.map((c) => ({
              conflictType: c.conflictType,
              category: c.conflictType,
              reason:
                opaqueReasons[c.conflictType] ??
                'Requested time slot is unavailable due to a scheduling conflict.',
            }))
          : undefined;
      response.status(HttpStatus.CONFLICT).json({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        code: conflictEx.code,
        message: 'Scheduling conflict detected for the requested time slot.',
        ...(conflicts ? { conflicts } : {}),
      });
      return;
    }

    if (
      exception instanceof InvalidAppointmentTransitionException ||
      exception instanceof InvalidDurationException ||
      exception instanceof InvalidTimeRangeException ||
      exception instanceof WorkingHoursViolationException ||
      exception instanceof BookingWindowViolationException
    ) {
      const unprocEx = exception as SchedulingDomainException;
      response.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
        error: 'Unprocessable Entity',
        code: unprocEx.code,
        message: unprocEx.message,
      });
      return;
    }

    if (exception instanceof SchedulingDomainException) {
      response.status(HttpStatus.BAD_REQUEST).json({
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        code: exception.code,
        message: exception.message,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const resPayload = exception.getResponse();
      response
        .status(status)
        .json(
          typeof resPayload === 'object' ? resPayload : { statusCode: status, message: resPayload },
        );
      return;
    }

    // Re-throw if unhandled so default framework filters process it
    throw exception;
  }
}
