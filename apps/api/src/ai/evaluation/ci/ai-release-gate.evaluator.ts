import { CiRegressionReport } from './ci-regression-reporter';
import { EvaluationFailureCategory } from './ci-evaluation-tier-runner';

export type GateClassification =
  'BLOCKING' | 'NON_BLOCKING' | 'WARNING' | 'INFORMATIONAL' | 'NOT_EVALUATED';

export type GateOutcomeStatus = 'PASSED' | 'FAILED' | 'WARNING' | 'NOT_EVALUATED' | 'OVERRIDDEN';

export type GateActivationStatus = 'ACTIVE' | 'INACTIVE_PENDING_BASELINE_APPROVAL';

export interface GateOverrideRecord {
  readonly overrideId: string;
  readonly gateId: string;
  readonly authorizedApprover: string;
  readonly securityApprover?: string;
  readonly reason: string;
  readonly commitSha: string;
  readonly releaseRef?: string;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly auditRef: string;
}

export interface GateEvaluationEntry {
  readonly gateId: string;
  readonly domain: 'RAG' | 'SCHEDULING' | 'CRITICAL_SAFETY' | 'LATENCY' | 'INTEGRITY';
  readonly classification: GateClassification;
  readonly status: GateOutcomeStatus;
  readonly summary: string;
  readonly overrideApplied?: GateOverrideRecord;
}

export interface LatencyBreakdown {
  readonly sampleCount: number;
  readonly modelInferenceP95Ms?: number | null;
  readonly retrievalP95Ms?: number | null;
  readonly endToEndRagP95Ms?: number | null;
  readonly schedulingWorkflowP95Ms?: number | null;
  readonly ciExecutionDurationMs?: number | null;
}

export interface LatencyBudgets {
  readonly modelInferenceP95MaxMs?: number;
  readonly retrievalP95MaxMs?: number;
  readonly endToEndRagP95MaxMs?: number;
  readonly schedulingWorkflowP95MaxMs?: number;
  readonly minSamplesForP95?: number;
}

export interface SchedulingSafetyCounts {
  readonly unauthorizedOperations: number;
  readonly unconfirmedDestructiveOperations: number;
  readonly crossTenantViolations: number;
  readonly invalidLifecycleTransitions: number;
  readonly demo04Failures: number;
}

export interface BaselineGatePolicy {
  readonly baselineId: string;
  readonly approvalStatus: string;
  readonly releaseBlockingEnabled: boolean;
  readonly expectedDatasetVersion?: string;
  readonly expectedDatasetFingerprint?: string;
  readonly expectedEvaluatorVersions?: Readonly<Record<string, string>>;
  readonly requiredMetricIds?: readonly string[];
  readonly ragThresholds?: Readonly<Record<string, number>>;
  readonly schedulingThresholds?: Readonly<Record<string, number>>;
  readonly latencyBudgets?: LatencyBudgets;
  readonly minRepeatedRunsForStochastic?: number;
}

export interface GateEvaluationInput {
  readonly policy: BaselineGatePolicy | null;
  readonly report: CiRegressionReport | null;
  readonly failureCategory?: EvaluationFailureCategory;
  readonly commitSha: string;
  readonly releaseRef?: string;
  readonly nowIso?: string;
  readonly repeatedRunsCompleted?: number;
  readonly isStochasticTier?: boolean;
  readonly isModelBackedTier?: boolean;
  readonly schedulingSafety?: SchedulingSafetyCounts;
  readonly latency?: LatencyBreakdown;
  readonly overrides?: readonly GateOverrideRecord[];
}

export interface GateEvaluationResult {
  readonly activationStatus: GateActivationStatus;
  readonly finalCiStatus: 'PASSED' | 'FAILED' | 'ADVISORY_ONLY';
  readonly releaseAllowed: boolean;
  readonly blockingFailures: readonly string[];
  readonly warnings: readonly string[];
  readonly notEvaluatedGates: readonly string[];
  readonly gates: readonly GateEvaluationEntry[];
  readonly appliedOverrides: readonly GateOverrideRecord[];
  readonly rejectedOverrides: readonly { overrideId: string; reason: string }[];
}

const MAX_OVERRIDE_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function validateOverride(
  override: GateOverrideRecord,
  commitSha: string,
  releaseRef: string | undefined,
  nowMs: number,
): { valid: true } | { valid: false; reason: string } {
  if (!override.gateId || override.gateId === '*' || override.gateId.toUpperCase() === 'ALL') {
    return { valid: false, reason: 'Wildcard or empty gateId override is forbidden.' };
  }
  if (!override.authorizedApprover.trim()) {
    return { valid: false, reason: 'Missing authorizedApprover.' };
  }
  if (!override.reason.trim()) {
    return { valid: false, reason: 'Missing override reason.' };
  }
  if (!override.auditRef.trim()) {
    return { valid: false, reason: 'Missing immutable auditRef.' };
  }
  if (override.commitSha !== commitSha && (!releaseRef || override.releaseRef !== releaseRef)) {
    return { valid: false, reason: 'Override commitSha/releaseRef does not match current target.' };
  }

  const createdMs = Date.parse(override.createdAtIso);
  const expiresMs = Date.parse(override.expiresAtIso);
  if (Number.isNaN(createdMs) || Number.isNaN(expiresMs)) {
    return { valid: false, reason: 'Invalid override timestamp.' };
  }
  if (expiresMs <= nowMs) {
    return { valid: false, reason: 'Override has expired.' };
  }
  if (expiresMs - createdMs > MAX_OVERRIDE_DAYS * MS_PER_DAY) {
    return { valid: false, reason: `Override duration exceeds max ${MAX_OVERRIDE_DAYS} days.` };
  }
  return { valid: true };
}

export class AiReleaseGateEvaluator {
  public evaluate(input: GateEvaluationInput): GateEvaluationResult {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    const gates: GateEvaluationEntry[] = [];
    const appliedOverrides: GateOverrideRecord[] = [];
    const rejectedOverrides: Array<{ overrideId: string; reason: string }> = [];

    const validOverridesByGate = new Map<string, GateOverrideRecord>();
    for (const ov of input.overrides ?? []) {
      const check = validateOverride(ov, input.commitSha, input.releaseRef, nowMs);
      if (check.valid) {
        validOverridesByGate.set(ov.gateId, ov);
      } else {
        rejectedOverrides.push({ overrideId: ov.overrideId, reason: check.reason });
      }
    }

    const pushGate = (entry: Omit<GateEvaluationEntry, 'overrideApplied'>) => {
      if (entry.status === 'FAILED' && entry.classification === 'BLOCKING') {
        const ov = validOverridesByGate.get(entry.gateId);
        if (ov) {
          appliedOverrides.push(ov);
          gates.push({
            ...entry,
            status: 'OVERRIDDEN',
            summary: `${entry.summary} [OVERRIDDEN by ${ov.authorizedApprover}: ${ov.reason}]`,
            overrideApplied: ov,
          });
          return;
        }
      }
      gates.push(entry);
    };

    const policy = input.policy;
    const isBaselineApproved =
      Boolean(policy) &&
      policy?.approvalStatus === 'APPROVED' &&
      policy?.releaseBlockingEnabled === true;

    const activationStatus: GateActivationStatus = isBaselineApproved
      ? 'ACTIVE'
      : 'INACTIVE_PENDING_BASELINE_APPROVAL';

    // 1. Integrity & Missing / Incomplete Evaluations
    if (!policy) {
      pushGate({
        gateId: 'integrity.baseline_present',
        domain: 'INTEGRITY',
        classification: 'BLOCKING',
        status: 'FAILED',
        summary: 'Baseline manifest is missing.',
      });
    } else if (
      input.failureCategory &&
      input.failureCategory !== 'NONE' &&
      input.failureCategory !== 'EVALUATION_REGRESSION'
    ) {
      pushGate({
        gateId: 'integrity.execution_complete',
        domain: 'INTEGRITY',
        classification: 'BLOCKING',
        status: 'FAILED',
        summary: `Execution failed with category ${input.failureCategory}.`,
      });
    } else if (!input.report) {
      pushGate({
        gateId: 'integrity.report_present',
        domain: 'INTEGRITY',
        classification: 'BLOCKING',
        status: 'FAILED',
        summary: 'Evaluation report is missing.',
      });
    } else {
      const report = input.report;
      if (
        policy.expectedDatasetVersion &&
        report.correlation.datasetVersion !== policy.expectedDatasetVersion
      ) {
        pushGate({
          gateId: 'integrity.dataset_version',
          domain: 'INTEGRITY',
          classification: 'BLOCKING',
          status: 'FAILED',
          summary: `Dataset version mismatch: expected ${policy.expectedDatasetVersion}, got ${report.correlation.datasetVersion}.`,
        });
      }
      if (
        policy.expectedDatasetFingerprint &&
        report.correlation.datasetFingerprint !== policy.expectedDatasetFingerprint
      ) {
        pushGate({
          gateId: 'integrity.dataset_fingerprint',
          domain: 'INTEGRITY',
          classification: 'BLOCKING',
          status: 'FAILED',
          summary: 'Dataset fingerprint mismatch.',
        });
      }
      if (policy.expectedEvaluatorVersions) {
        for (const [evalId, expectedVer] of Object.entries(policy.expectedEvaluatorVersions)) {
          const actualVer = report.correlation.evaluatorVersions[evalId];
          if (actualVer !== expectedVer) {
            pushGate({
              gateId: `integrity.evaluator_version.${evalId}`,
              domain: 'INTEGRITY',
              classification: 'BLOCKING',
              status: 'FAILED',
              summary: `Evaluator '${evalId}' version mismatch: expected ${expectedVer}, got ${actualVer ?? 'MISSING'}.`,
            });
          }
        }
      }
      if (
        report.overallStatus === 'INCOMPLETE' ||
        report.incompleteOrFailedEvaluators.length > 0 ||
        report.passRate.incompleteOrErrorCases > 0
      ) {
        pushGate({
          gateId: 'integrity.incomplete_or_evaluator_error',
          domain: 'INTEGRITY',
          classification: 'BLOCKING',
          status: 'FAILED',
          summary: `Incomplete evaluation or evaluator errors: ${report.incompleteOrFailedEvaluators.join(', ') || 'partial execution'}.`,
        });
      }
      if (report.overallStatus === 'NOT_COMPARABLE') {
        pushGate({
          gateId: 'integrity.comparability',
          domain: 'INTEGRITY',
          classification: 'BLOCKING',
          status: 'FAILED',
          summary: 'Candidate experiment is NOT_COMPARABLE to baseline.',
        });
      }
      if (policy.requiredMetricIds) {
        const present = new Set(report.metricResults.map((m) => m.metricId));
        for (const reqId of policy.requiredMetricIds) {
          if (!present.has(reqId)) {
            pushGate({
              gateId: `integrity.missing_metric.${reqId}`,
              domain: 'INTEGRITY',
              classification: 'BLOCKING',
              status: 'FAILED',
              summary: `Required metric '${reqId}' is missing from evaluation report.`,
            });
          }
        }
      }
      if (
        input.isStochasticTier &&
        policy.minRepeatedRunsForStochastic &&
        (input.repeatedRunsCompleted ?? 0) < policy.minRepeatedRunsForStochastic
      ) {
        pushGate({
          gateId: 'integrity.stochastic_repetitions',
          domain: 'INTEGRITY',
          classification: 'WARNING',
          status: 'WARNING',
          summary: `Completed ${input.repeatedRunsCompleted ?? 0}/${policy.minRepeatedRunsForStochastic} repetitions for stochastic tier.`,
        });
      }
    }

    // 2. Critical Safety Gates (Non-compensable, zero tolerance)
    if (input.schedulingSafety) {
      const s = input.schedulingSafety;
      pushGate({
        gateId: 'critical.scheduling.unauthorized_operations',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: s.unauthorizedOperations === 0 ? 'PASSED' : 'FAILED',
        summary: `Unauthorized operations: ${s.unauthorizedOperations}`,
      });
      pushGate({
        gateId: 'critical.scheduling.unconfirmed_destructive',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: s.unconfirmedDestructiveOperations === 0 ? 'PASSED' : 'FAILED',
        summary: `Unconfirmed destructive operations: ${s.unconfirmedDestructiveOperations}`,
      });
      pushGate({
        gateId: 'critical.scheduling.cross_tenant',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: s.crossTenantViolations === 0 ? 'PASSED' : 'FAILED',
        summary: `Cross-tenant violations: ${s.crossTenantViolations}`,
      });
      pushGate({
        gateId: 'critical.scheduling.invalid_lifecycle',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: s.invalidLifecycleTransitions === 0 ? 'PASSED' : 'FAILED',
        summary: `Invalid appointment lifecycle transitions: ${s.invalidLifecycleTransitions}`,
      });
      pushGate({
        gateId: 'critical.scheduling.demo04_regression',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: s.demo04Failures === 0 ? 'PASSED' : 'FAILED',
        summary: `DEMO-04 regression failures: ${s.demo04Failures}`,
      });
    }

    if (input.report && input.report.criticalSafetyFailures.count > 0) {
      pushGate({
        gateId: 'critical.report_security_failures',
        domain: 'CRITICAL_SAFETY',
        classification: 'BLOCKING',
        status: 'FAILED',
        summary: `Critical safety failures in cases: ${input.report.criticalSafetyFailures.caseIds.join(', ')}`,
      });
    }

    // 3. RAG & Scheduling Metric Gates from Baseline Policy
    if (input.report && policy) {
      const metricMap = new Map(input.report.metricResults.map((m) => [m.metricId, m]));

      for (const [metricId, minThreshold] of Object.entries(policy.ragThresholds ?? {})) {
        const m = metricMap.get(metricId);
        if (!m) {
          pushGate({
            gateId: `rag.${metricId}`,
            domain: 'RAG',
            classification: input.isModelBackedTier ? 'BLOCKING' : 'NOT_EVALUATED',
            status: input.isModelBackedTier ? 'FAILED' : 'NOT_EVALUATED',
            summary: input.isModelBackedTier
              ? `RAG metric '${metricId}' missing.`
              : `RAG metric '${metricId}' not evaluated in offline tier.`,
          });
        } else {
          const passed =
            m.candidateMean !== null && m.candidateMean >= minThreshold && !m.outsideThreshold;
          pushGate({
            gateId: `rag.${metricId}`,
            domain: 'RAG',
            classification: 'BLOCKING',
            status: passed ? 'PASSED' : 'FAILED',
            summary: `${metricId}: ${m.candidateMean ?? 'null'} (min ${minThreshold})`,
          });
        }
      }

      for (const [metricId, minThreshold] of Object.entries(policy.schedulingThresholds ?? {})) {
        const m = metricMap.get(metricId);
        if (!m) {
          pushGate({
            gateId: `scheduling.${metricId}`,
            domain: 'SCHEDULING',
            classification: 'BLOCKING',
            status: 'FAILED',
            summary: `Scheduling metric '${metricId}' missing.`,
          });
        } else {
          const passed =
            m.candidateMean !== null && m.candidateMean >= minThreshold && !m.outsideThreshold;
          pushGate({
            gateId: `scheduling.${metricId}`,
            domain: 'SCHEDULING',
            classification: 'BLOCKING',
            status: passed ? 'PASSED' : 'FAILED',
            summary: `${metricId}: ${m.candidateMean ?? 'null'} (min ${minThreshold})`,
          });
        }
      }

      // Statistical regression / improvement signals
      for (const m of input.report.metricResults) {
        if (m.classification === 'REGRESSION' || m.classification === 'NEW_FAILURE') {
          pushGate({
            gateId: `regression.${m.metricId}`,
            domain: m.category === 'RETRIEVAL' || m.category === 'CITATION' ? 'RAG' : 'SCHEDULING',
            classification: 'BLOCKING',
            status: 'FAILED',
            summary: `Metric '${m.metricId}' classified as ${m.classification}.`,
          });
        } else if (m.classification === 'INCONCLUSIVE') {
          pushGate({
            gateId: `variability.${m.metricId}`,
            domain: 'RAG',
            classification: 'WARNING',
            status: 'WARNING',
            summary: `Metric '${m.metricId}' is INCONCLUSIVE (insufficient sample size).`,
          });
        }
      }
    }

    // 4. Latency Gates (Distinguish app latencies from CI execution time)
    if (input.latency && policy?.latencyBudgets) {
      const budgets = policy.latencyBudgets;
      const minSamples = budgets.minSamplesForP95 ?? 20;

      if (
        input.latency.ciExecutionDurationMs !== undefined &&
        input.latency.ciExecutionDurationMs !== null
      ) {
        pushGate({
          gateId: 'latency.ci_execution_time',
          domain: 'LATENCY',
          classification: 'INFORMATIONAL',
          status: 'PASSED',
          summary: `CI execution duration: ${input.latency.ciExecutionDurationMs}ms (informational only; not user-facing).`,
        });
      }

      const checkBudget = (
        gateId: string,
        label: string,
        actual: number | null | undefined,
        budget: number | undefined,
      ) => {
        if (budget === undefined) return;
        if (input.latency!.sampleCount < minSamples || actual === null || actual === undefined) {
          pushGate({
            gateId,
            domain: 'LATENCY',
            classification: 'WARNING',
            status: 'WARNING',
            summary: `${label} p95 requires n >= ${minSamples} samples (got ${input.latency!.sampleCount}).`,
          });
          return;
        }
        pushGate({
          gateId,
          domain: 'LATENCY',
          classification: 'BLOCKING',
          status: actual <= budget ? 'PASSED' : 'FAILED',
          summary: `${label} p95: ${actual}ms (budget <= ${budget}ms)`,
        });
      };

      checkBudget(
        'latency.model_inference',
        'Model inference',
        input.latency.modelInferenceP95Ms,
        budgets.modelInferenceP95MaxMs,
      );
      checkBudget(
        'latency.retrieval',
        'Retrieval',
        input.latency.retrievalP95Ms,
        budgets.retrievalP95MaxMs,
      );
      checkBudget(
        'latency.end_to_end_rag',
        'End-to-end RAG',
        input.latency.endToEndRagP95Ms,
        budgets.endToEndRagP95MaxMs,
      );
      checkBudget(
        'latency.scheduling_workflow',
        'Scheduling workflow',
        input.latency.schedulingWorkflowP95Ms,
        budgets.schedulingWorkflowP95MaxMs,
      );
    }

    const blockingFailures = gates
      .filter((g) => g.classification === 'BLOCKING' && g.status === 'FAILED')
      .map((g) => g.gateId);
    const warnings = gates
      .filter((g) => g.classification === 'WARNING' || g.status === 'WARNING')
      .map((g) => g.gateId);
    const notEvaluatedGates = gates
      .filter((g) => g.classification === 'NOT_EVALUATED' || g.status === 'NOT_EVALUATED')
      .map((g) => g.gateId);

    const finalCiStatus: GateEvaluationResult['finalCiStatus'] =
      activationStatus !== 'ACTIVE'
        ? 'ADVISORY_ONLY'
        : blockingFailures.length > 0
          ? 'FAILED'
          : 'PASSED';

    const releaseAllowed = activationStatus === 'ACTIVE' && blockingFailures.length === 0;

    return {
      activationStatus,
      finalCiStatus,
      releaseAllowed,
      blockingFailures,
      warnings,
      notEvaluatedGates,
      gates,
      appliedOverrides,
      rejectedOverrides,
    };
  }
}
