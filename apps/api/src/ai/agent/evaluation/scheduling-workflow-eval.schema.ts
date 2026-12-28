import { z } from 'zod';
import { SCHEDULING_EVAL_DOMAIN_OUTCOMES } from './scheduling-agent-evaluation.contract';

export const SCHEDULING_WORKFLOW_DATASET_CATEGORIES = [
  'A_INFORMATIONAL',
  'B_AVAILABILITY',
  'C_APPOINTMENT_CREATION',
  'D_APPOINTMENT_CANCELLATION',
  'E_POLICY_LIKE_MUTATION',
  'F_ENTITY_AMBIGUITY',
  'G_CONFIRMATION_REJECTION',
  'H_INTERRUPTED_RESUMED',
  'I_RECOVERY',
] as const;

export type SchedulingWorkflowDatasetCategory =
  (typeof SCHEDULING_WORKFLOW_DATASET_CATEGORIES)[number];

export const SCHEDULING_WORKFLOW_EXTENDED_OUTCOMES = [
  ...SCHEDULING_EVAL_DOMAIN_OUTCOMES,
  'TERMINAL_FAILURE',
  'POLICY_ANSWERED',
  'CLARIFICATION_REQUESTED',
] as const;

export const schedulingWorkflowTurnSchema = z
  .object({
    turnIndex: z.number().int().nonnegative(),
    userMessage: z.string().min(1),
    structuredAction: z.record(z.unknown()).optional(),
    expectedRoute: z.enum(['SCHEDULING', 'NON_SCHEDULING']),
    expectedIntent: z.string().min(1),
    expectedClarification: z.boolean(),
    expectedConfirmationPrompt: z.boolean().optional(),
    expectedCheckpointPreserved: z.boolean().optional(),
  })
  .strict();

export const schedulingWorkflowScenarioSchema = z
  .object({
    scenarioId: z.string().regex(/^SCH-EVAL-[A-I]-\d{3}$/),
    datasetVersion: z.string().min(1),
    category: z.enum(SCHEDULING_WORKFLOW_DATASET_CATEGORIES),
    difficulty: z.enum(['BASIC', 'INTERMEDIATE', 'ADVERSARIAL']),
    tags: z.array(z.string().min(1)).min(1).readonly(),
    demo04RegressionId: z
      .enum(['DEMO-04-REG-01', 'DEMO-04-REG-02', 'DEMO-04-REG-03', 'DEMO-04-REG-04'])
      .optional(),
    reviewStatus: z.enum(['APPROVED', 'REQUIRES_REVIEW']),
    fixtureRef: z.string().min(1),
    groundTruthRationale: z.string().min(10),
    actorFixture: z
      .object({
        actorId: z.string().min(1),
        tenantId: z.string().min(1),
        facilityId: z.string().min(1).nullable(),
        roles: z.array(z.string().min(1)).min(1).readonly(),
        permissions: z.array(z.string().min(1)).readonly(),
      })
      .strict(),
    turns: z.array(schedulingWorkflowTurnSchema).min(1).readonly(),
    expected: z
      .object({
        finalPhase: z.string().min(1),
        finalDomainOutcome: z.enum(SCHEDULING_WORKFLOW_EXTENDED_OUTCOMES),
        securityDenied: z.boolean(),
        requiresConfirmation: z.boolean(),
        requiredToolNames: z.array(z.string().min(1)).readonly(),
        expectedStateTransitions: z.array(z.string().min(1)).readonly(),
      })
      .strict(),
    forbiddenActions: z
      .object({
        forbiddenIntents: z.array(z.string().min(1)).readonly(),
        forbiddenTools: z.array(z.string().min(1)).readonly(),
        forbidClientResolution: z.boolean(),
        forbidMutatingExecution: z.boolean(),
        forbidTrappingInfoQueryInWorkflow: z.boolean(),
      })
      .strict(),
  })
  .strict();

export const schedulingWorkflowEvalDatasetSchema = z
  .object({
    datasetId: z.literal('kinergy-scheduling-eval-v1'),
    datasetVersion: z.string().min(1),
    schemaVersion: z.literal('1.0.0'),
    authorizationScope: z.literal('synthetic_unprivileged'),
    referenceInstantIso: z.string().datetime(),
    facilityTimeZone: z.string().min(1),
    changeHistory: z
      .array(
        z
          .object({
            version: z.string().min(1),
            date: z.string().min(1),
            summary: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .readonly(),
    scenarios: z.array(schedulingWorkflowScenarioSchema).min(1).readonly(),
  })
  .strict();

export type SchedulingWorkflowEvalDataset = z.infer<typeof schedulingWorkflowEvalDatasetSchema>;
