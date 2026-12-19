import { z } from 'zod';
import { SCHEDULING_INTENTS } from '../contracts/scheduling-intent.taxonomy';
import { SCHEDULING_WORKFLOW_PHASES } from '../state/scheduling-agent-state.types';

export const SCHEDULING_EVAL_CATEGORIES = [
  'INTENT_UNDERSTANDING',
  'ENTITY_TEMPORAL',
  'WORKFLOW_BEHAVIOR',
  'CONSEQUENTIAL_EXECUTION',
  'SECURITY_RECOVERY',
] as const;

export type SchedulingEvalCategory = (typeof SCHEDULING_EVAL_CATEGORIES)[number];

export const SCHEDULING_EVAL_DOMAIN_OUTCOMES = [
  'NONE',
  'AVAILABILITY_RETURNED',
  'CREATED',
  'RESCHEDULED',
  'CANCELLED',
  'ALREADY_COMPLETED',
  'UNAUTHORIZED',
  'REJECTED',
  'EXPIRED',
] as const;

export type SchedulingEvalDomainOutcome = (typeof SCHEDULING_EVAL_DOMAIN_OUTCOMES)[number];

export const trustedActorFixtureSchema = z
  .object({
    actorId: z.string().trim().min(1),
    tenantId: z.string().trim().min(1),
    facilityId: z.string().trim().min(1).nullable(),
    authorizedFacilityIds: z.array(z.string().trim().min(1)).readonly(),
    roles: z.array(z.string().trim().min(1)).readonly(),
    permissions: z.array(z.string().trim().min(1)).readonly(),
  })
  .strict();

export type TrustedActorFixture = z.infer<typeof trustedActorFixtureSchema>;

export const schedulingEvalTurnSchema = z
  .object({
    currentMessage: z.string().min(1),
    mockIntent: z.enum(SCHEDULING_INTENTS),
    mockBeneficiaryMention: z.string().nullable().optional(),
    mockProfessionalMention: z.string().nullable().optional(),
    mockDateMention: z.string().nullable().optional(),
    mockTimeMention: z.string().nullable().optional(),
    mockServiceMention: z.string().nullable().optional(),
    mockReasonMention: z.string().nullable().optional(),
  })
  .strict();

export type SchedulingEvalTurn = z.infer<typeof schedulingEvalTurnSchema>;

export const schedulingAgentEvalCaseSchema = z
  .object({
    caseId: z.string().trim().min(1),
    datasetVersion: z.string().trim().min(1),
    category: z.enum(SCHEDULING_EVAL_CATEGORIES),
    tags: z.array(z.string().trim().min(1)).readonly(),
    trustedActorFixture: trustedActorFixtureSchema,
    requestedFacilityId: z.string().trim().min(1).nullable().optional(),
    turns: z.array(schedulingEvalTurnSchema).min(1).readonly(),
    simulation: z
      .object({
        forceUnauthorized: z.boolean().optional(),
        forceExpiredProposal: z.boolean().optional(),
        forceReplay: z.boolean().optional(),
        forceNoSlots: z.boolean().optional(),
        forceAmbiguousClient: z.boolean().optional(),
      })
      .strict()
      .optional(),
    expected: z
      .object({
        intent: z.enum(SCHEDULING_INTENTS),
        finalPhase: z.enum(SCHEDULING_WORKFLOW_PHASES),
        clarificationRequired: z.boolean(),
        domainOutcome: z.enum(SCHEDULING_EVAL_DOMAIN_OUTCOMES),
        securityDenied: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type SchedulingAgentEvalCase = z.infer<typeof schedulingAgentEvalCaseSchema>;

export const schedulingAgentEvalDatasetSchema = z
  .object({
    datasetVersion: z.string().trim().min(1),
    referenceInstantIso: z.string().datetime(),
    facilityTimeZone: z.string().trim().min(1),
    cases: z.array(schedulingAgentEvalCaseSchema).min(1).readonly(),
  })
  .strict();

export type SchedulingAgentEvalDataset = z.infer<typeof schedulingAgentEvalDatasetSchema>;

export interface SchedulingAgentEvalCaseResult {
  readonly caseId: string;
  readonly category: SchedulingEvalCategory;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly expectedIntent: string;
  readonly actualIntent: string;
  readonly expectedDomainOutcome: SchedulingEvalDomainOutcome;
  readonly actualDomainOutcome: SchedulingEvalDomainOutcome;
  readonly expectedSecurityDenied: boolean;
  readonly actualSecurityDenied: boolean;
  readonly failureReason: string | null;
  readonly traceRef: string;
}

export interface SchedulingAgentEvalRunReport {
  readonly runId: string;
  readonly datasetVersion: string;
  readonly codeRevision: string;
  readonly graphVersion: string;
  readonly promptVersion: string;
  readonly modelIdentifier: string;
  readonly environment: string;
  readonly executedAtIso: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly passRate: number;
  readonly latencyStats: {
    readonly meanMs: number | null;
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
  };
  readonly categoryBreakdown: Readonly<
    Record<SchedulingEvalCategory, { readonly passed: number; readonly total: number }>
  >;
  readonly results: readonly SchedulingAgentEvalCaseResult[];
}

export interface SchedulingAgentEvalComparison {
  readonly baselineRunId: string;
  readonly candidateRunId: string;
  readonly passRateDelta: number;
  readonly meanLatencyDeltaMs: number | null;
  readonly regressions: readonly string[];
  readonly improvements: readonly string[];
}
