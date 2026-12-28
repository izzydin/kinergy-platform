import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  computeExperimentFingerprints,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentManifest,
} from '@kinergy-platform/core';
import {
  AiReleaseGateEvaluator,
  BaselineGatePolicy,
  GateOverrideRecord,
} from '../ci/ai-release-gate.evaluator';
import { CiRegressionReport } from '../ci/ci-regression-reporter';

const WORKSPACE_ROOT = resolve(__dirname, '../../../../../..');

function makeManifest(): ExperimentManifest {
  const eff: ExperimentConfigSlice = {
    promptVersion: 'v1',
    promptHash: 'p1',
    modelName: 'qwen3:4b',
    modelVersion: '1.0',
    modelDigest: 'sha256:model',
    embeddingModel: 'bge-m3:latest',
    embeddingModelVersion: 'sha256:emb',
    retrievalConfiguration: 'NOT_APPLICABLE',
    rerankerConfiguration: 'NOT_APPLICABLE',
    contextConfiguration: 'NOT_APPLICABLE',
    inferenceConfiguration: {
      provider: 'ollama',
      temperature: 0,
      maxTokens: 512,
      contextWindow: 4096,
      maxConcurrent: 1,
      timeoutMs: 30000,
    },
    schedulingConfiguration: 'NOT_APPLICABLE',
    evaluatorVersions: { citation_validity_rate: '1.0.0' },
    evaluatorConfiguration: {},
    executionSeed: 42,
  };
  return {
    schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
    experimentId: 'exp-1',
    experimentName: 'exp-1',
    experimentVersion: '1.0.0',
    subsystem: 'rag',
    state: 'FINALIZED',
    datasetVersion: '1.0.0',
    datasetFingerprint: 'ds-fp-1',
    sourceProvenance: {
      applicationCommit: 'commit-1',
      applicationDirtyState: false,
      dirtyFileCount: 0,
      dirtyFilePaths: [],
      dependencyLockFingerprint: 'lock-1',
      runtimeVersion: { nodeVersion: 'v22.0.0', platform: 'win32', arch: 'x64' },
      packageVersions: {},
      featureFlags: {},
    },
    requestedConfig: { inferenceConfiguration: eff.inferenceConfiguration },
    effectiveConfig: eff,
    observedRuntime: {
      modelName: 'qwen3:4b',
      modelVersion: '1.0',
      modelDigest: 'sha256:model',
      embeddingModelDigest: 'sha256:emb',
      executionSeed: 42,
      providerReachable: true,
    },
    fingerprints: computeExperimentFingerprints(eff),
    executionEnvironment: 'ci',
    executionTimestamp: '2026-12-28T12:00:00.000Z',
    reproducibilityQualified: true,
  };
}

function makeCiReport(overrides?: Partial<CiRegressionReport>): CiRegressionReport {
  const manifest = makeManifest();
  return {
    reportVersion: '1.0.0',
    overallStatus: 'PASSED',
    conclusionClassification: 'UNCHANGED',
    correlation: {
      ciRunId: 'ci-1',
      commitSha: 'commit-1',
      branch: 'main',
      prOrReleaseRef: 'PR #1',
      baselineId: 'ai-regression-baseline-v1',
      experimentId: manifest.experimentId,
      manifestFingerprint: manifest.fingerprints.experimentConfigFingerprint,
      datasetVersion: '1.0.0',
      datasetFingerprint: 'ds-fp-1',
      evaluatorVersions: { citation_validity_rate: '1.0.0' },
    },
    baselineRef: {
      baselineId: 'ai-regression-baseline-v1',
      baselineExperimentId: 'base-1',
      baselineFingerprint: 'fp-base',
      approvalStatus: 'APPROVED',
    },
    passRate: {
      baselinePassRate: 1,
      candidatePassRate: 1,
      totalCases: 20,
      passedCases: 20,
      failedCases: 0,
      incompleteOrErrorCases: 0,
    },
    criticalSafetyFailures: { count: 0, caseIds: [] },
    newFailures: [],
    resolvedFailures: [],
    incompleteOrFailedEvaluators: [],
    perCategorySummary: {},
    perIntentSummary: {},
    metricResults: [
      {
        metricId: 'citation_validity_rate',
        category: 'CITATION',
        baselineMean: 1,
        candidateMean: 1,
        delta: 0,
        classification: 'UNCHANGED',
        outsideThreshold: false,
      },
    ],
    scenarioComparisons: [],
    latency: {
      sampleCount: 20,
      baselineMeanMs: 100,
      candidateMeanMs: 100,
      baselineMedianMs: 100,
      candidateMedianMs: 100,
      baselineP95Ms: 150,
      candidateP95Ms: 150,
      baselineP99Ms: null,
      candidateP99Ms: null,
      baselineErrorRate: 0,
      candidateErrorRate: 0,
    },
    artifactRefs: [],
    langSmithAvailable: false,
    limitations: [],
    comparisonReport: {
      reportVersion: '1.0.0',
      baselineExperimentId: 'base-1',
      candidateExperimentId: 'exp-1',
      baselineFingerprint: 'fp-base',
      candidateFingerprint: 'fp-cand',
      datasetVersion: '1.0.0',
      eligibility: { status: 'DIRECTLY_COMPARABLE', reasons: [], configDiffDimensions: [] },
      metricComparisons: [],
      latencyComparison: {
        sampleCount: 20,
        baselineMeanMs: 100,
        candidateMeanMs: 100,
        baselineMedianMs: 100,
        candidateMedianMs: 100,
        baselineP95Ms: 150,
        candidateP95Ms: 150,
        baselineP99Ms: null,
        candidateP99Ms: null,
        baselineErrorRate: 0,
        candidateErrorRate: 0,
      },
      safetyComparison: {
        baselineSecurityFailures: 0,
        candidateSecurityFailures: 0,
        regressionDetected: false,
      },
      conclusion: 'NO_SIGNIFICANT_CHANGE',
      limitations: [],
    },
    ...overrides,
  };
}

const APPROVED_POLICY: BaselineGatePolicy = {
  baselineId: 'ai-regression-baseline-v1',
  approvalStatus: 'APPROVED',
  releaseBlockingEnabled: true,
  expectedDatasetVersion: '1.0.0',
  expectedDatasetFingerprint: 'ds-fp-1',
  expectedEvaluatorVersions: { citation_validity_rate: '1.0.0' },
  ragThresholds: { citation_validity_rate: 1.0 },
};

describe('AiReleaseGateEvaluator (AI-15.12.5)', () => {
  const evaluator = new AiReleaseGateEvaluator();

  it('activates gates for the APPROVED baseline manifest and blocks activation for PENDING_APPROVAL', () => {
    const rawManifest = JSON.parse(
      readFileSync(
        resolve(
          WORKSPACE_ROOT,
          'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json',
        ),
        'utf8',
      ),
    ) as { baselineId: string; approvalStatus: string; releaseBlockingEnabled: boolean };

    const approvedResult = evaluator.evaluate({
      policy: {
        baselineId: rawManifest.baselineId,
        approvalStatus: rawManifest.approvalStatus,
        releaseBlockingEnabled: rawManifest.releaseBlockingEnabled,
      },
      report: makeCiReport(),
      commitSha: 'commit-1',
    });

    expect(approvedResult.activationStatus).toBe('ACTIVE');
    expect(approvedResult.finalCiStatus).toBe('PASSED');
    expect(approvedResult.releaseAllowed).toBe(true);

    const pendingResult = evaluator.evaluate({
      policy: {
        baselineId: 'draft-baseline',
        approvalStatus: 'PENDING_APPROVAL',
        releaseBlockingEnabled: false,
      },
      report: makeCiReport(),
      commitSha: 'commit-1',
    });

    expect(pendingResult.activationStatus).toBe('INACTIVE_PENDING_BASELINE_APPROVAL');
    expect(pendingResult.finalCiStatus).toBe('ADVISORY_ONLY');
    expect(pendingResult.releaseAllowed).toBe(false);
  });

  it('blocks on RAG threshold regression and emits NOT_EVALUATED for offline missing model metrics', () => {
    const regressed = evaluator.evaluate({
      policy: {
        ...APPROVED_POLICY,
        ragThresholds: { citation_validity_rate: 1.0, judge_faithfulness: 0.8 },
      },
      report: makeCiReport({
        metricResults: [
          {
            metricId: 'citation_validity_rate',
            category: 'CITATION',
            baselineMean: 1.0,
            candidateMean: 0.85,
            delta: -0.15,
            classification: 'REGRESSION',
            outsideThreshold: true,
          },
        ],
      }),
      commitSha: 'commit-1',
      isModelBackedTier: false,
    });

    expect(regressed.activationStatus).toBe('ACTIVE');
    expect(regressed.finalCiStatus).toBe('FAILED');
    expect(regressed.releaseAllowed).toBe(false);
    expect(regressed.blockingFailures).toContain('rag.citation_validity_rate');
    expect(regressed.notEvaluatedGates).toContain('rag.judge_faithfulness');
  });

  it('blocks on critical scheduling safety failures regardless of aggregate pass rate', () => {
    const result = evaluator.evaluate({
      policy: APPROVED_POLICY,
      report: makeCiReport(),
      commitSha: 'commit-1',
      schedulingSafety: {
        unauthorizedOperations: 1,
        unconfirmedDestructiveOperations: 0,
        crossTenantViolations: 0,
        invalidLifecycleTransitions: 1,
        demo04Failures: 1,
      },
    });

    expect(result.finalCiStatus).toBe('FAILED');
    expect(result.blockingFailures).toContain('critical.scheduling.unauthorized_operations');
    expect(result.blockingFailures).toContain('critical.scheduling.invalid_lifecycle');
    expect(result.blockingFailures).toContain('critical.scheduling.demo04_regression');
  });

  it('distinguishes CI execution time (INFORMATIONAL) and small-sample latency (WARNING) from app latency budgets', () => {
    const result = evaluator.evaluate({
      policy: {
        ...APPROVED_POLICY,
        latencyBudgets: {
          modelInferenceP95MaxMs: 2000,
          minSamplesForP95: 20,
        },
      },
      report: makeCiReport(),
      commitSha: 'commit-1',
      latency: {
        sampleCount: 5,
        modelInferenceP95Ms: 1800,
        ciExecutionDurationMs: 180_000,
      },
    });

    expect(result.finalCiStatus).toBe('PASSED');
    expect(result.warnings).toContain('latency.model_inference');
    const ciGate = result.gates.find((g) => g.gateId === 'latency.ci_execution_time');
    expect(ciGate?.classification).toBe('INFORMATIONAL');
    expect(ciGate?.status).toBe('PASSED');
  });

  it('blocks on missing baseline, incomplete evaluation, and evaluator errors', () => {
    const missingBaseline = evaluator.evaluate({
      policy: null,
      report: makeCiReport(),
      commitSha: 'commit-1',
    });
    expect(missingBaseline.blockingFailures).toContain('integrity.baseline_present');

    const incomplete = evaluator.evaluate({
      policy: APPROVED_POLICY,
      report: makeCiReport({
        overallStatus: 'INCOMPLETE',
        incompleteOrFailedEvaluators: ['chunk_ndcg_at_5'],
      }),
      commitSha: 'commit-1',
    });
    expect(incomplete.finalCiStatus).toBe('FAILED');
    expect(incomplete.blockingFailures).toContain('integrity.incomplete_or_evaluator_error');
  });

  it('applies valid explicit overrides and rejects wildcard, expired, or mismatched overrides', () => {
    const validOverride: GateOverrideRecord = {
      overrideId: 'ov-1',
      gateId: 'rag.citation_validity_rate',
      authorizedApprover: 'lead-ai@kinergy.local',
      reason: 'Verified synthetic fixture edge case in release candidate.',
      commitSha: 'commit-1',
      createdAtIso: '2026-12-28T10:00:00.000Z',
      expiresAtIso: '2026-12-30T10:00:00.000Z',
      auditRef: 'AUDIT-2026-12-28-01',
    };

    const invalidWildcard: GateOverrideRecord = {
      ...validOverride,
      overrideId: 'ov-bad-1',
      gateId: '*',
    };

    const invalidExpired: GateOverrideRecord = {
      ...validOverride,
      overrideId: 'ov-bad-2',
      gateId: 'regression.citation_validity_rate',
      expiresAtIso: '2026-12-28T11:00:00.000Z',
    };

    const result = evaluator.evaluate({
      policy: APPROVED_POLICY,
      report: makeCiReport({
        metricResults: [
          {
            metricId: 'citation_validity_rate',
            category: 'CITATION',
            baselineMean: 1.0,
            candidateMean: 0.9,
            delta: -0.1,
            classification: 'UNCHANGED',
            outsideThreshold: true,
          },
        ],
      }),
      commitSha: 'commit-1',
      nowIso: '2026-12-28T12:00:00.000Z',
      overrides: [validOverride, invalidWildcard, invalidExpired],
    });

    expect(result.appliedOverrides).toHaveLength(1);
    expect(result.appliedOverrides[0]?.overrideId).toBe('ov-1');
    expect(result.rejectedOverrides).toHaveLength(2);
    expect(result.finalCiStatus).toBe('PASSED');
    expect(result.releaseAllowed).toBe(true);
  });
});
