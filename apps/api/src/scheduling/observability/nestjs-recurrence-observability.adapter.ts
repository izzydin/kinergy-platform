import { Injectable, Logger } from '@nestjs/common';
import {
  RecurrenceObservabilityEvent,
  RecurrenceObservabilityPort,
  sanitizeRecurrenceObservabilityEvent,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../platform/audit/correlation-context';

@Injectable()
export class NestJsRecurrenceObservabilityAdapter implements RecurrenceObservabilityPort {
  private readonly logger = new Logger('RecurrenceObservability');

  public emit(event: RecurrenceObservabilityEvent): void {
    const correlationId = event.correlationId ?? CorrelationContext.current()?.correlationId;
    const sanitized = sanitizeRecurrenceObservabilityEvent({
      ...event,
      ...(correlationId ? { correlationId } : {}),
    });

    const serialized = JSON.stringify(sanitized);
    if (sanitized.outcome === 'INFRASTRUCTURE_FAILED') {
      this.logger.error(serialized);
      return;
    }
    if (
      sanitized.outcome === 'CONFLICT' ||
      sanitized.outcome === 'RECONCILIATION_REQUIRED' ||
      sanitized.outcome === 'UNAUTHORIZED'
    ) {
      this.logger.warn(serialized);
      return;
    }
    this.logger.log(serialized);
  }
}
