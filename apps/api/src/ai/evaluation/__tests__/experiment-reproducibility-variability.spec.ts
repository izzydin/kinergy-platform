import {
  computeExperimentFingerprints,
  EvaluationRunReport,
  ExperimentComparisonService,
} from '@kinergy-platform/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ExperimentManifestService,
  FilesystemExperimentManifestRepository,
} from '../experiment-manifest.service';
import { ReproducibleExperimentRunner } from '../reproducible-experiment.runner';

function makeReportWithScores(
  runId: string,
  scores: readonly number[],
  latencyMs = 20,
): EvaluationRunReport {
  return {
    reportVersion: '1.0.0',
    runId,
    mode: 'GENERATION_ONLY',
    status: 'COMPLETED',
    startedAt: '2026-12-28T12:00:00.000Z',
    completedAt: '2026-12-28T12:00:01.000Z',
    totalDurationMs: scores.length * latencyMs,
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
    metricSummaries: [
      {
        metricId: 'semantic_faithfulness_score',
        name: 'Semantic Faithfulness Score',
        category: 'GENERATION',
        directionality: 'HIGHER_IS_BETTER',
        computedCount: scores.length,
        notApplicableCount: 0,
        failedCount: 0,
        mean: scores.reduce((a, b) => a + b, 0) / scores.length,
        min: Math.min(...scores),
        max: Math.max(...scores),
        p50: scores[Math.floor(scores.length / 2)] ?? null,
        p95: null,
      },
    ],
    caseResults: scores.map((score, i) => ({
      caseId: `C-${i + 1}`,
      evaluationType: 'generation',
      status: 'PASSED',
      durationMs: latencyMs + i,
      metrics: [
        {
          metricId: 'semantic_faithfulness_score',
          name: 'Semantic Faithfulness Score',
          category: 'GENERATION',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: { status: 'COMPUTED', score },
          evidenceRefs: [],
        },
      ],
    })),
    runErrors: [],
    warnings: [],
  };
}

describe('AI-15.11.6 Experiment Reproducibility & Variability Validation', () => {
  const manifestService = new ExperimentManifestService();
  const comparisonService = new ExperimentComparisonService();

  it('replays all 7 representative RAG & Scheduling configurations from saved manifests identically', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinergy-replay-'));
    try {
      const repo = new FilesystemExperimentManifestRepository(tmpDir);
      const specs = [
        { id: 'rep-rag-model', sub: 'rag' as const, aiConfig: { chatModel: 'qwen3:4b' } },
        {
          id: 'rep-rag-prompt',
          sub: 'rag' as const,
          aiConfig: { chatTemperature: 0.1 },
          promptVersion: 'v2',
        },
        {
          id: 'rep-rag-ret',
          sub: 'rag' as const,
          aiConfig: { retrievalDefaultTopK: 8, retrievalRrfConstant: 40 },
        },
        { id: 'rep-rag-rerank', sub: 'rag' as const, aiConfig: { retrievalRerankerEnabled: true } },
        { id: 'rep-rag-ctx', sub: 'rag' as const, aiConfig: { chatContextWindow: 8192 } },
        {
          id: 'rep-sched-prompt',
          sub: 'scheduling' as const,
          aiConfig: {},
          promptVersion: 'sched-v2',
        },
        { id: 'rep-sched-model', sub: 'scheduling' as const, aiConfig: { chatModel: 'qwen3:8b' } },
      ];

      for (const spec of specs) {
        const m = manifestService.buildManifest({
          experimentId: spec.id,
          experimentName: spec.id,
          subsystem: spec.sub,
          datasetVersion: '1.0.0',
          datasetFingerprint: 'sha256-ds-1',
          aiConfig: spec.aiConfig,
          promptVersion: spec.promptVersion ?? 'v1',
          evaluatorVersions: { eval_1: '1.0.0' },
        });
        repo.saveManifest(m);

        const reloaded = repo.findManifestById(spec.id)!;
        expect(computeExperimentFingerprints(reloaded.effectiveConfig)).toEqual(m.fingerprints);

        let replayedFingerprint: string | undefined;
        const runner = new ReproducibleExperimentRunner({
          resolveDatasetFingerprint: async () => 'sha256-ds-1',
          executeRag: async (inCfg) => {
            replayedFingerprint = inCfg.manifest.fingerprints.experimentConfigFingerprint;
            return makeReportWithScores(inCfg.runId, [0.8, 0.85, 0.9, 0.88, 0.87]);
          },
          executeScheduling: async (inCfg) => {
            replayedFingerprint = inCfg.manifest.fingerprints.experimentConfigFingerprint;
            return makeReportWithScores(inCfg.runId, [1, 1, 1, 1, 1]);
          },
        });

        const execRes = await runner.runFromManifest({
          manifest: reloaded,
          workload: spec.sub === 'rag' ? 'RAG_ONLY' : 'SCHEDULING_ONLY',
        });
        expect(execRes.state).toBe('FINALIZED');
        expect(replayedFingerprint).toBe(m.fingerprints.experimentConfigFingerprint);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes stochastic within-config variation from genuine improvement and flags missing model digests', () => {
    const baseM = manifestService.buildManifest({
      experimentId: 'var-base',
      experimentName: 'var-base',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds-1',
      aiConfig: { chatTemperature: 0.2 },
      promptVersion: 'v1',
      evaluatorVersions: { semantic_faithfulness_score: '1.0.0' },
    });
    const candM = manifestService.buildManifest({
      experimentId: 'var-cand',
      experimentName: 'var-cand',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds-1',
      aiConfig: { chatTemperature: 0.0 },
      promptVersion: 'v1',
      evaluatorVersions: { semantic_faithfulness_score: '1.0.0' },
      observedRuntime: { modelDigest: 'sha256:observed-qwen3' },
    });

    const rep1 = makeReportWithScores('r1', [0.7, 0.72, 0.68, 0.74, 0.71], 20);
    const rep2 = makeReportWithScores('r2', [0.73, 0.71, 0.7, 0.72, 0.74], 22);
    const rep3 = makeReportWithScores('r3', [0.72, 0.7, 0.71, 0.73, 0.72], 21);

    // Candidate has noisy/non-significant delta vs rep1
    const noisyCand = makeReportWithScores('c1', [0.71, 0.7, 0.72, 0.71, 0.7], 45);

    const comp = comparisonService.compareExperiments({
      baselineManifest: baseM,
      candidateManifest: candM,
      baselineReport: rep1,
      candidateReport: noisyCand,
      repeatedBaselineReports: [rep1, rep2, rep3],
    });

    expect(comp.eligibility.status).toBe('COMPARABLE_WITH_DIFFERENCES');
    expect(comp.withinConfigVariability?.[0]?.stdDevAcrossRuns).toBeGreaterThan(0);
    expect(comp.conclusion).toBe('NO_SIGNIFICANT_CHANGE');
    expect(comp.latencyComparison.candidateMeanMs).toBeGreaterThan(
      comp.latencyComparison.baselineMeanMs!,
    );
  });

  it('preserves canonical AI-12 RAG dataset manifest hash untouched', () => {
    const manifestPath = path.resolve(
      __dirname,
      '../datasets/kynergy-eval-v1/dataset-manifest.json',
    );
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { bundleHash: string };
    expect(parsed.bundleHash).toBe(
      'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
    );
  });
});
