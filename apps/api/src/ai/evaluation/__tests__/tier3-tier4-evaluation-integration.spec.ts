import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCiEvaluationTier } from '../ci/ci-evaluation-tier-runner';

const WORKSPACE_ROOT = resolve(__dirname, '../../../../../..');
const BASELINE_REL_PATH =
  'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json';

describe('AI-15.16.4 — Tier 3/4 Live Evaluation Runner & Workflow Integration', () => {
  let tempArtifactDir: string;

  beforeEach(() => {
    tempArtifactDir = mkdtempSync(join(tmpdir(), 'kinergy-tier34-eval-'));
  });

  afterEach(() => {
    rmSync(tempArtifactDir, { recursive: true, force: true });
  });

  it('persists extended RAG, Scheduling, Provenance, Summary, and per-repetition artifacts for Tier 4', async () => {
    const result = await runCiEvaluationTier({
      tier: 'TIER_4_SCHEDULED_REPEATED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      repetitions: 3,
      provenance: {
        applicationCommit: 'abc123',
        modelName: 'qwen3:4b',
        embeddingModel: 'bge-m3:latest',
      },
      environment: {
        eventName: 'workflow_dispatch',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
        runnerMemoryAvailableMb: 8192,
      },
      executeWorkload: async ({ repetition }) => ({
        completed: true,
        passedCount: 125 + repetition,
        failedCount: 0,
        ragReport: { runId: `rag-rep-${repetition}`, summary: { totalCases: 100 } },
        schedulingReport: { runId: `sched-rep-${repetition}`, summary: { totalCases: 29 } },
        timingBreakdownMs: { seedingMs: 10, ragMs: 100, schedulingMs: 50, repetitionTotalMs: 160 },
        provenance: {
          repetitionIndex: repetition,
          modelName: 'qwen3:4b',
          embeddingModel: 'bge-m3:latest',
        },
      }),
    });

    expect(result.status).toBe('PASSED');
    expect(result.repetitionsRequested).toBe(3);
    expect(result.repetitionsCompleted).toBe(3);

    const outDir = resolve(tempArtifactDir, 'TIER_4_SCHEDULED_REPEATED');
    expect(existsSync(resolve(outDir, 'rag-evaluation-report.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'scheduling-evaluation-report.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'evaluation-provenance.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'evaluation-summary.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'repetitions/rep-1.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'repetitions/rep-2.json'))).toBe(true);
    expect(existsSync(resolve(outDir, 'repetitions/rep-3.json'))).toBe(true);

    const summary = JSON.parse(
      readFileSync(resolve(outDir, 'evaluation-summary.json'), 'utf8'),
    ) as {
      variability: {
        sampleSize: number;
        meanPassedCount: number;
        minPassedCount: number;
        maxPassedCount: number;
      };
    };
    expect(summary.variability.sampleSize).toBe(3);
    expect(summary.variability.minPassedCount).toBe(126);
    expect(summary.variability.maxPassedCount).toBe(128);
    expect(summary.variability.meanPassedCount).toBe(127);
  });

  it('never classifies partial or evaluator-error Tier 3 runs as PASSED', async () => {
    const failed = await runCiEvaluationTier({
      tier: 'TIER_3_MODEL_BACKED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: {
        eventName: 'workflow_dispatch',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
      },
      executeWorkload: async () => ({
        completed: false,
        passedCount: 0,
        failedCount: 1,
        evaluatorError: 'MODEL_UNAVAILABLE: qwen3:4b missing',
      }),
    });

    expect(failed.status).toBe('FAILED');
    expect(failed.failureCategory).toBe('EVALUATOR_ERROR');
  });

  it('verifies ai-ollama-infra.yml provisions qwen3:4b + bge-m3:latest and keeps LangSmith disabled', () => {
    const yml = readFileSync(
      resolve(WORKSPACE_ROOT, '.github/workflows/ai-ollama-infra.yml'),
      'utf8',
    );
    expect(yml).toContain('AI_CHAT_MODEL: qwen3:4b');
    expect(yml).toContain('AI_EMBEDDING_MODEL: bge-m3:latest');
    expect(yml).toContain('/api/version');
    expect(yml).toContain('/api/tags');
    expect(yml).toContain("AI_LANGSMITH_ENABLED: 'false'");
    expect(yml).toContain('if: always()');
  });
});
