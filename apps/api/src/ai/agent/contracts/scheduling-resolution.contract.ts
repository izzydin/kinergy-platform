import type { ValidatedEntityReference } from '../state/scheduling-agent-state.types';

export const MAX_RESOLUTION_CANDIDATES = 5 as const;

export type EntityResolutionStatus =
  'UNIQUE_MATCH' | 'MULTIPLE_MATCHES' | 'NO_MATCH' | 'ACCESS_DENIED' | 'LOOKUP_FAILED';

/**
 * Minimal, PII-free candidate summary used for conversational disambiguation.
 * Never includes email, phone, passwordHash, or internal permissions.
 */
export interface ResolvedCandidateSummary {
  readonly id: string;
  readonly displayLabel: string;
  readonly detailLabel?: string;
}

export interface EntityResolutionOutcome {
  readonly status: EntityResolutionStatus;
  readonly queryText: string;
  readonly resolvedRef: ValidatedEntityReference | null;
  readonly candidates: readonly ResolvedCandidateSummary[];
  readonly message: string;
}
