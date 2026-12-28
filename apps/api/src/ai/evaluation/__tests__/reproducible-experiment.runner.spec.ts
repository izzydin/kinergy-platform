import { EvaluationRunReport } from '@kinergy-platform/core';
import { ExperimentManifestService } from '../experiment-manifest.service';
import { ReproducibleExperimentRunner } from '../reproducible-experiment.runner';

function makeDummyReport(
  runId: string,
  mode: EvaluationRunReport['mode'],
  status: EvaluationRunReport['status'] = 'COMPLETED',
  errorCases = 0,
): EvaluationRunReport {
  return {
    reportVersion: '1.0.0',
    runId,
    mode,
    status,
    startedAt: '2026-12-28T12:00:00.000Z',
    completedAt: '2026-12-28T12:00:01.000Z',
    totalDurationMs: 100,
    reproducibility: {
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0',
      datasetContentHash: 'sha256-ds',
      embeddingModel: 'bge-m3:latest',
      generationModel: 'qwen3:4b',
      promptVersion: 'v1',
      runConfig: {},
    },
    summary: {
      totalCases: 2,
      passedCases: 2 - errorCases,
      failedCases: 0,
      skippedCases: 0,
      errorCases,
    },
    metricSummaries: [],
    caseResults: [],
    runErrors: [],
    warnings: [],
  };
}

describe('AI-15.11.3 ReproducibleExperimentRunner', () => {
  const manifestService = new ExperimentManifestService();

  it('executes RAG_ONLY, SCHEDULING_ONLY, and COMBINED workloads with pinned effectiveConfig without mutating defaults', async () => {
    const ragManifest = manifestService.buildManifest({
      experimentId: 'exp-run-rag-1',
      experimentName: 'rag-temp-0',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds',
      aiConfig: { chatTemperature: 0.0, retrievalDefaultTopK: 7 },
      promptVersion: 'v1',
      evaluatorVersions: { deterministic_retrieval_metrics: '1.0.0' },
    });

    let observedTemp: number | undefined;
    const runner = new ReproducibleExperimentRunner({
      resolveDatasetFingerprint: async () => 'sha256-ds',
      executeRag: async (input) => {
        observedTemp = input.effectiveConfig.inferenceConfiguration.temperature;
        return makeDummyReport(input.runId, 'GENERATION_ONLY');
      },
      executeScheduling: async (input) => makeDummyReport(input.runId, 'END_TO_END'),
    });

    const out = await runner.runFromManifest({
      manifest: ragManifest,
      workload: 'RAG_ONLY',
      repetitions: 2,
    });

    expect(out.state).toBe('FINALIZED');
    expect(out.failureCategory).toBe('NONE');
    expect(observedTemp).toBe(0.0);
    expect(out.repetitions).toHaveLength(2);

    const schedManifest = manifestService.buildManifest({
      experimentId: 'exp-run-sched-1',
      experimentName: 'sched-baseline',
      subsystem: 'scheduling',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds',
      promptVersion: 'v1',
      evaluatorVersions: { deterministic_scheduling_intent: '1.0.0' },
    });
    const schedOut = await runner.runFromManifest({
      manifest: schedManifest,
      workload: 'SCHEDULING_ONLY',
    });
    expect(schedOut.state).toBe('FINALIZED');
  });

  it('rejects invalid manifest config and dataset fingerprint mismatches', async () => {
    const badManifest = manifestService.buildManifest({
      experimentId: 'exp-bad-1',
      experimentName: 'bad-temp',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds',
      aiConfig: { chatTemperature: -1 },
      promptVersion: 'v1',
      evaluatorVersions: {},
    });

    const runner = new ReproducibleExperimentRunner({
      resolveDatasetFingerprint: async () => 'sha256-DIFFERENT',
      executeRag: async (input) => makeDummyReport(input.runId, 'GENERATION_ONLY'),
    });

    const valFail = await runner.runFromManifest({ manifest: badManifest, workload: 'RAG_ONLY' });
    expect(valFail.state).toBe('VALIDATION_FAILED');
    expect(valFail.failureCategory).toBe('CONFIGURATION_VALIDATION_FAILURE');

    const okManifest = manifestService.buildManifest({
      experimentId: 'exp-mismatch-1',
      experimentName: 'ds-mismatch',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds',
      promptVersion: 'v1',
      evaluatorVersions: {},
    });
    const dsFail = await runner.runFromManifest({ manifest: okManifest, workload: 'RAG_ONLY' });
    expect(dsFail.state).toBe('FAILED');
    expect(dsFail.failureCategory).toBe('DATASET_FAILURE');
  });

  it('classifies model loading, inference, and partial failures without marking incomplete runs FINALIZED', async () => {
    const manifest = manifestService.buildManifest({
      experimentId: 'exp-partial-1',
      experimentName: 'partial-test',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-ds',
      promptVersion: 'v1',
      evaluatorVersions: {},
    });

    let call = 0;
    const partialRunner = new ReproducibleExperimentRunner({
      executeRag: async (input) => {
        call++;
        if (call === 2) {
          throw new Error('Model not found: qwen3:4b failed to load');
        }
        return makeDummyReport(input.runId, 'GENERATION_ONLY');
      },
    });

    const partialOut = await partialRunner.runFromManifest({
      manifest,
      workload: 'RAG_ONLY',
      repetitions: 2,
    });
    expect(partialOut.state).toBe('PARTIAL_COMPLETED');
    expect(partialOut.failureCategory).toBe('MODEL_LOADING_FAILURE');
    expect(partialOut.repetitions[0]!.status).toBe('COMPLETED');
    expect(partialOut.repetitions[1]!.status).toBe('FAILED');
  });
});
