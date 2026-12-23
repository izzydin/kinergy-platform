import type { SchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';

export const SCHEDULING_EXTRACTION_PORT = Symbol('ISchedulingIntentExtractorPort');

export interface ConversationContextTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly turnNumber?: number;
}

export interface SchedulingExtractionRequest {
  readonly currentMessage: string;
  readonly recentContext?: readonly ConversationContextTurn[];
  readonly referenceDateIso?: string;
  readonly correlationId?: string;
  readonly executionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SchedulingExtractionOutcome {
  readonly extraction: SchedulingExtractionResult;
  readonly modelIdentifier: string;
  readonly promptVersion: string;
  readonly attempts: number;
  readonly durationMs: number;
}

/**
 * Application-facing port for structured scheduling intent & entity extraction.
 * Implementations must remain independent of appointment persistence and authorization.
 */
export interface ISchedulingIntentExtractorPort {
  extract(request: SchedulingExtractionRequest): Promise<SchedulingExtractionOutcome>;
}
