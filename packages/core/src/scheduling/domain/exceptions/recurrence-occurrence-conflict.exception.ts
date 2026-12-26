import { SchedulingDomainException } from './scheduling.exception';

export class OccurrenceAlreadyModifiedException extends SchedulingDomainException {
  public readonly code = 'RECURRENCE_OCCURRENCE_ALREADY_MODIFIED';

  constructor(
    public readonly seriesId: string,
    public readonly occurrenceIndex: number,
  ) {
    super(
      `Cannot skip occurrence ${occurrenceIndex} of recurrence series '${seriesId}': occurrence has already been modified or detached.`,
    );
  }
}
