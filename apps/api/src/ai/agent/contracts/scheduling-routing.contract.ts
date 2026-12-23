import type { SchedulingIntent } from './scheduling-intent.taxonomy';
import type { SchedulingExtractionErrorCode } from '../errors/scheduling-extraction.exceptions';
import type { SchedulingExtractionOutcome } from '../ports/scheduling-extraction.port';

export const ROUTING_CLASSIFICATION_CATEGORIES = [
  'SCHEDULING',
  'NON_SCHEDULING',
  'AMBIGUOUS',
  'UNKNOWN',
] as const;

export type SchedulingRoutingCategory = (typeof ROUTING_CLASSIFICATION_CATEGORIES)[number];

export type SchedulingRoutingSource =
  'STRUCTURED_ACTION' | 'ACTIVE_WORKFLOW' | 'INTENT_EXTRACTOR' | 'EXTRACTOR_FALLBACK';

export interface SchedulingExtractionFailure {
  readonly code: SchedulingExtractionErrorCode;
  readonly message: string;
}

export interface SchedulingRoutingClassificationResult {
  readonly category: SchedulingRoutingCategory;
  readonly intent: SchedulingIntent;
  readonly source: SchedulingRoutingSource;
  readonly isClear: boolean;
  readonly needsClarification: boolean;
  readonly ambiguityReason: string | null;
  readonly hasMixedClinicalSignal: boolean;
  readonly extractionOutcome?: SchedulingExtractionOutcome;
  readonly extractionFailure?: SchedulingExtractionFailure;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}
