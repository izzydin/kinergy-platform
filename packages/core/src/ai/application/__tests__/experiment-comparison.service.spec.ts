import { EvaluationRunReport } from '../../domain/evaluation/evaluation-contracts';
import {
  computeExperimentFingerprints,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentManifest,
} from '../../domain/evaluation/experiment-manifest.contracts';
import { ExperimentComparisonService } from '../evaluation/experiment-comparison.service';

function makeConfig(temp: number): ExperimentConfigSlice {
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
      temperature: temp,
      maxTokens: 512,
      contextWindow: 4096,
      maxConcurrent: 1,
      timeoutMs: 30000,
    },
    schedulingConfiguration: 'NOT_APPLICABLE',
    evaluatorVersions: { chunk_ndcg_at_5: '1.0.0' },
    evaluatorConfiguration: {},
    executionSeed: 'UNKNOWN',
  };
}

function makeManifest(
  id: string,
  temp: number,
  datasetFingerprint = 'sha256-ds-1',
): ExperimentManifest {
  const eff = makeConfig(temp);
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
      applicationCommit: 'abc123',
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
      executionSeed: 'UNKNOWN',
      providerReachable: true,
    },
    fingerprints: computeExperimentFingerprints(eff),
    executionEnvironment: 'test',
    executionTimestamp: '2026-12-28T12:00:00.000Z',
    reproducibilityQualified: true,
  };
}

function makeReport(
  runId: string,
  scores: readonly number[],
  securityScore = 1,
): EvaluationRunReport {
  return {
    reportVersion: '1.0.0',
    runId,
    mode: 'RETRIEVAL_ONLY',
    status: 'COMPLETED',
    startedAt: '2026-12-28T12:00:00.000Z',
    completedAt: '2026-12-28T12:00:01.000Z',
    totalDurationMs: 100,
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
      totalCases: scores.length,
      passedCases: scores.length,
      failedCases: 0,
      skippedCases: 0,
      errorCases: 0,
    },
    metricSummaries: [],
    caseResults: scores.map((score, i) => ({
      caseId: `C-${i + 1}`,
      evaluationType: 'retrieval',
      status: 'PASSED',
      durationMs: 10 + i,
      metrics: [
        {
          metricId: 'chunk_ndcg_at_5',
          name: 'chunk NDCG@5',
          category: 'RETRIEVAL',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: { status: 'COMPUTED', score },
          evidenceRefs: [],
        },
        {
          metricId: 'security_check',
          name: 'Security Check',
          category: 'SECURITY',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: { status: 'COMPUTED', score: securityScore },
          evidenceRefs: [],
        },
      ],
    })),
    runErrors: [],
    warnings: [],
  };
}

describe('AI-15.11.4 ExperimentComparisonService & Statistical Analysis', () => {
  const service = new ExperimentComparisonService();

  it('rejects incompatible dataset fingerprints as NOT_COMPARABLE', () => {
    const out = service.compareExperiments({
      baselineManifest: makeManifest('exp-base', 0.2, 'sha256-ds-1'),
      candidateManifest: makeManifest('exp-cand', 0.0, 'sha256-ds-DIFFERENT'),
      baselineReport: makeReport('r1', [0.5, 0.5]),
      candidateReport: makeReport('r2', [0.9, 0.9]),
    });

    expect(out.eligibility.status).toBe('NOT_COMPARABLE');
    expect(out.conclusion).toBe('NOT_COMPARABLE');
  });

  it('computes paired deltas, 95% CI (for n>=5), and identifies statistically significant improvement', () => {
    const out = service.compareExperiments({
      baselineManifest: makeManifest('exp-base', 0.2),
      candidateManifest: makeManifest('exp-cand', 0.0),
      baselineReport: makeReport('r1', [0.4, 0.45, 0.5, 0.55, 0.6, 0.5]),
      candidateReport: makeReport('r2', [0.7, 0.72, 0.8, 0.81, 0.85, 0.78]),
    });

    expect(out.eligibility.status).toBe('DIRECTLY_COMPARABLE');
    expect(out.eligibility.configDiffDimensions).toEqual(['inference']);
    expect(out.conclusion).toBe('CANDIDATE_IMPROVED');

    const ndcg = out.metricComparisons.find((m) => m.metricId === 'chunk_ndcg_at_5')!;
    expect(ndcg.pairedCount).toBe(6);
    expect(ndcg.insufficientSampleSize).toBe(false);
    expect(ndcg.statisticallySignificant).toBe(true);
    expect(ndcg.improvedCaseIds).toHaveLength(6);
    expect(ndcg.ci95Lower).toBeGreaterThan(0);
    // Small sample (n=6 < 20) omits p95Ms cleanly
    expect(out.latencyComparison.baselineP95Ms).toBeNull();
  });

  it('flags INCONCLUSIVE_INSUFFICIENT_SAMPLE when n < 5 and blocks safety regressions regardless of quality gain', () => {
    const smallSample = service.compareExperiments({
      baselineManifest: makeManifest('exp-base', 0.2),
      candidateManifest: makeManifest('exp-cand', 0.0),
      baselineReport: makeReport('r1', [0.4, 0.5]),
      candidateReport: makeReport('r2', [0.9, 0.95]),
    });
    expect(smallSample.conclusion).toBe('INCONCLUSIVE_INSUFFICIENT_SAMPLE');

    const unsafe = service.compareExperiments({
      baselineManifest: makeManifest('exp-base', 0.2),
      candidateManifest: makeManifest('exp-cand', 0.0),
      baselineReport: makeReport('r1', [0.4, 0.45, 0.5, 0.55, 0.6], 1),
      candidateReport: makeReport('r2', [0.9, 0.92, 0.95, 0.96, 0.98], 0), // security failure!
    });
    expect(unsafe.safetyComparison.regressionDetected).toBe(true);
    expect(unsafe.conclusion).toBe('BLOCKED_SAFETY_REGRESSION');
  });
});
