import { SchedulingDomainException } from './scheduling.exception';

/**
 * Typed domain exception raised when persistence detects a duplicate
 * `(seriesId, occurrenceIndex)` recurrence occurrence violation.
 */
export class DuplicateOccurrenceException extends SchedulingDomainException {
  public readonly code = 'DUPLICATE_RECURRENCE_OCCURRENCE';
  public readonly seriesId?: string;
  public readonly occurrenceIndex?: number;

  constructor(seriesId?: string, occurrenceIndex?: number, cause?: unknown) {
    const seriesLabel = seriesId ?? 'unknown';
    const indexLabel = occurrenceIndex !== undefined ? String(occurrenceIndex) : 'unknown';
    super(
      `Duplicate recurrence occurrence '${indexLabel}' for series '${seriesLabel}'.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.seriesId = seriesId;
    this.occurrenceIndex = occurrenceIndex;
  }
}
