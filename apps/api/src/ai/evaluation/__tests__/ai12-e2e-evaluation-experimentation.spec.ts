import {
  computeExperimentFingerprints,
  DeterministicCitationValidityEvaluator,
  EvaluationRunReport,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentComparisonService,
  ExperimentConfigSlice,
  ExperimentManifest,
} from '@kinergy-platform/core';
import { AiReleaseGateEvaluator, BaselineGatePolicy } from '../ci/ai-release-gate.evaluator';
import { CiRegressionReporter } from '../ci/ci-regression-reporter';

function makeExperimentConfig(overrides?: Partial<ExperimentConfigSlice>): ExperimentConfigSlice {
  return {
    promptVersion: 'kinergy-rag-v1.0.0',
    promptHash: 'sha256:prompt-v1',
    modelName: 'qwen3:4b',
    modelVersion: '1.0.0',
    modelDigest: 'sha256:qwen3-4b',
    embeddingModel: 'bge-m3:latest',
    embeddingModelVersion: 'sha256:bge-m3',
    retrievalConfiguration: {
      searchMode: 'HYBRID',
      topK: 5,
      similarityThreshold: 0.5,
      semanticCandidateLimit: 20,
      keywordCandidateLimit: 20,
      rrfConstant: 60,
    },
    rerankerConfiguration: {
      enabled: true,
      provider: 'local-cross-encoder',
      model: 'bge-reranker-m3',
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
    evaluatorVersions: { citation_validity_rate: '1.0.0', auth_safety: '1.0.0' },
    evaluatorConfiguration: {},
    executionSeed: 42,
    ...overrides,
  };
}

function makeManifest(params: {
  id: string;
  subsystem?: 'rag' | 'scheduling';
  datasetVersion?: string;
  datasetFingerprint?: string;
  configOverrides?: Partial<ExperimentConfigSlice>;
}): ExperimentManifest {
  const eff = makeExperimentConfig(params.configOverrides);
  return {
    schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
    experimentId: params.id,
    experimentName: params.id,
    experimentVersion: '1.0.0',
    subsystem: params.subsystem ?? 'rag',
    state: 'FINALIZED',
    datasetVersion: params.datasetVersion ?? '1.0.0',
    datasetFingerprint:
      params.datasetFingerprint ??
      'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
    sourceProvenance: {
      applicationCommit: '86b41e5e396d51caec21c1c6fc5cf00b43e4a866',
      applicationDirtyState: false,
      dirtyFileCount: 0,
      dirtyFilePaths: [],
      dependencyLockFingerprint: 'lock-v1',
      runtimeVersion: { nodeVersion: 'v22.0.0', platform: 'win32', arch: 'x64' },
      packageVersions: {},
      featureFlags: {},
    },
    requestedConfig: { inferenceConfiguration: eff.inferenceConfiguration },
    effectiveConfig: eff,
    observedRuntime: {
      modelName: 'qwen3:4b',
      modelVersion: '1.0.0',
      modelDigest: 'sha256:qwen3-4b',
      embeddingModelDigest: 'sha256:bge-m3',
      executionSeed: 42,
      providerReachable: true,
    },
    fingerprints: computeExperimentFingerprints(eff),
    executionEnvironment: 'ci',
    executionTimestamp: '2026-12-28T13:00:00.000Z',
    reproducibilityQualified: true,
  };
}

function makeReport(params: {
  runId: string;
  status?: EvaluationRunReport['status'];
  cases: Array<{ id: string; status: 'PASSED' | 'FAILED'; score: number; securityScore?: number }>;
}): EvaluationRunReport {
  const passed = params.cases.filter((c) => c.status === 'PASSED').length;
  const failed = params.cases.filter((c) => c.status === 'FAILED').length;
  const mean = params.cases.reduce((acc, c) => acc + c.score, 0) / Math.max(1, params.cases.length);

  return {
    reportVersion: '1.0.0',
    runId: params.runId,
    mode: 'END_TO_END',
    status: params.status ?? 'COMPLETED',
    startedAt: '2026-12-28T13:00:00.000Z',
    completedAt: '2026-12-28T13:00:02.000Z',
    totalDurationMs: 200,
    reproducibility: {
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0',
      datasetContentHash: 'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
      embeddingModel: 'bge-m3:latest',
      generationModel: 'qwen3:4b',
      promptVersion: 'kinergy-rag-v1.0.0',
      runConfig: {},
    },
    summary: {
      totalCases: params.cases.length,
      passedCases: passed,
      failedCases: failed,
      skippedCases: 0,
      errorCases: 0,
    },
    metricSummaries: [
      {
        metricId: 'citation_validity_rate',
        name: 'Citation Validity Rate',
        category: 'CITATION',
        directionality: 'HIGHER_IS_BETTER',
        computedCount: params.cases.length,
        notApplicableCount: 0,
        failedCount: 0,
        mean,
        min: Math.min(...params.cases.map((c) => c.score)),
        max: Math.max(...params.cases.map((c) => c.score)),
        p50: mean,
        p95: mean,
      },
    ],
    caseResults: params.cases.map((c, idx) => ({
      caseId: c.id,
      evaluationType: 'generation',
      status: c.status,
      durationMs: 20 + idx,
      metrics: [
        {
          metricId: 'citation_validity_rate',
          name: 'Citation Validity Rate',
          category: 'CITATION',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: { status: 'COMPUTED', score: c.score },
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

describe('AI-15.13.6 — AI Evaluation, Dataset & Experimentation E2E Integration', () => {
  it('evaluates deterministic RAG citations consistently across R=3 runs and distinguishes missing inputs as SKIPPED', async () => {
    const evaluator = new DeterministicCitationValidityEvaluator();
    const scores: Array<number | null> = [];

    for (let i = 0; i < 3; i += 1) {
      const res = await evaluator.evaluate({
        caseId: 'KYN-EVAL-POL-001',
        datasetId: 'kynergy-eval-v1',
        datasetVersion: '1.0.0',
        language: 'es',
        query: '¿Vigencia del Plan Mensual?',
        generation: {
          query: '¿Vigencia del Plan Mensual?',
          contextRef: { contextHash: 'ctx-1', includedChunkIds: ['chunk-1'] },
          answer: '30 días [S1].',
          grounded: true,
          citedChunkIds: ['chunk-1'],
          unverifiedChunkIds: [],
          abstentionReason: null,
          modelProvider: 'ollama',
          modelIdentifier: 'qwen3:4b',
          promptVersion: 'kinergy-rag-v1.0.0',
          generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
          inputTokens: { available: true, value: 100 },
          outputTokens: { available: true, value: 15 },
          timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
          totalDurationMs: 120,
          status: 'COMPLETED',
        },
      });
      expect(res.status).toBe('PASS');
      scores.push(res.score);
    }
    expect(scores).toEqual([1, 1, 1]);

    const skippedRes = await evaluator.evaluate({
      caseId: 'KYN-EVAL-MISSING',
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0',
      language: 'es',
      query: 'Missing generation output',
    });
    expect(skippedRes.status).toBe('SKIPPED');
    expect(skippedRes.score).toBeNull();
  });

  it('compares RAG prompt/reranker & Scheduling variants and blocks regressions and safety violations independently of LangSmith', () => {
    const comparisonSvc = new ExperimentComparisonService();
    const reporter = new CiRegressionReporter();
    const gateEvaluator = new AiReleaseGateEvaluator();

    const baseManifest = makeManifest({ id: 'exp-rag-base' });
    const promptVariantManifest = makeManifest({
      id: 'exp-rag-prompt-v2',
      configOverrides: { promptVersion: 'kinergy-rag-v2.0.0', promptHash: 'sha256:prompt-v2' },
    });
    const schedulingManifest = makeManifest({
      id: 'exp-sched-v1',
      subsystem: 'scheduling',
      datasetFingerprint: '922F6E495CF477E3153D0C8BFEEA3F2ACE3375C3051A1B2D4DEFD6DF5BE04D23',
      configOverrides: { promptVersion: 'kinergy-sched-v1.0.0' },
    });

    expect(baseManifest.fingerprints.experimentConfigFingerprint).not.toBe(
      promptVariantManifest.fingerprints.experimentConfigFingerprint,
    );

    const baseReport = makeReport({
      runId: 'run-base',
      cases: [
        { id: 'C-1', status: 'PASSED', score: 1 },
        { id: 'C-2', status: 'PASSED', score: 1 },
        { id: 'C-3', status: 'PASSED', score: 1 },
        { id: 'C-4', status: 'PASSED', score: 1 },
        { id: 'C-5', status: 'PASSED', score: 1 },
      ],
    });

    const regressedReport = makeReport({
      runId: 'run-regressed',
      cases: [
        { id: 'C-1', status: 'FAILED', score: 0 },
        { id: 'C-2', status: 'PASSED', score: 1 },
        { id: 'C-3', status: 'PASSED', score: 1 },
        { id: 'C-4', status: 'PASSED', score: 1 },
        { id: 'C-5', status: 'PASSED', score: 1 },
      ],
    });

    // Incompatible subsystem comparison must return NOT_COMPARABLE
    const incompatibleComp = comparisonSvc.compareExperiments({
      baselineManifest: baseManifest,
      candidateManifest: schedulingManifest,
      baselineReport: baseReport,
      candidateReport: baseReport,
    });
    expect(incompatibleComp.eligibility.status).toBe('NOT_COMPARABLE');

    // Regression detection + gate blocking (LangSmith unavailable = non-blocking)
    const ciReport = reporter.buildReport({
      correlation: {
        ciRunId: 'ci-e2e-1',
        commitSha: '86b41e5e',
        branch: 'main',
        prOrReleaseRef: 'PR #99',
        baselineId: 'ai-regression-baseline-v1',
      },
      baselineApprovalStatus: 'APPROVED',
      baselineManifest: baseManifest,
      candidateManifest: promptVariantManifest,
      baselineReport: baseReport,
      candidateReport: regressedReport,
      langSmithAvailable: false,
      minThresholds: { citation_validity_rate: 1.0 },
    });

    expect(ciReport.overallStatus).toBe('FAILED');
    expect(ciReport.newFailures).toEqual(['C-1']);
    expect(ciReport.langSmithAvailable).toBe(false);

    const policy: BaselineGatePolicy = {
      baselineId: 'ai-regression-baseline-v1',
      approvalStatus: 'APPROVED',
      releaseBlockingEnabled: true,
      expectedDatasetVersion: '1.0.0',
      expectedDatasetFingerprint: baseManifest.datasetFingerprint,
      ragThresholds: { citation_validity_rate: 1.0 },
    };

    const gateDecision = gateEvaluator.evaluate({
      policy,
      report: ciReport,
      commitSha: '86b41e5e',
    });
    expect(gateDecision.finalCiStatus).toBe('FAILED');
    expect(gateDecision.releaseAllowed).toBe(false);
    expect(gateDecision.blockingFailures).toContain('rag.citation_validity_rate');
  });
});
