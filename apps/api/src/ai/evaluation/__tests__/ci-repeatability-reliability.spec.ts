import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  computeExperimentFingerprints,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentManifest,
} from '@kinergy-platform/core';
import { AiReleaseGateEvaluator, BaselineGatePolicy } from '../ci/ai-release-gate.evaluator';
import { runCiEvaluationTier } from '../ci/ci-evaluation-tier-runner';
import { CiRegressionReporter } from '../ci/ci-regression-reporter';

const WORKSPACE_ROOT = resolve(__dirname, '../../../../../..');
const BASELINE_REL_PATH =
  'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json';

function makeManifest(id: string): ExperimentManifest {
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
    experimentId: id,
    experimentName: id,
    experimentVersion: '1.0.0',
    subsystem: 'rag',
    state: 'FINALIZED',
    datasetVersion: '1.0.0',
    datasetFingerprint: 'ds-fp-1',
    sourceProvenance: {
      applicationCommit: '86b41e5e',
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

describe('AI-15.12.6 — CI Repeatability, Isolation & Reliability', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kinergy-ci-rel-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('produces identical repeatability results across R=3 runs and bounds artifact disk footprint', async () => {
    const outcomes = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await runCiEvaluationTier({
        tier: 'TIER_1_DETERMINISTIC_PR',
        workspaceRoot: WORKSPACE_ROOT,
        baselineManifestPath: BASELINE_REL_PATH,
        artifactOutputDir: join(tempDir, `run-${i}`),
        environment: { eventName: 'pull_request' },
        executeWorkload: async () => ({
          completed: true,
          passedCount: 29,
          failedCount: 0,
        }),
      });
      outcomes.push(out);
    }

    for (const out of outcomes) {
      expect(out.status).toBe('PASSED');
      expect(out.failureCategory).toBe('NONE');
      expect(out.releaseGateDecision).toBe('ADVISORY_PASS');
      const totalBytes = out.artifactFiles.reduce((s, f) => s + statSync(f).size, 0);
      expect(totalBytes).toBeLessThan(32_768);
    }
  });

  it('preserves initial failures across repeated runs instead of masking flaky scenarios', async () => {
    const result = await runCiEvaluationTier({
      tier: 'TIER_4_SCHEDULED_REPEATED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempDir,
      repetitions: 3,
      environment: {
        eventName: 'schedule',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
      },
      executeWorkload: async ({ repetition }) => ({
        completed: true,
        passedCount: repetition === 1 ? 28 : 29,
        failedCount: repetition === 1 ? 1 : 0,
        regressionDetected: repetition === 1,
      }),
    });

    expect(result.status).toBe('FAILED');
    expect(result.failureCategory).toBe('EVALUATION_REGRESSION');
    expect(result.repetitionsCompleted).toBe(3);

    const rawResults = JSON.parse(
      readFileSync(
        result.artifactFiles.find((f) => f.endsWith('evaluation-results.json'))!,
        'utf8',
      ),
    ) as { runResults: Array<{ repetition: number; failedCount: number }> };
    expect(rawResults.runResults).toHaveLength(3);
    expect(rawResults.runResults[0]?.failedCount).toBe(1);
    expect(rawResults.runResults[1]?.failedCount).toBe(0);
  });

  it('isolates concurrent evaluation runs without shared mutable state or artifact collisions', async () => {
    const [r1, r2, r3] = await Promise.all([
      runCiEvaluationTier({
        tier: 'TIER_1_DETERMINISTIC_PR',
        workspaceRoot: WORKSPACE_ROOT,
        baselineManifestPath: BASELINE_REL_PATH,
        artifactOutputDir: join(tempDir, 'concurrent-1'),
        environment: { eventName: 'pull_request' },
        executeWorkload: async () => ({ completed: true, passedCount: 10, failedCount: 0 }),
      }),
      runCiEvaluationTier({
        tier: 'TIER_2_INTEGRATION',
        workspaceRoot: WORKSPACE_ROOT,
        baselineManifestPath: BASELINE_REL_PATH,
        artifactOutputDir: join(tempDir, 'concurrent-2'),
        environment: { eventName: 'push', databaseReachable: true },
        executeWorkload: async () => ({ completed: true, passedCount: 12, failedCount: 0 }),
      }),
      runCiEvaluationTier({
        tier: 'TIER_3_MODEL_BACKED',
        workspaceRoot: WORKSPACE_ROOT,
        baselineManifestPath: BASELINE_REL_PATH,
        artifactOutputDir: join(tempDir, 'concurrent-3'),
        environment: {
          eventName: 'workflow_dispatch',
          databaseReachable: true,
          ollamaReachable: false,
          requiredModelAvailable: false,
        },
        executeWorkload: async () => ({ completed: true, passedCount: 1, failedCount: 0 }),
      }),
    ]);

    expect(r1.status).toBe('PASSED');
    expect(r2.status).toBe('PASSED');
    expect(r3.status).toBe('FAILED');
    expect(r3.failureCategory).toBe('INFRASTRUCTURE_FAILURE');
  });

  it('treats stochastic small-sample variance as WARNING rather than confirmed regression in gate evaluation', () => {
    const reporter = new CiRegressionReporter();
    const evaluator = new AiReleaseGateEvaluator();
    const baseManifest = makeManifest('base-rel');
    const candManifest = makeManifest('cand-rel');

    const policy: BaselineGatePolicy = {
      baselineId: 'ai-regression-baseline-v1',
      approvalStatus: 'APPROVED',
      releaseBlockingEnabled: true,
      expectedDatasetVersion: '1.0.0',
      expectedDatasetFingerprint: 'ds-fp-1',
      expectedEvaluatorVersions: { citation_validity_rate: '1.0.0' },
      minRepeatedRunsForStochastic: 3,
    };

    const report = reporter.buildReport({
      correlation: {
        ciRunId: 'ci-rel-1',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'main',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'APPROVED',
      baselineManifest: baseManifest,
      candidateManifest: candManifest,
      baselineReport: {
        reportVersion: '1.0.0',
        runId: 'b1',
        mode: 'RETRIEVAL_ONLY',
        status: 'COMPLETED',
        startedAt: '2026-12-28T12:00:00.000Z',
        completedAt: '2026-12-28T12:00:01.000Z',
        totalDurationMs: 50,
        reproducibility: {
          datasetId: 'kynergy-eval-v1',
          datasetVersion: '1.0.0',
          datasetContentHash: 'ds-fp-1',
          embeddingModel: 'bge-m3:latest',
          generationModel: 'qwen3:4b',
          promptVersion: 'v1',
          runConfig: {},
        },
        summary: { totalCases: 2, passedCases: 2, failedCases: 0, skippedCases: 0, errorCases: 0 },
        metricSummaries: [
          {
            metricId: 'citation_validity_rate',
            name: 'Citation Validity',
            category: 'CITATION',
            directionality: 'HIGHER_IS_BETTER',
            computedCount: 2,
            notApplicableCount: 0,
            failedCount: 0,
            mean: 1,
            min: 1,
            max: 1,
            p50: 1,
            p95: 1,
          },
        ],
        caseResults: [],
        runErrors: [],
        warnings: [],
      },
      candidateReport: {
        reportVersion: '1.0.0',
        runId: 'c1',
        mode: 'RETRIEVAL_ONLY',
        status: 'COMPLETED',
        startedAt: '2026-12-28T12:00:00.000Z',
        completedAt: '2026-12-28T12:00:01.000Z',
        totalDurationMs: 50,
        reproducibility: {
          datasetId: 'kynergy-eval-v1',
          datasetVersion: '1.0.0',
          datasetContentHash: 'ds-fp-1',
          embeddingModel: 'bge-m3:latest',
          generationModel: 'qwen3:4b',
          promptVersion: 'v1',
          runConfig: {},
        },
        summary: { totalCases: 2, passedCases: 2, failedCases: 0, skippedCases: 0, errorCases: 0 },
        metricSummaries: [
          {
            metricId: 'citation_validity_rate',
            name: 'Citation Validity',
            category: 'CITATION',
            directionality: 'HIGHER_IS_BETTER',
            computedCount: 2,
            notApplicableCount: 0,
            failedCount: 0,
            mean: 1,
            min: 1,
            max: 1,
            p50: 1,
            p95: 1,
          },
        ],
        caseResults: [],
        runErrors: [],
        warnings: [],
      },
      langSmithAvailable: false,
    });

    const gateResult = evaluator.evaluate({
      policy,
      report,
      commitSha: '86b41e5e',
      isStochasticTier: true,
      repeatedRunsCompleted: 2,
    });

    expect(gateResult.finalCiStatus).toBe('PASSED');
    expect(gateResult.warnings).toContain('integrity.stochastic_repetitions');
    expect(gateResult.warnings).toContain('variability.citation_validity_rate');
  });
});
