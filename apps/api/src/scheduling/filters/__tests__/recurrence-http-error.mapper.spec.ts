import { ArgumentsHost, HttpStatus } from '@nestjs/common';
import {
  ApplicationResult,
  DuplicateOccurrenceException,
  GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
  IdempotencyKeyRequiredException,
  IdempotencyKeyReuseException,
  IdempotencyOperationInProgressException,
  IdempotencyReconciliationRequiredException,
  OccurrenceAlreadyModifiedException,
  OptimisticLockException,
  RecurrenceApplicationException,
  RecurrenceCommandOperationType,
} from '@kinergy-platform/core';
import { SchedulingExceptionFilter, mapRecurrenceFailureToHttpException } from '../index';

describe('PRO-05B.4.7.1 Recurrence HTTP Error Mapping & Filter', () => {
  it('maps every required typed recurrence failure to its deterministic HTTP status without leaking internal details', () => {
    const cases = [
      {
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        category: 'VALIDATION' as const,
        message: 'Key required',
        expectedStatus: HttpStatus.BAD_REQUEST,
      },
      {
        code: 'RECURRENCE_INVALID_INPUT',
        category: 'VALIDATION' as const,
        message: 'Invalid cutoff',
        expectedStatus: HttpStatus.BAD_REQUEST,
      },
      {
        code: 'TRUSTED_CONTEXT_REQUIRED',
        category: 'AUTHENTICATION' as const,
        message: 'Trusted context required',
        expectedStatus: HttpStatus.UNAUTHORIZED,
      },
      {
        code: 'RECURRENCE_DISABLED',
        category: 'AUTHORIZATION' as const,
        message: 'Recurrence disabled',
        expectedStatus: HttpStatus.FORBIDDEN,
      },
      {
        code: 'RECURRENCE_SERIES_NOT_FOUND',
        category: 'NOT_FOUND' as const,
        message: 'Series not found',
        expectedStatus: HttpStatus.NOT_FOUND,
      },
      {
        code: 'APPOINTMENT_NOT_FOUND',
        category: 'NOT_FOUND' as const,
        message: 'Appointment not found',
        expectedStatus: HttpStatus.NOT_FOUND,
      },
      {
        code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
        category: 'CONFLICT' as const,
        message: 'Key reused',
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'IDEMPOTENCY_OPERATION_IN_PROGRESS',
        category: 'CONFLICT' as const,
        message: 'Operation in progress',
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'DUPLICATE_RECURRENCE_OCCURRENCE',
        category: 'CONFLICT' as const,
        message: 'Duplicate occurrence',
        metadata: { seriesId: 's1', occurrenceIndex: 2 },
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'RECURRENCE_OCCURRENCE_ALREADY_MODIFIED',
        category: 'CONFLICT' as const,
        message: 'Already modified',
        metadata: { seriesId: 's1', occurrenceIndex: 1 },
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'OPTIMISTIC_LOCK_CONFLICT',
        category: 'CONFLICT' as const,
        message: 'Optimistic lock conflict',
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'RECURRENCE_SCHEDULING_CONFLICT',
        category: 'CONFLICT' as const,
        message: 'Scheduling conflict',
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'IDEMPOTENCY_RECONCILIATION_REQUIRED',
        category: 'RECONCILIATION_REQUIRED' as const,
        message: 'Reconciliation required',
        expectedStatus: HttpStatus.CONFLICT,
      },
      {
        code: 'RECURRENCE_LIFECYCLE_CONFLICT',
        category: 'UNPROCESSABLE' as const,
        message: 'Non-active series',
        expectedStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      },
      {
        code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
        category: 'INFRASTRUCTURE' as const,
        message: 'SQL syntax error at Prisma',
        expectedStatus: HttpStatus.INTERNAL_SERVER_ERROR,
      },
    ];

    for (const c of cases) {
      const result = ApplicationResult.fail(c.message, {
        code: c.code,
        message: c.message,
        category: c.category,
        metadata: c.metadata,
        cause: new Error('INTERNAL_STACK_SECRET'),
      });
      const httpEx = mapRecurrenceFailureToHttpException(result);
      expect(httpEx.getStatus()).toBe(c.expectedStatus);
      const body = httpEx.getResponse() as Record<string, unknown>;
      expect(body.code).toBe(c.code);
      expect(JSON.stringify(body)).not.toContain('INTERNAL_STACK_SECRET');
      if (c.expectedStatus === HttpStatus.INTERNAL_SERVER_ERROR) {
        expect(body.message).toBe(GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE);
        expect(body.message).not.toContain('Prisma');
      } else {
        expect(body.message).toBe(c.message);
      }
    }

    // Legacy string-only failure without errorDetails maps to generic 500
    const untyped = ApplicationResult.fail('raw postgres connection refused');
    const untypedHttp = mapRecurrenceFailureToHttpException(untyped);
    expect(untypedHttp.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect((untypedHttp.getResponse() as Record<string, unknown>).message).toBe(
      GENERIC_RECURRENCE_INFRASTRUCTURE_MESSAGE,
    );
  });

  it('SchedulingExceptionFilter maps thrown RecurrenceApplicationException and recurrence domain exceptions', () => {
    const filter = new SchedulingExceptionFilter();
    const statusMock = jest.fn();
    const jsonMock = jest.fn();
    statusMock.mockReturnValue({ json: jsonMock });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMock }),
      }),
    } as unknown as ArgumentsHost;

    const thrown = [
      [
        new IdempotencyKeyRequiredException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
        ),
        400,
      ],
      [
        new IdempotencyKeyReuseException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'k',
        ),
        409,
      ],
      [
        new IdempotencyOperationInProgressException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'k',
        ),
        409,
      ],
      [
        new IdempotencyReconciliationRequiredException(
          RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          'k',
        ),
        409,
      ],
      [new DuplicateOccurrenceException('s1', 0), 409],
      [new OccurrenceAlreadyModifiedException('s1', 1), 409],
      [new OptimisticLockException('RecurrenceSeries', 's1', 1), 409],
      [
        new RecurrenceApplicationException({
          code: 'RECURRENCE_SERIES_NOT_FOUND',
          message: 'Not found',
          category: 'NOT_FOUND',
        }),
        404,
      ],
    ] as const;

    for (const [err, expectedStatus] of thrown) {
      statusMock.mockClear();
      jsonMock.mockClear();
      filter.catch(err, host);
      expect(statusMock).toHaveBeenCalledWith(expectedStatus);
    }
  });
});
