import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCiEvaluationTier } from '../ci/ci-evaluation-tier-runner';

const WORKSPACE_ROOT = resolve(__dirname, '../../../../../..');
const BASELINE_REL_PATH =
  'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json';

describe('CI/CD Automated AI Evaluation Execution (AI-15.12.3)', () => {
  let tempArtifactDir: string;

  beforeEach(() => {
    tempArtifactDir = mkdtempSync(join(tmpdir(), 'kinergy-ci-eval-'));
  });

  afterEach(() => {
    rmSync(tempArtifactDir, { recursive: true, force: true });
  });

  it('validates GitHub Actions workflows, Nx targets, and package.json scripts without exposing PR secrets', () => {
    const ciYml = readFileSync(resolve(WORKSPACE_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const ollamaYml = readFileSync(
      resolve(WORKSPACE_ROOT, '.github/workflows/ai-ollama-infra.yml'),
      'utf8',
    );
    const pkg = JSON.parse(readFileSync(resolve(WORKSPACE_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const apiProject = JSON.parse(
      readFileSync(resolve(WORKSPACE_ROOT, 'apps/api/project.json'), 'utf8'),
    ) as { targets: Record<string, unknown> };

    // Workflow syntax & security checks
    expect(ciYml).toContain('Run AI Tier 1 Deterministic Evaluation (Secret-Free)');
    expect(ciYml).toContain("AI_LANGSMITH_ENABLED: 'false'");
    expect(ciYml).toContain("AI_LANGSMITH_DATASET_SYNC_ENABLED: 'false'");
    expect(ciYml).toContain('actions/upload-artifact@v4');
    expect(ciYml).toContain('retention-days: 14');
    expect(ciYml).not.toContain('AI_LANGSMITH_API_KEY');

    expect(ollamaYml).not.toContain('pull_request');
    expect(ollamaYml).toContain('TIER_3_MODEL_BACKED');
    expect(ollamaYml).toContain('TIER_4_SCHEDULED_REPEATED');
    expect(ollamaYml).toContain('TIER_5_RELEASE_CANDIDATE');
    expect(ollamaYml).toContain('continue-on-error: true');
    expect(ollamaYml).toContain('retention-days: 30');

    // Nx targets & scripts
    expect(pkg.scripts['ai:eval:tier1']).toContain('nx test core');
    expect(pkg.scripts['ai:eval:tier1']).toContain('nx test api');
    expect(pkg.scripts['ai:eval:ci-tier']).toContain('run-ci-evaluation-tier.ts');
    expect(apiProject.targets['test']).toBeDefined();
  });

  it('executes Tier 1 deterministically, generates all 6 sanitized artifacts, and keeps unapproved gate inactive', async () => {
    const result = await runCiEvaluationTier({
      tier: 'TIER_1_DETERMINISTIC_PR',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: {
        eventName: 'pull_request',
        isForkPullRequest: true,
        hasLangSmithSecret: true,
        langSmithSyncRequested: true,
      },
      executeWorkload: async () => ({
        completed: true,
        passedCount: 10,
        failedCount: 0,
        summaryNote: 'Clean run; key lsv2_secret_token_should_not_leak redacted',
      }),
    });

    expect(result.status).toBe('PASSED');
    expect(result.failureCategory).toBe('NONE');
    expect(result.releaseGateDecision).toBe('ADVISORY_PASS');
    expect(result.secretIsolationEnforced).toBe(true);
    expect(result.langSmithSyncAllowed).toBe(false);
    expect(result.artifactFiles).toHaveLength(6);
    for (const file of result.artifactFiles) {
      expect(existsSync(file)).toBe(true);
    }
    const resultsContent = readFileSync(
      result.artifactFiles.find((f) => f.endsWith('evaluation-results.json'))!,
      'utf8',
    );
    expect(resultsContent).not.toContain('lsv2_secret_token_should_not_leak');
    expect(resultsContent).toContain('[REDACTED_LANGSMITH_KEY]');
  });

  it('classifies missing baseline manifest as MISSING_BASELINE', async () => {
    const result = await runCiEvaluationTier({
      tier: 'TIER_1_DETERMINISTIC_PR',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: 'apps/api/src/ai/evaluation/baselines/does-not-exist.json',
      artifactOutputDir: tempArtifactDir,
      environment: { eventName: 'pull_request' },
      executeWorkload: async () => ({ completed: true, passedCount: 1, failedCount: 0 }),
    });

    expect(result.status).toBe('FAILED');
    expect(result.failureCategory).toBe('MISSING_BASELINE');
  });

  it('classifies unavailable model or database as INFRASTRUCTURE_FAILURE', async () => {
    const noDb = await runCiEvaluationTier({
      tier: 'TIER_2_INTEGRATION',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: { eventName: 'workflow_dispatch', databaseReachable: false },
      executeWorkload: async () => ({ completed: true, passedCount: 1, failedCount: 0 }),
    });
    expect(noDb.status).toBe('FAILED');
    expect(noDb.failureCategory).toBe('INFRASTRUCTURE_FAILURE');

    const noModel = await runCiEvaluationTier({
      tier: 'TIER_3_MODEL_BACKED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: {
        eventName: 'workflow_dispatch',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: false,
      },
      executeWorkload: async () => ({ completed: true, passedCount: 1, failedCount: 0 }),
    });
    expect(noModel.status).toBe('FAILED');
    expect(noModel.failureCategory).toBe('INFRASTRUCTURE_FAILURE');
  });

  it('classifies timeouts, resource exhaustion, evaluator errors, regressions, and partial execution', async () => {
    const timedOut = await runCiEvaluationTier({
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
        timedOut: true,
        passedCount: 0,
        failedCount: 0,
      }),
    });
    expect(timedOut.failureCategory).toBe('TIMEOUT');

    const lowMem = await runCiEvaluationTier({
      tier: 'TIER_3_MODEL_BACKED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: {
        eventName: 'workflow_dispatch',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
        runnerMemoryAvailableMb: 2048,
      },
      executeWorkload: async () => ({ completed: true, passedCount: 1, failedCount: 0 }),
    });
    expect(lowMem.failureCategory).toBe('RESOURCE_EXHAUSTION');

    const partial = await runCiEvaluationTier({
      tier: 'TIER_4_SCHEDULED_REPEATED',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      repetitions: 3,
      environment: {
        eventName: 'schedule',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
      },
      executeWorkload: async ({ repetition }) => ({
        completed: repetition < 2,
        passedCount: 1,
        failedCount: 0,
      }),
    });
    expect(partial.status).toBe('FAILED');
    expect(partial.failureCategory).toBe('INCOMPLETE_EXECUTION');
    expect(partial.repetitionsRequested).toBe(3);
    expect(partial.repetitionsCompleted).toBe(1);

    const evalErr = await runCiEvaluationTier({
      tier: 'TIER_1_DETERMINISTIC_PR',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: { eventName: 'push' },
      executeWorkload: async () => ({
        completed: false,
        evaluatorError: 'Judge JSON parse error',
        passedCount: 0,
        failedCount: 0,
      }),
    });
    expect(evalErr.failureCategory).toBe('EVALUATOR_ERROR');

    const regressed = await runCiEvaluationTier({
      tier: 'TIER_5_RELEASE_CANDIDATE',
      workspaceRoot: WORKSPACE_ROOT,
      baselineManifestPath: BASELINE_REL_PATH,
      artifactOutputDir: tempArtifactDir,
      environment: {
        eventName: 'workflow_dispatch',
        databaseReachable: true,
        ollamaReachable: true,
        requiredModelAvailable: true,
        hasLangSmithSecret: true,
        langSmithSyncRequested: true,
      },
      executeWorkload: async () => ({
        completed: true,
        regressionDetected: true,
        passedCount: 28,
        failedCount: 1,
      }),
    });
    expect(regressed.status).toBe('FAILED');
    expect(regressed.failureCategory).toBe('EVALUATION_REGRESSION');
    expect(regressed.releaseGateDecision).toBe('ADVISORY_FAIL');
    expect(regressed.langSmithSyncAllowed).toBe(true);
  });
});
