import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { CiEvaluationTier, runCiEvaluationTier } from '../ci/ci-evaluation-tier-runner';

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1] as string;
  }
  return fallback;
}

async function main(): Promise<void> {
  const tier = parseArg('--tier', 'TIER_1_DETERMINISTIC_PR') as CiEvaluationTier;
  const repetitions = Number.parseInt(parseArg('--repetitions', '1'), 10);
  const workspaceRoot = resolve(__dirname, '../../../../../..');
  const eventName = process.env['GITHUB_EVENT_NAME'] ?? 'local';

  const result = await runCiEvaluationTier({
    tier,
    workspaceRoot,
    baselineManifestPath:
      'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json',
    artifactOutputDir: 'artifacts/ai-eval',
    repetitions: Number.isNaN(repetitions) ? 1 : repetitions,
    environment: {
      eventName,
      hasLangSmithSecret: Boolean(process.env['AI_LANGSMITH_API_KEY']),
      langSmithSyncRequested: process.env['AI_LANGSMITH_DATASET_SYNC_ENABLED'] === 'true',
      databaseReachable: Boolean(process.env['DATABASE_URL']),
      ollamaReachable: Boolean(process.env['AI_OLLAMA_BASE_URL']),
      requiredModelAvailable: process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true',
    },
    executeWorkload: async ({ tier: activeTier }) => {
      const nxBin = resolve(workspaceRoot, 'node_modules/nx/bin/nx.js');
      if (activeTier === 'TIER_1_DETERMINISTIC_PR') {
        const testPattern =
          'ai-regression-baseline.manifest.spec.ts|scheduling-calibration-regression|scheduling-authorization-safety';
        const proc = spawnSync(
          process.execPath,
          [nxBin, 'test', 'api', `--testPathPattern=${testPattern}`],
          { cwd: workspaceRoot, stdio: 'inherit', shell: false },
        );
        return {
          completed: proc.status === 0,
          passedCount: proc.status === 0 ? 1 : 0,
          failedCount: proc.status === 0 ? 0 : 1,
          regressionDetected: proc.status !== 0,
        };
      }

      const integrationPattern = 'r3-2-real-infra-baseline.integration.spec.ts';
      const proc = spawnSync(
        process.execPath,
        [nxBin, 'test', 'api', `--testPathPattern=${integrationPattern}`, '--skip-nx-cache'],
        { cwd: workspaceRoot, stdio: 'inherit', shell: false },
      );
      return {
        completed: proc.status === 0,
        passedCount: proc.status === 0 ? 1 : 0,
        failedCount: proc.status === 0 ? 0 : 1,
        regressionDetected: proc.status !== 0,
      };
    },
  });

  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'PASSED') {
    process.exitCode = 1;
  }
}

void main();
