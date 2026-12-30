import { execSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ISemanticSearchUseCase, SEMANTIC_SEARCH_USE_CASE_PORT } from '@kinergy-platform/core';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { AiModule } from '../../ai.module';
import { SchedulingWorkflowEvaluationOrchestrator } from '../../agent/evaluation/scheduling-ai12-evaluation.orchestrator';
import type { SchedulingWorkflowEvalDataset } from '../../agent/evaluation/scheduling-workflow-eval.schema';
import {
  CiEvaluationTier,
  CiWorkloadOutcome,
  runCiEvaluationTier,
} from '../ci/ci-evaluation-tier-runner';
import { evaluateTier1FromJestResults } from '../ci/tier1-jest-results.parser';
import { FilesystemEvaluationResultsRepository } from '../filesystem-evaluation-store';
import {
  createLiveRagEvaluationAdapterFromInfra,
  LIVE_RAG_EVAL_EVALUATOR_VERSIONS,
  queryOllamaRuntimeMetadata,
} from '../live-rag-evaluation.adapter';
import { createLiveSchedulingScenarioExecutorFromInfra } from '../live-scheduling-scenario.executor';
import { seedTier2CorpusIdempotently } from '../tier2-corpus-seeder.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    AiModule.forRoot(),
  ],
})
export class AiEvaluationBootstrapModule {}

function parseArg(flag: string, fallback: string, argv: readonly string[] = process.argv): string {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1] as string;
  }
  return fallback;
}

function resolveGitCommit(workspaceRoot: string): string {
  if (process.env['GITHUB_SHA']) {
    return process.env['GITHUB_SHA'];
  }
  try {
    return execSync('git rev-parse HEAD', { cwd: workspaceRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'UNAVAILABLE';
  }
}

async function executeModelBackedRepetition(params: {
  readonly workspaceRoot: string;
  readonly tier: CiEvaluationTier;
  readonly repetition: number;
  readonly ollamaBaseUrl: string;
  readonly chatModel: string;
  readonly embeddingModel: string;
  readonly applicationCommit: string;
}): Promise<CiWorkloadOutcome> {
  const repStart = Date.now();
  const runtimeMetadata = await queryOllamaRuntimeMetadata({
    ollamaBaseUrl: params.ollamaBaseUrl,
    chatModel: params.chatModel,
    embeddingModel: params.embeddingModel,
  });

  if (
    !runtimeMetadata.reachable ||
    !runtimeMetadata.installedModels.some((m) => m.startsWith(params.chatModel)) ||
    !runtimeMetadata.installedModels.some((m) => m.startsWith(params.embeddingModel))
  ) {
    return {
      completed: false,
      passedCount: 0,
      failedCount: 1,
      evaluatorError: `MODEL_UNAVAILABLE: reachable=${runtimeMetadata.reachable}, installed=[${runtimeMetadata.installedModels.join(',')}]`,
      provenance: {
        applicationCommit: params.applicationCommit,
        executionTimestamp: new Date().toISOString(),
        modelName: params.chatModel,
        modelDigest: runtimeMetadata.chatModelDigest ?? 'UNAVAILABLE',
        embeddingModel: params.embeddingModel,
        embeddingModelDigest: runtimeMetadata.embeddingModelDigest ?? 'UNAVAILABLE',
        ollamaVersion: runtimeMetadata.ollamaVersion ?? 'UNAVAILABLE',
        repetitionIndex: params.repetition,
        executionEnvironment: process.env['GITHUB_ACTIONS'] ? 'ci' : 'local',
      },
    };
  }

  const app = await NestFactory.createApplicationContext(AiEvaluationBootstrapModule, {
    logger: ['error', 'warn'],
  });

  try {
    const prisma = app.get(PrismaService);
    const semanticSearch = app.get<ISemanticSearchUseCase>(SEMANTIC_SEARCH_USE_CASE_PORT);
    const tenantId = 'tenant-kinergy-main';

    const seedStart = Date.now();
    await seedTier2CorpusIdempotently(prisma, { tenantId });
    const seedingMs = Date.now() - seedStart;

    const resultsDir = resolve(params.workspaceRoot, 'artifacts/ai-eval', params.tier, 'runs');
    const datasetsRoot = resolve(params.workspaceRoot, 'apps/api/src/ai/evaluation/datasets');

    const { adapter: ragAdapter } = await createLiveRagEvaluationAdapterFromInfra({
      datasetsRoot,
      resultsDir,
      semanticSearchUseCase: semanticSearch,
      ollamaBaseUrl: params.ollamaBaseUrl,
      chatModel: params.chatModel,
      embeddingModel: params.embeddingModel,
    });

    const ragStart = Date.now();
    const ragRes = await ragAdapter.executeLiveRagEvaluation(
      `${params.tier}-rep-${params.repetition}-rag`,
      {
        partition: 'all',
        allowDraftCases: true,
        expectedTotalCases: 100,
        codeRevision: params.applicationCommit,
        generationModel: params.chatModel,
        generationModelDigest: runtimeMetadata.chatModelDigest,
        embeddingModel: params.embeddingModel,
        embeddingModelDigest: runtimeMetadata.embeddingModelDigest,
      },
    );
    const ragMs = Date.now() - ragStart;

    const schedDatasetPath = resolve(
      params.workspaceRoot,
      'apps/api/src/ai/agent/evaluation/scheduling-workflow-eval-v1.dataset.json',
    );
    const schedDataset = JSON.parse(
      readFileSync(schedDatasetPath, 'utf8'),
    ) as SchedulingWorkflowEvalDataset;

    const schedExecutor = createLiveSchedulingScenarioExecutorFromInfra({
      ollamaBaseUrl: params.ollamaBaseUrl,
      chatModel: params.chatModel,
      prisma,
      config: { evalScopeId: `${params.tier}-rep${params.repetition}` },
    });
    const schedOrchestrator = new SchedulingWorkflowEvaluationOrchestrator(
      schedExecutor,
      undefined,
      new FilesystemEvaluationResultsRepository(resultsDir),
    );

    const schedStart = Date.now();
    const schedRes = await schedOrchestrator.executeRun({
      runId: `${params.tier}-rep-${params.repetition}-sched`,
      dataset: schedDataset,
      codeRevision: params.applicationCommit,
      modelIdentifier: params.chatModel,
    });
    const schedulingMs = Date.now() - schedStart;

    const totalPassed =
      ragRes.combinedReport.summary.passedCases + schedRes.report.summary.passedCases;
    const totalFailed =
      ragRes.combinedReport.summary.failedCases +
      ragRes.combinedReport.summary.errorCases +
      schedRes.report.summary.failedCases +
      schedRes.report.summary.errorCases;

    const completed =
      ragRes.combinedReport.status !== 'FAILED' && schedRes.report.status !== 'FAILED';

    return {
      completed,
      passedCount: totalPassed,
      failedCount: totalFailed,
      regressionDetected:
        schedRes.schedulingSummary.criticalSafetyFailureCount > 0 || totalFailed > 0,
      ragReport: ragRes.combinedReport as unknown as Record<string, unknown>,
      schedulingReport: schedRes.report as unknown as Record<string, unknown>,
      timingBreakdownMs: {
        seedingMs,
        ragMs,
        schedulingMs,
        repetitionTotalMs: Date.now() - repStart,
      },
      provenance: {
        applicationCommit: params.applicationCommit,
        executionTimestamp: new Date().toISOString(),
        modelName: params.chatModel,
        modelDigest: runtimeMetadata.chatModelDigest ?? 'UNAVAILABLE',
        embeddingModel: params.embeddingModel,
        embeddingModelDigest: runtimeMetadata.embeddingModelDigest ?? 'UNAVAILABLE',
        ollamaVersion: runtimeMetadata.ollamaVersion ?? 'UNAVAILABLE',
        evaluatorVersions: LIVE_RAG_EVAL_EVALUATOR_VERSIONS,
        repetitionIndex: params.repetition,
        executionEnvironment: process.env['GITHUB_ACTIONS'] ? 'ci' : 'local',
      },
    };
  } finally {
    await app.close();
  }
}

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const tier = parseArg('--tier', 'TIER_1_DETERMINISTIC_PR', argv) as CiEvaluationTier;
  const repetitions = Number.parseInt(parseArg('--repetitions', '1', argv), 10);
  const jestResultsPath = parseArg('--jest-results', '', argv);
  const workspaceRoot = resolve(__dirname, '../../../../../..');
  const eventName = process.env['GITHUB_EVENT_NAME'] ?? 'local';
  const applicationCommit = resolveGitCommit(workspaceRoot);
  const ollamaBaseUrl = process.env['AI_OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434';
  const chatModel = process.env['AI_CHAT_MODEL'] ?? 'qwen3:4b';
  const embeddingModel = process.env['AI_EMBEDDING_MODEL'] ?? 'bge-m3:latest';

  const result = await runCiEvaluationTier({
    tier,
    workspaceRoot,
    baselineManifestPath:
      'apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json',
    artifactOutputDir: 'artifacts/ai-eval',
    repetitions: Number.isNaN(repetitions) ? 1 : repetitions,
    provenance: {
      applicationCommit,
      executionTimestamp: new Date().toISOString(),
      modelName: chatModel,
      embeddingModel,
      executionEnvironment: process.env['GITHUB_ACTIONS'] ? 'ci' : 'local',
    },
    environment: {
      eventName,
      hasLangSmithSecret: Boolean(process.env['AI_LANGSMITH_API_KEY']),
      langSmithSyncRequested: process.env['AI_LANGSMITH_DATASET_SYNC_ENABLED'] === 'true',
      databaseReachable: Boolean(process.env['DATABASE_URL']),
      ollamaReachable: Boolean(process.env['AI_OLLAMA_BASE_URL']),
      requiredModelAvailable: process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true',
    },
    executeWorkload: async ({ tier: activeTier, repetition }) => {
      const nxBin = resolve(workspaceRoot, 'node_modules/nx/bin/nx.js');
      if (activeTier === 'TIER_1_DETERMINISTIC_PR') {
        if (jestResultsPath) {
          return evaluateTier1FromJestResults(resolve(workspaceRoot, jestResultsPath));
        }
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

      if (activeTier === 'TIER_3_MODEL_BACKED' || activeTier === 'TIER_4_SCHEDULED_REPEATED') {
        return executeModelBackedRepetition({
          workspaceRoot,
          tier: activeTier,
          repetition,
          ollamaBaseUrl,
          chatModel,
          embeddingModel,
          applicationCommit,
        });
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
  const exitCode = result.status === 'PASSED' ? 0 : 1;
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
  return exitCode;
}

if (require.main === module) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
