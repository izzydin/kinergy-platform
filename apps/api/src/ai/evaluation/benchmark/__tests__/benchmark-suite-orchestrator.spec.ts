import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BenchmarkReproducibilityMetadata,
  IBenchmarkEnvironmentProvider,
} from '@kinergy-platform/core';
import {
  BenchmarkSuiteOrchestrator,
  FilesystemBenchmarkSuiteStore,
  PrerequisiteBlockedError,
  comparePerformanceSuiteBaselines,
} from '../benchmark-suite-orchestrator';

const mockEnvProvider: IBenchmarkEnvironmentProvider = {
  captureReproducibilityMetadata: async (
    definition,
  ): Promise<BenchmarkReproducibilityMetadata> => ({
    gitCommitSha: 'abc1234',
    nodeVersion: 'v24.12.0',
    packageVersion: '1.0.0',
    osPlatform: 'win32/x64',
    osRelease: '10.0',
    cpuModel: '12th Gen Intel(R) Core(TM) i5-12400F',
    cpuCores: 12,
    totalSystemMemoryBytes: 16_000_000_000,
    gpuModel: 'NVIDIA GeForce RTX 3060 Ti',
    gpuTotalMemoryBytes: 8_589_934_592,
    gpuDriverVersion: '616.92',
    ollamaVersion: '0.40.16',
    postgresVersion: '16.4',
    benchmarkVersion: definition.version,
    warmUpIterations: 1,
    measuredIterations: 1,
  }),
};

describe('AI-12.5.8: BenchmarkSuiteOrchestrator & Baseline Comparison', () => {
  it('executes only selected categories and captures reproducibility fingerprint', async () => {
    const orchestrator = new BenchmarkSuiteOrchestrator(mockEnvProvider);
    const retrievalSpy = jest.fn();

    const report = await orchestrator.executeSuite({
      suiteRunId: 'suite-emb-only-1',
      categories: ['EMBEDDING'],
      gitDirtyOverride: false,
      pnpmVersionOverride: '9.0.0',
      runners: {
        runEmbedding: async () => ({}),
        runRetrieval: retrievalSpy,
      },
    });

    expect(report.overallStatus).toBe('COMPLETED');
    expect(report.embedding?.status).toBe('COMPLETED');
    expect(report.retrieval).toBeUndefined();
    expect(retrievalSpy).not.toHaveBeenCalled();
    expect(report.reproducibility.fingerprintHash).toHaveLength(16);
    expect(report.reproducibility.gitDirtyWorkingTree).toBe(false);
    expect(report.reproducibility.pnpmVersion).toBe('9.0.0');
  });

  it('marks suite PARTIAL_COMPLETED and preserves completed categories when one is blocked', async () => {
    const orchestrator = new BenchmarkSuiteOrchestrator(mockEnvProvider);

    const report = await orchestrator.executeSuite({
      suiteRunId: 'suite-partial-1',
      categories: ['EMBEDDING', 'RETRIEVAL'],
      gitDirtyOverride: false,
      pnpmVersionOverride: '9.0.0',
      runners: {
        runEmbedding: async () => ({}),
        runRetrieval: async () => {
          throw new PrerequisiteBlockedError(['PostgreSQL'], 'Database unreachable');
        },
      },
    });

    expect(report.overallStatus).toBe('PARTIAL_COMPLETED');
    expect(report.embedding?.status).toBe('COMPLETED');
    expect(report.retrieval?.status).toBe('BLOCKED');
    expect(report.retrieval?.missingPrerequisites).toEqual(['PostgreSQL']);
  });

  it('enforces immutable baseline persistence and refuses overwrites', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kynergy-suite-'));
    try {
      const store = new FilesystemBenchmarkSuiteStore(tmpDir);
      const orchestrator = new BenchmarkSuiteOrchestrator(mockEnvProvider, store);

      await orchestrator.executeSuite({
        suiteRunId: 'immutable-baseline-1',
        categories: ['EMBEDDING'],
        gitDirtyOverride: false,
        pnpmVersionOverride: '9.0.0',
        runners: { runEmbedding: async () => ({}) },
      });

      expect(store.loadSuiteReport('immutable-baseline-1')?.suiteRunId).toBe(
        'immutable-baseline-1',
      );

      await expect(
        orchestrator.executeSuite({
          suiteRunId: 'immutable-baseline-1',
          categories: ['EMBEDDING'],
          gitDirtyOverride: false,
          pnpmVersionOverride: '9.0.0',
          runners: { runEmbedding: async () => ({}) },
        }),
      ).rejects.toThrow('already exists');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows baseline comparison only when fingerprints match and flags hardware/dataset mismatches', async () => {
    const orchestrator = new BenchmarkSuiteOrchestrator(mockEnvProvider);

    const r1 = await orchestrator.executeSuite({
      suiteRunId: 'base-1',
      categories: ['EMBEDDING'],
      datasetVersion: '1.0.0',
      gitDirtyOverride: false,
      pnpmVersionOverride: '9.0.0',
      runners: { runEmbedding: async () => ({}) },
    });

    const r2 = await orchestrator.executeSuite({
      suiteRunId: 'cand-1',
      categories: ['EMBEDDING'],
      datasetVersion: '1.0.0',
      gitDirtyOverride: false,
      pnpmVersionOverride: '9.0.0',
      runners: { runEmbedding: async () => ({}) },
    });

    const r3 = await orchestrator.executeSuite({
      suiteRunId: 'cand-mismatch',
      categories: ['EMBEDDING'],
      datasetVersion: '2.0.0',
      gitDirtyOverride: false,
      pnpmVersionOverride: '9.0.0',
      runners: { runEmbedding: async () => ({}) },
    });

    expect(comparePerformanceSuiteBaselines(r1, r2).comparable).toBe(true);
    const mismatchRes = comparePerformanceSuiteBaselines(r1, r3);
    expect(mismatchRes.comparable).toBe(false);
    expect(mismatchRes.mismatches[0]?.dimension).toBe('DATASET');
  });
});
