import { AiDomainException } from '@kinergy-platform/core';

export type SchedulingExtractionErrorCode =
  | 'EXTRACTION_INVALID_INPUT'
  | 'EXTRACTION_PROVIDER_UNAVAILABLE'
  | 'EXTRACTION_TIMEOUT'
  | 'EXTRACTION_CANCELLED'
  | 'EXTRACTION_MALFORMED_OUTPUT'
  | 'EXTRACTION_SCHEMA_VALIDATION_FAILED'
  | 'EXTRACTION_PROVIDER_FAILED';

export class SchedulingExtractionException extends AiDomainException {
  constructor(
    public override readonly code: SchedulingExtractionErrorCode,
    message: string,
  ) {
    super(message, code);
  }
}
