import { RecurrenceFrequency } from '@kinergy-platform/core';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { toCreateRecurrenceSeriesCommand } from '../../dto/recurrence-command.mapper';
import { NestJsRecurrenceObservabilityAdapter } from '../nestjs-recurrence-observability.adapter';

describe('PRO-05B.4.7.3 NestJsRecurrenceObservabilityAdapter & Correlation Propagation', () => {
  it('enriches correlationId from CorrelationContext and sanitizes emitted logs', () => {
    const adapter = new NestJsRecurrenceObservabilityAdapter();
    const logger = (
      adapter as unknown as {
        logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
      }
    ).logger;
    logger.log = jest.fn();
    logger.warn = jest.fn();
    logger.error = jest.fn();

    CorrelationContext.run(
      {
        correlationId: 'corr-http-999',
        requestId: 'req-http-999',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () => {
        const cmd = toCreateRecurrenceSeriesCommand(
          {
            clientId: 'c1',
            therapistId: 't1',
            roomId: 'r1',
            serviceType: 'TREATMENT',
            frequency: RecurrenceFrequency.WEEKLY,
            startDate: '2026-09-01T09:00:00.000Z',
            localStartTime: { hour: 9, minute: 0 },
            durationMinutes: 60,
          },
          'idem-key-header',
          { tenantId: 't1', actorId: 'a1' },
        );
        expect(cmd.trustedContext?.correlationId).toBe('corr-http-999');

        adapter.emit({
          eventName: 'recurrence.operation.succeeded',
          operationType: 'CREATE_RECURRENCE_SERIES',
          outcome: 'SUCCEEDED',
          tenantId: 't1',
          actorId: 'a1',
          durationMs: 12,
          timestamp: '2026-09-01T09:00:00.000Z',
        });

        adapter.emit({
          eventName: 'recurrence.operation.failed',
          operationType: 'CREATE_RECURRENCE_SERIES',
          outcome: 'CONFLICT',
          errorCode: 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
          durationMs: 4,
          timestamp: '2026-09-01T09:00:00.000Z',
        });

        adapter.emit({
          eventName: 'recurrence.operation.failed',
          operationType: 'CREATE_RECURRENCE_SERIES',
          outcome: 'INFRASTRUCTURE_FAILED',
          errorCode: 'RECURRENCE_INFRASTRUCTURE_ERROR',
          durationMs: 9,
          timestamp: '2026-09-01T09:00:00.000Z',
        });
      },
    );

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining('"correlationId":"corr-http-999"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"outcome":"CONFLICT"'));
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('"outcome":"INFRASTRUCTURE_FAILED"'),
    );
  });
});
