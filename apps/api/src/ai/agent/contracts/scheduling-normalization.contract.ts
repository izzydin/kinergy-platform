import type { AppointmentTypeEnum } from '@kinergy-platform/core';
import type {
  ProfessionalPreferenceMode,
  ProfessionalPreferenceRole,
  SchedulingExtractionResult,
} from './scheduling-extraction.contract';
import type { SchedulingIntent } from './scheduling-intent.taxonomy';

export type NormalizedFieldStatus = 'VALID' | 'ABSENT' | 'AMBIGUOUS' | 'INVALID' | 'UNSUPPORTED';

export type NormalizationOverallStatus =
  'VALID' | 'INCOMPLETE' | 'AMBIGUOUS' | 'INVALID' | 'UNSUPPORTED';

export type NormalizationReasonCode =
  | 'MISSING_REQUIRED_FIELD'
  | 'TIMEZONE_MISSING_OR_INVALID'
  | 'PAST_DATE'
  | 'INVALID_CALENDAR_DATE'
  | 'AMBIGUOUS_NUMERIC_DATE'
  | 'AMBIGUOUS_WEEKDAY'
  | 'UNRECOGNIZED_DATE_EXPRESSION'
  | 'AMBIGUOUS_MERIDIEM'
  | 'INVALID_CLOCK_TIME'
  | 'BROAD_TIME_EXPRESSION'
  | 'UNSUPPORTED_TIME_RANGE'
  | 'UNRECOGNIZED_TIME_EXPRESSION'
  | 'UNSUPPORTED_INTENT'
  | 'UNSUPPORTED_SERVICE_TYPE';

export interface NormalizedFieldOutcome<T> {
  readonly rawMention: string | null;
  readonly normalizedValue: T | null;
  readonly status: NormalizedFieldStatus;
  readonly reasonCode: NormalizationReasonCode | null;
  readonly message: string | null;
}

export interface SchedulingNormalizationIssue {
  readonly field: string;
  readonly status: Exclude<NormalizedFieldStatus, 'VALID'>;
  readonly reasonCode: NormalizationReasonCode;
  readonly message: string;
  readonly rawMention: string | null;
}

export interface SchedulingNormalizationRequest {
  readonly extraction: SchedulingExtractionResult;
  readonly referenceInstant: Date;
  readonly facilityTimeZone: string;
}

export interface NormalizedProfessionalPreference {
  readonly mode: ProfessionalPreferenceMode;
  readonly requestedRole: ProfessionalPreferenceRole | null;
  readonly rawMention: string | null;
  readonly specificProfessionalName: string | null;
}

/**
 * Deterministic normalization and syntactic/completeness validation output.
 * Does NOT establish canonical entity IDs, actor permissions, or appointment availability.
 */
export interface SchedulingNormalizationResult {
  readonly overallStatus: NormalizationOverallStatus;
  readonly intent: SchedulingIntent;
  readonly facilityTimeZone: string | null;
  readonly resolvedReferenceDateIso: string | null;
  readonly beneficiaryName: NormalizedFieldOutcome<string>;
  readonly professionalName: NormalizedFieldOutcome<string>;
  readonly professionalPreference: NormalizedProfessionalPreference;
  readonly requestedDateIso: NormalizedFieldOutcome<string>;
  readonly requestedTime24h: NormalizedFieldOutcome<string>;
  readonly appointmentDescription: NormalizedFieldOutcome<string>;
  readonly serviceType: NormalizedFieldOutcome<AppointmentTypeEnum>;
  readonly reason: NormalizedFieldOutcome<string>;
  readonly issues: readonly SchedulingNormalizationIssue[];
}
