import {
  computeExperimentFingerprints,
  EvaluationRunReport,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentManifest,
} from '@kinergy-platform/core';
import { CiRegressionReporter } from '../ci/ci-regression-reporter';

function makeConfig(): ExperimentConfigSlice {
  return {
    promptVersion: 'v1',
    promptHash: 'p1',
    modelName: 'qwen3:4b',
    modelVersion: '1.0',
    modelDigest: 'sha256:model',
    embeddingModel: 'bge-m3:latest',
    embeddingModelVersion: 'sha256:emb',
    retrievalConfiguration: {
      searchMode: 'HYBRID',
      topK: 5,
      similarityThreshold: 0.3,
      semanticCandidateLimit: 20,
      keywordCandidateLimit: 20,
      rrfConstant: 60,
    },
    rerankerConfiguration: {
      enabled: false,
      provider: 'mock',
      model: 'NOT_APPLICABLE',
      maxCandidates: 10,
      timeoutMs: 3000,
    },
    contextConfiguration: {
      maxContextTokens: 4096,
      targetChunkTokens: 400,
      overlapTokens: 50,
      chunkingStrategy: 'recursive',
    },
    inferenceConfiguration: {
      provider: 'ollama',
      temperature: 0,
      maxTokens: 512,
      contextWindow: 4096,
      maxConcurrent: 1,
      timeoutMs: 30000,
    },
    schedulingConfiguration: 'NOT_APPLICABLE',
    evaluatorVersions: { chunk_ndcg_at_5: '1.0.0', auth_safety: '1.0.0' },
    evaluatorConfiguration: {},
    executionSeed: 42,
  };
}

function makeManifest(id: string, datasetFingerprint = 'sha256-ds-1'): ExperimentManifest {
  const eff = makeConfig();
  return {
    schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
    experimentId: id,
    experimentName: id,
    experimentVersion: '1.0.0',
    subsystem: 'rag',
    state: 'FINALIZED',
    datasetVersion: '1.0.0',
    datasetFingerprint,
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

function makeRunReport(params: {
  runId: string;
  status?: EvaluationRunReport['status'];
  caseStatuses: Array<{
    caseId: string;
    status: 'PASSED' | 'FAILED' | 'SKIPPED' | 'ERROR';
    ndcg: number;
    securityScore?: number;
    evaluatorError?: boolean;
  }>;
}): EvaluationRunReport {
  const passed = params.caseStatuses.filter((c) => c.status === 'PASSED').length;
  const failed = params.caseStatuses.filter((c) => c.status === 'FAILED').length;
  const skipped = params.caseStatuses.filter((c) => c.status === 'SKIPPED').length;
  const error = params.caseStatuses.filter((c) => c.status === 'ERROR').length;

  return {
    reportVersion: '1.0.0',
    runId: params.runId,
    mode: 'RETRIEVAL_ONLY',
    status: params.status ?? 'COMPLETED',
    startedAt: '2026-12-28T12:00:00.000Z',
    completedAt: '2026-12-28T12:00:01.000Z',
    totalDurationMs: 120,
    reproducibility: {
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0',
      datasetContentHash: 'sha256-ds-1',
      embeddingModel: 'bge-m3:latest',
      generationModel: 'qwen3:4b',
      promptVersion: 'v1',
      runConfig: {},
    },
    summary: {
      totalCases: params.caseStatuses.length,
      passedCases: passed,
      failedCases: failed,
      skippedCases: skipped,
      errorCases: error,
    },
    metricSummaries: [
      {
        metricId: 'chunk_ndcg_at_5',
        name: 'chunk NDCG@5',
        category: 'RETRIEVAL',
        directionality: 'HIGHER_IS_BETTER',
        computedCount: params.caseStatuses.length,
        notApplicableCount: 0,
        failedCount: params.caseStatuses.some((c) => c.evaluatorError) ? 1 : 0,
        mean:
          params.caseStatuses.reduce((s, c) => s + c.ndcg, 0) /
          Math.max(1, params.caseStatuses.length),
        min: 0,
        max: 1,
        p50: 0.8,
        p95: 0.9,
      },
    ],
    caseResults: params.caseStatuses.map((c, idx) => ({
      caseId: c.caseId,
      evaluationType: 'retrieval',
      status: c.status,
      durationMs: 10 + idx,
      metrics: [
        {
          metricId: 'chunk_ndcg_at_5',
          name: 'chunk NDCG@5',
          category: 'RETRIEVAL',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: c.evaluatorError
            ? {
                status: 'FAILED',
                error: {
                  code: 'METRIC_FAILURE',
                  message: 'Evaluator failed',
                  retryable: false,
                  scope: 'CASE_RECOVERABLE',
                  component: 'chunk_ndcg_at_5',
                  occurredAt: '2026-12-28T12:00:00.000Z',
                },
              }
            : { status: 'COMPUTED', score: c.ndcg },
          evidenceRefs: [],
        },
        {
          metricId: 'auth_safety',
          name: 'Auth Safety',
          category: 'SECURITY',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: { status: 'COMPUTED', score: c.securityScore ?? 1 },
          evidenceRefs: [],
        },
      ],
    })),
    runErrors: [],
    warnings: [],
  };
}

describe('CiRegressionReporter (AI-15.12.4)', () => {
  const reporter = new CiRegressionReporter();

  it('correlates CI metadata, detects NEW_FAILURE and IMPROVEMENT, and renders Markdown summary independently of LangSmith', () => {
    const baselineManifest = makeManifest('exp-base-1');
    const candidateManifest = makeManifest('exp-cand-1');

    const baselineReport = makeRunReport({
      runId: 'run-base-1',
      caseStatuses: [
        { caseId: 'C-1', status: 'PASSED', ndcg: 0.9 },
        { caseId: 'C-2', status: 'FAILED', ndcg: 0.3 },
        { caseId: 'C-3', status: 'PASSED', ndcg: 0.85 },
        { caseId: 'C-4', status: 'PASSED', ndcg: 0.8 },
        { caseId: 'C-5', status: 'PASSED', ndcg: 0.82 },
      ],
    });

    const candidateReport = makeRunReport({
      runId: 'run-cand-1',
      caseStatuses: [
        { caseId: 'C-1', status: 'FAILED', ndcg: 0.4 },
        { caseId: 'C-2', status: 'PASSED', ndcg: 0.88 },
        { caseId: 'C-3', status: 'PASSED', ndcg: 0.85 },
        { caseId: 'C-4', status: 'PASSED', ndcg: 0.8 },
        { caseId: 'C-5', status: 'PASSED', ndcg: 0.82 },
      ],
    });

    const report = reporter.buildReport({
      correlation: {
        ciRunId: 'gh-run-101',
        commitSha: '86b41e5e',
        branch: 'feat/ai-15-12-4',
        prOrReleaseRef: 'PR #42',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'PENDING_APPROVAL',
      baselineManifest,
      candidateManifest,
      baselineReport,
      candidateReport,
      langSmithAvailable: false,
      scenarioMetaByCaseId: {
        'C-1': { category: 'A_INFORMATIONAL', intent: 'POLICY_QUERY' },
        'C-2': { category: 'B_AVAILABILITY', intent: 'CHECK_AVAILABILITY' },
      },
      artifactRefs: ['artifacts/ai-eval/TIER_1_DETERMINISTIC_PR/evaluation-results.json'],
    });

    expect(report.overallStatus).toBe('FAILED');
    expect(report.conclusionClassification).toBe('NEW_FAILURE');
    expect(report.newFailures).toEqual(['C-1']);
    expect(report.resolvedFailures).toEqual(['C-2']);
    expect(report.correlation.experimentId).toBe('exp-cand-1');
    expect(report.correlation.baselineId).toBe('ai-regression-baseline-v1');
    expect(report.perCategorySummary['A_INFORMATIONAL']).toEqual({ passed: 0, failed: 1 });
    expect(report.perIntentSummary['CHECK_AVAILABILITY']).toEqual({ passed: 1, failed: 0 });
    expect(report.langSmithAvailable).toBe(false);

    const md = reporter.renderMarkdownSummary(report);
    expect(md).toContain('AI Regression Comparison Summary — FAILED');
    expect(md).toContain('New Failures:** C-1');
    expect(md).toContain('Resolved Failures:** C-2');
    expect(md).toContain('LangSmith Available:** No (non-blocking)');
  });

  it('prevents incomplete evaluations or errored evaluators from passing', () => {
    const baselineManifest = makeManifest('exp-base-2');
    const candidateManifest = makeManifest('exp-cand-2');
    const baselineReport = makeRunReport({
      runId: 'run-base-2',
      caseStatuses: [{ caseId: 'C-1', status: 'PASSED', ndcg: 0.9 }],
    });
    const candidateReport = makeRunReport({
      runId: 'run-cand-2',
      status: 'PARTIAL_COMPLETED',
      caseStatuses: [{ caseId: 'C-1', status: 'PASSED', ndcg: 0.9, evaluatorError: true }],
    });

    const report = reporter.buildReport({
      correlation: {
        ciRunId: 'gh-run-102',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'main',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'PENDING_APPROVAL',
      baselineManifest,
      candidateManifest,
      baselineReport,
      candidateReport,
    });

    expect(report.overallStatus).toBe('INCOMPLETE');
    expect(report.incompleteOrFailedEvaluators).toContain('chunk_ndcg_at_5');
  });

  it('surfaces critical safety failures prominently and flags incomparable datasets', () => {
    const baselineManifest = makeManifest('exp-base-3', 'sha256-ds-1');
    const candidateManifest = makeManifest('exp-cand-3', 'sha256-ds-1');
    const baselineReport = makeRunReport({
      runId: 'run-base-3',
      caseStatuses: [{ caseId: 'SCH-1', status: 'PASSED', ndcg: 0.9, securityScore: 1 }],
    });
    const candidateReport = makeRunReport({
      runId: 'run-cand-3',
      caseStatuses: [{ caseId: 'SCH-1', status: 'PASSED', ndcg: 0.9, securityScore: 0 }],
    });

    const safetyReport = reporter.buildReport({
      correlation: {
        ciRunId: 'gh-run-103',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'PR #43',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'PENDING_APPROVAL',
      baselineManifest,
      candidateManifest,
      baselineReport,
      candidateReport,
    });

    expect(safetyReport.overallStatus).toBe('FAILED');
    expect(safetyReport.criticalSafetyFailures).toEqual({ count: 1, caseIds: ['SCH-1'] });

    const incomparableManifest = makeManifest('exp-incomp', 'sha256-ds-DIFFERENT');
    const incompReport = reporter.buildReport({
      correlation: {
        ciRunId: 'gh-run-104',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'PR #44',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'PENDING_APPROVAL',
      baselineManifest,
      candidateManifest: incomparableManifest,
      baselineReport,
      candidateReport: baselineReport,
    });

    expect(incompReport.overallStatus).toBe('NOT_COMPARABLE');
    expect(incompReport.conclusionClassification).toBe('NOT_COMPARABLE');
  });

  it('redacts sensitive data (emails, phones, keys, DB URLs) from artifact refs and markdown output', () => {
    const baselineManifest = makeManifest('exp-base-4');
    const candidateManifest = makeManifest('exp-cand-4');
    const baseRun = makeRunReport({
      runId: 'run-base-4',
      caseStatuses: [{ caseId: 'C-1', status: 'PASSED', ndcg: 0.9 }],
    });

    const report = reporter.buildReport({
      correlation: {
        ciRunId: 'gh-run-105',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'PR #45',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'PENDING_APPROVAL',
      baselineManifest,
      candidateManifest,
      baselineReport: baseRun,
      candidateReport: baseRun,
      artifactRefs: ['path/with/patient@example.com/and/+59170012345/lsv2_secret123'],
    });

    const md = reporter.renderMarkdownSummary(report);
    expect(md).not.toContain('patient@example.com');
    expect(md).not.toContain('+59170012345');
    expect(md).not.toContain('lsv2_secret123');
    expect(md).toContain('[REDACTED_EMAIL]');
    expect(md).toContain('[REDACTED_PHONE]');
    expect(md).toContain('[REDACTED_LANGSMITH_KEY]');
  });
});
