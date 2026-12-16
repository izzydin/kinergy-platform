import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import {
  BenchmarkReproducibilityMetadata,
  IBenchmarkEnvironmentProvider,
  PerformanceBenchmarkDefinition,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { EmbeddingBenchmarkRunResult } from './embedding-benchmark';
import { RetrievalBenchmarkRunResult } from './retrieval-benchmark';
import {
  GroundedGenerationBenchmarkResult,
  StreamingTTFTBenchmarkResult,
} from './generation-benchmark';
import { ControlledLoadBenchmarkResult, E2ERagBenchmarkResult } from './e2e-and-load-benchmark';

const execFileAsync = promisify(execFile);

export type BenchmarkSuiteCategory =
  'EMBEDDING' | 'RETRIEVAL' | 'GENERATION' | 'END_TO_END' | 'LOAD';

export type BenchmarkCategoryStatus =
  'COMPLETED' | 'PARTIAL_COMPLETED' | 'BLOCKED' | 'FAILED' | 'SKIPPED';

export interface BenchmarkCategoryOutcome<T> {
  readonly category: BenchmarkSuiteCategory;
  readonly status: BenchmarkCategoryStatus;
  readonly startedAtIso?: string;
  readonly finishedAtIso?: string;
  readonly missingPrerequisites?: readonly string[];
  readonly errorMessage?: string;
  readonly results?: T;
}

export interface SuiteReproducibilityFingerprint {
  readonly suiteVersion: string;
  readonly gitCommitSha: string | null;
  readonly gitDirtyWorkingTree: boolean | null;
  readonly nodeVersion: string;
  readonly pnpmVersion: string | null;
  readonly osPlatform: string;
  readonly osRelease: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly totalSystemMemoryBytes: number;
  readonly gpuModel: string | null;
  readonly gpuTotalMemoryBytes: number | null;
  readonly gpuDriverVersion: string | null;
  readonly ollamaVersion: string | null;
  readonly postgresVersion: string | null;
  readonly embeddingModel: string;
  readonly generationModel: string;
  readonly rerankerModel: string;
  readonly rerankerEnabled: boolean;
  readonly datasetVersion: string;
  readonly datasetPartition: string;
  readonly cacheStateNote: string;
  readonly fingerprintHash: string;
}

export interface BenchmarkSuiteReport {
  readonly schemaVersion: '1.0.0';
  readonly suiteRunId: string;
  readonly createdAtIso: string;
  readonly overallStatus: 'COMPLETED' | 'PARTIAL_COMPLETED' | 'BLOCKED' | 'FAILED';
  readonly selectedCategories: readonly BenchmarkSuiteCategory[];
  readonly reproducibility: SuiteReproducibilityFingerprint;
  readonly embedding?: BenchmarkCategoryOutcome<{
    readonly singleQuery?: EmbeddingBenchmarkRunResult;
    readonly batch?: EmbeddingBenchmarkRunResult;
  }>;
  readonly retrieval?: BenchmarkCategoryOutcome<{
    readonly rrfFusion?: RetrievalBenchmarkRunResult;
    readonly keyword?: RetrievalBenchmarkRunResult;
    readonly semantic?: RetrievalBenchmarkRunResult;
    readonly hybrid?: RetrievalBenchmarkRunResult;
    readonly hybridReranked?: RetrievalBenchmarkRunResult;
  }>;
  readonly generation?: BenchmarkCategoryOutcome<{
    readonly grounded?: GroundedGenerationBenchmarkResult;
    readonly streamingTtft?: StreamingTTFTBenchmarkResult;
  }>;
  readonly endToEnd?: BenchmarkCategoryOutcome<E2ERagBenchmarkResult>;
  readonly load?: BenchmarkCategoryOutcome<{
    readonly sequential?: ControlledLoadBenchmarkResult;
    readonly lowConcurrency?: ControlledLoadBenchmarkResult;
  }>;
}

export interface BenchmarkSuiteRunners {
  readonly runEmbedding?: () => Promise<{
    readonly singleQuery?: EmbeddingBenchmarkRunResult;
    readonly batch?: EmbeddingBenchmarkRunResult;
  }>;
  readonly runRetrieval?: () => Promise<{
    readonly rrfFusion?: RetrievalBenchmarkRunResult;
    readonly keyword?: RetrievalBenchmarkRunResult;
    readonly semantic?: RetrievalBenchmarkRunResult;
    readonly hybrid?: RetrievalBenchmarkRunResult;
    readonly hybridReranked?: RetrievalBenchmarkRunResult;
  }>;
  readonly runGeneration?: () => Promise<{
    readonly grounded?: GroundedGenerationBenchmarkResult;
    readonly streamingTtft?: StreamingTTFTBenchmarkResult;
  }>;
  readonly runEndToEnd?: () => Promise<E2ERagBenchmarkResult>;
  readonly runLoad?: () => Promise<{
    readonly sequential?: ControlledLoadBenchmarkResult;
    readonly lowConcurrency?: ControlledLoadBenchmarkResult;
  }>;
}

export class PrerequisiteBlockedError extends Error {
  constructor(
    public readonly missingPrerequisites: readonly string[],
    message: string,
  ) {
    super(message);
    this.name = 'PrerequisiteBlockedError';
  }
}

async function detectGitDirty(): Promise<boolean | null> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      timeout: 2000,
      windowsHide: true,
    });
    return stdout.trim().length > 0;
  } catch {
    return null;
  }
}

async function detectPnpmVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('pnpm', ['--version'], {
      timeout: 2000,
      windowsHide: true,
      shell: true,
    });
    const v = stdout.trim();
    return v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

/**
 * Captures the full AI-12.5.8 reproducibility fingerprint without secrets or PII.
 */
export async function captureSuiteReproducibilityFingerprint(params: {
  readonly environmentProvider: IBenchmarkEnvironmentProvider;
  readonly suiteVersion?: string;
  readonly datasetVersion?: string;
  readonly datasetPartition?: string;
  readonly cacheStateNote?: string;
  readonly gitDirtyOverride?: boolean | null;
  readonly pnpmVersionOverride?: string | null;
}): Promise<SuiteReproducibilityFingerprint> {
  const probeDef: PerformanceBenchmarkDefinition = {
    benchmarkId: 'suite-fingerprint-probe',
    category: 'RESOURCE',
    version: params.suiteVersion ?? '1.0.0',
    description: 'Suite reproducibility fingerprint capture',
    executionMode: 'COMPONENT_ONLY',
    warmUpPolicy: { warmUpIterations: 0, excludeFromAggregation: true },
    measuredIterations: 1,
    concurrency: 1,
    maxConcurrencyCeiling: 1,
    requestPattern: 'SEQUENTIAL',
    timeoutPolicy: { iterationTimeoutMs: 5000, runTimeoutMs: 5000 },
    samplingConfig: { resourceSamplingEnabled: false, resourceSampleIntervalMs: 250 },
    embeddingConfig: {
      provider: 'ollama',
      model: DEFAULT_AI_CONFIG.embeddingModel,
      dimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
      batchSize: DEFAULT_AI_CONFIG.embeddingBatchSize,
    },
    generationConfig: {
      provider: 'ollama',
      model: DEFAULT_AI_CONFIG.chatModel,
      temperature: DEFAULT_AI_CONFIG.chatTemperature,
      maxTokens: DEFAULT_AI_CONFIG.chatMaxTokens,
      contextWindow: DEFAULT_AI_CONFIG.chatContextWindow,
      streaming: false,
    },
    datasetVersion: params.datasetVersion ?? '1.0.0',
  };

  const [envMeta, gitDirty, pnpmVersion]: [
    BenchmarkReproducibilityMetadata,
    boolean | null,
    string | null,
  ] = await Promise.all([
    params.environmentProvider.captureReproducibilityMetadata(probeDef),
    params.gitDirtyOverride !== undefined
      ? Promise.resolve(params.gitDirtyOverride)
      : detectGitDirty(),
    params.pnpmVersionOverride !== undefined
      ? Promise.resolve(params.pnpmVersionOverride)
      : detectPnpmVersion(),
  ]);

  const baseFields = {
    suiteVersion: params.suiteVersion ?? '1.0.0',
    gitCommitSha: envMeta.gitCommitSha,
    gitDirtyWorkingTree: gitDirty,
    nodeVersion: envMeta.nodeVersion,
    pnpmVersion,
    osPlatform: envMeta.osPlatform,
    osRelease: envMeta.osRelease,
    cpuModel: envMeta.cpuModel,
    cpuCores: envMeta.cpuCores,
    totalSystemMemoryBytes: envMeta.totalSystemMemoryBytes,
    gpuModel: envMeta.gpuModel,
    gpuTotalMemoryBytes: envMeta.gpuTotalMemoryBytes,
    gpuDriverVersion: envMeta.gpuDriverVersion,
    ollamaVersion: envMeta.ollamaVersion,
    postgresVersion: envMeta.postgresVersion,
    embeddingModel: DEFAULT_AI_CONFIG.embeddingModel,
    generationModel: DEFAULT_AI_CONFIG.chatModel,
    rerankerModel: DEFAULT_AI_CONFIG.retrievalRerankerModel,
    rerankerEnabled: DEFAULT_AI_CONFIG.retrievalRerankerEnabled,
    datasetVersion: params.datasetVersion ?? '1.0.0',
    datasetPartition: params.datasetPartition ?? 'synthetic-v1',
    cacheStateNote:
      params.cacheStateNote ?? 'Warm-up iterations excluded from steady-state percentiles.',
  };

  const fingerprintHash = createHash('sha256')
    .update(JSON.stringify(baseFields))
    .digest('hex')
    .slice(0, 16);

  return {
    ...baseFields,
    fingerprintHash,
  };
}

/**
 * Orchestrates independently selectable benchmark categories while preserving
 * partial results when any category is blocked or fails.
 */
export class BenchmarkSuiteOrchestrator {
  constructor(
    private readonly environmentProvider: IBenchmarkEnvironmentProvider,
    private readonly resultsStore?: FilesystemBenchmarkSuiteStore,
  ) {}

  public async executeSuite(params: {
    readonly suiteRunId: string;
    readonly categories: readonly BenchmarkSuiteCategory[];
    readonly runners: BenchmarkSuiteRunners;
    readonly datasetVersion?: string;
    readonly datasetPartition?: string;
    readonly cacheStateNote?: string;
    readonly gitDirtyOverride?: boolean | null;
    readonly pnpmVersionOverride?: string | null;
  }): Promise<BenchmarkSuiteReport> {
    if (params.categories.length === 0) {
      throw new Error('At least one benchmark category must be selected.');
    }

    const reproducibility = await captureSuiteReproducibilityFingerprint({
      environmentProvider: this.environmentProvider,
      datasetVersion: params.datasetVersion,
      datasetPartition: params.datasetPartition,
      cacheStateNote: params.cacheStateNote,
      gitDirtyOverride: params.gitDirtyOverride,
      pnpmVersionOverride: params.pnpmVersionOverride,
    });

    const selectedSet = new Set(params.categories);
    const outcomes: BenchmarkCategoryStatus[] = [];

    const runCategory = async <T>(
      category: BenchmarkSuiteCategory,
      fn: (() => Promise<T>) | undefined,
    ): Promise<BenchmarkCategoryOutcome<T> | undefined> => {
      if (!selectedSet.has(category)) {
        return undefined;
      }
      if (!fn) {
        const outcome: BenchmarkCategoryOutcome<T> = {
          category,
          status: 'BLOCKED',
          missingPrerequisites: [`No runner configured for category '${category}'.`],
        };
        outcomes.push(outcome.status);
        return outcome;
      }

      const startedAtIso = new Date().toISOString();
      try {
        const results = await fn();
        const outcome: BenchmarkCategoryOutcome<T> = {
          category,
          status: 'COMPLETED',
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          results,
        };
        outcomes.push(outcome.status);
        return outcome;
      } catch (err: unknown) {
        const finishedAtIso = new Date().toISOString();
        if (err instanceof PrerequisiteBlockedError) {
          const outcome: BenchmarkCategoryOutcome<T> = {
            category,
            status: 'BLOCKED',
            startedAtIso,
            finishedAtIso,
            missingPrerequisites: err.missingPrerequisites,
            errorMessage: err.message,
          };
          outcomes.push(outcome.status);
          return outcome;
        }
        const outcome: BenchmarkCategoryOutcome<T> = {
          category,
          status: 'FAILED',
          startedAtIso,
          finishedAtIso,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
        outcomes.push(outcome.status);
        return outcome;
      }
    };

    const embedding = await runCategory('EMBEDDING', params.runners.runEmbedding);
    const retrieval = await runCategory('RETRIEVAL', params.runners.runRetrieval);
    const generation = await runCategory('GENERATION', params.runners.runGeneration);
    const endToEnd = await runCategory('END_TO_END', params.runners.runEndToEnd);
    const load = await runCategory('LOAD', params.runners.runLoad);

    const allCompleted = outcomes.every((s) => s === 'COMPLETED');
    const allBlocked = outcomes.every((s) => s === 'BLOCKED');
    const allFailed = outcomes.every((s) => s === 'FAILED');

    const overallStatus: BenchmarkSuiteReport['overallStatus'] = allCompleted
      ? 'COMPLETED'
      : allBlocked
        ? 'BLOCKED'
        : allFailed
          ? 'FAILED'
          : 'PARTIAL_COMPLETED';

    const report: BenchmarkSuiteReport = {
      schemaVersion: '1.0.0',
      suiteRunId: params.suiteRunId,
      createdAtIso: new Date().toISOString(),
      overallStatus,
      selectedCategories: [...params.categories],
      reproducibility,
      ...(embedding ? { embedding } : {}),
      ...(retrieval ? { retrieval } : {}),
      ...(generation ? { generation } : {}),
      ...(endToEnd ? { endToEnd } : {}),
      ...(load ? { load } : {}),
    };

    if (this.resultsStore) {
      this.resultsStore.saveSuiteReport(report);
    }

    return report;
  }
}

/**
 * Immutable filesystem store for AI-12.5.8 suite baseline reports.
 * Refuses to overwrite existing suiteRunId artifacts.
 */
export class FilesystemBenchmarkSuiteStore {
  constructor(private readonly resultsDir: string) {}

  public saveSuiteReport(report: BenchmarkSuiteReport): string {
    fs.mkdirSync(this.resultsDir, { recursive: true });
    const safeId = report.suiteRunId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(this.resultsDir, `${safeId}.json`);
    if (fs.existsSync(filePath)) {
      throw new Error(
        `Immutable benchmark suite run '${report.suiteRunId}' already exists at ${filePath}.`,
      );
    }
    fs.writeFileSync(filePath, JSON.stringify(report, null, 2), 'utf8');
    return filePath;
  }

  public loadSuiteReport(suiteRunId: string): BenchmarkSuiteReport | null {
    const safeId = suiteRunId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(this.resultsDir, `${safeId}.json`);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as BenchmarkSuiteReport;
  }
}

export interface SuiteComparisonResult {
  readonly comparable: boolean;
  readonly baselineRunId: string;
  readonly candidateRunId: string;
  readonly mismatches: readonly {
    readonly dimension: string;
    readonly baselineValue: string;
    readonly candidateValue: string;
  }[];
  readonly notes: readonly string[];
}

/**
 * Compares two BenchmarkSuiteReport baselines only when their environment,
 * model, and dataset fingerprints are compatible.
 */
export function comparePerformanceSuiteBaselines(
  baseline: BenchmarkSuiteReport,
  candidate: BenchmarkSuiteReport,
): SuiteComparisonResult {
  const mismatches: Array<{
    readonly dimension: string;
    readonly baselineValue: string;
    readonly candidateValue: string;
  }> = [];

  const b = baseline.reproducibility;
  const c = candidate.reproducibility;

  const check = (dimension: string, bv: unknown, cv: unknown): void => {
    const bs = String(bv ?? 'null');
    const cs = String(cv ?? 'null');
    if (bs !== cs) {
      mismatches.push({ dimension, baselineValue: bs, candidateValue: cs });
    }
  };

  check(
    'HARDWARE',
    `${b.cpuModel}|${b.gpuModel}|${b.totalSystemMemoryBytes}`,
    `${c.cpuModel}|${c.gpuModel}|${c.totalSystemMemoryBytes}`,
  );
  check('EMBEDDING_MODEL', b.embeddingModel, c.embeddingModel);
  check('GENERATION_MODEL', b.generationModel, c.generationModel);
  check(
    'RERANKER',
    `${b.rerankerEnabled}:${b.rerankerModel}`,
    `${c.rerankerEnabled}:${c.rerankerModel}`,
  );
  check(
    'DATASET',
    `${b.datasetVersion}:${b.datasetPartition}`,
    `${c.datasetVersion}:${c.datasetPartition}`,
  );

  return {
    comparable: mismatches.length === 0,
    baselineRunId: baseline.suiteRunId,
    candidateRunId: candidate.suiteRunId,
    mismatches,
    notes:
      mismatches.length === 0
        ? ['Fingerprints match; runs are directly comparable.']
        : [
            'Incompatible baselines: do not present differences as direct regressions or improvements.',
          ],
  };
}
