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
    this.name = 'SchedulingExtractionException';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when an untrusted extraction candidate contains a prohibited identity,
 * authorization, or canonical database identifier field.
 */
export class ProhibitedExtractionFieldException extends SchedulingExtractionException {
  constructor(
    public readonly field: string,
    public readonly path: string,
  ) {
    super(
      'EXTRACTION_SCHEMA_VALIDATION_FAILED',
      `SchedulingExtractionResult must not contain prohibited identity or canonical ID field '${field}' at ${path}.`,
    );
    this.name = 'ProhibitedExtractionFieldException';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type SemanticExtractionErrorCode = 'ABSENT_WITH_NON_NULL_RAW_VALUE';

/**
 * Thrown when an extraction candidate passes structural Zod validation but violates
 * an explicitly allowlisted entity-status semantic invariant.
 */
export class SemanticExtractionValidationException extends SchedulingExtractionException {
  constructor(
    public readonly path: string,
    public readonly semanticCode: SemanticExtractionErrorCode,
    message: string,
  ) {
    super('EXTRACTION_SCHEMA_VALIDATION_FAILED', message);
    this.name = 'SemanticExtractionValidationException';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
