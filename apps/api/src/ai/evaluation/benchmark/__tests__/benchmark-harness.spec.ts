import {
  BENCHMARK_SCHEMA_VERSION,
  BenchmarkObservation,
  BenchmarkRunArtifact,
  BenchmarkScenarioDefinition,
  collectBenchmarkEnvironmentMetadata,
  compareBenchmarkRuns,
  computeBenchmarkStatistics,
  DEFAULT_BENCHMARK_SCENARIOS,
  parseBenchmarkScenario,
  RagBenchmarkRunner,
  validateBenchmarkScenario,
} from '../index';

function buildTestScenario(
  overrides: Partial<BenchmarkScenarioDefinition> = {},
): BenchmarkScenarioDefinition {
  return {
    scenarioId: 'TEST-SCENARIO-01',
    description: 'Synthetic test scenario',
    stage: 'CONTEXT_CONSTRUCTION',
    inputFixtureRef: 'SYNTHETIC_CONTEXT_MEDIUM_5CHUNKS',
    datasetVersion: 'synthetic-v1',
    modelConfig: {
      llmProvider: 'ollama',
      llmModel: 'qwen3:4b',
      embeddingProvider: 'ollama',
      embeddingModel: 'bge-m3:latest',
      embeddingDimensions: 1024,
    },
    contextParams: {
      maxTotalContextTokens: 4096,
      reservedCompletionTokens: 512,
      maxHistoryTurns: 4,
      maxHistoryTokens: 500,
      candidateChunkCount: 5,
    },
    concurrency: 1,
    warmUpCount: 2,
    measuredCount: 5,
    timeoutMs: 5000,
    resourceConstraints: { maxConcurrency: 2 },
    methodologyVersion: 'ai-11.9.2-v1',
    ...overrides,
  };
}

describe('AI-11.9.3: Reproducible RAG Performance Benchmark Harness', () => {
  describe('1. Scenario Parsing & Configuration Validation', () => {
    it('parses a valid scenario JSON object', () => {
      const raw = JSON.parse(JSON.stringify(DEFAULT_BENCHMARK_SCENARIOS[0]));
      const parsed = parseBenchmarkScenario(raw);
      expect(parsed.scenarioId).toBe(DEFAULT_BENCHMARK_SCENARIOS[0]!.scenarioId);
      expect(parsed.stage).toBe('CHUNKING');
    });

    it('rejects unbounded concurrency exceeding resourceConstraints or ceiling', () => {
      const tooHigh = buildTestScenario({ concurrency: 8 });
      expect(() => validateBenchmarkScenario(tooHigh)).toThrow(/concurrency/i);

      const exceedsConstraint = buildTestScenario({
        concurrency: 3,
        resourceConstraints: { maxConcurrency: 2 },
      });
      expect(() => validateBenchmarkScenario(exceedsConstraint)).toThrow(/concurrency/i);
    });

    it('rejects invalid warmUpCount, measuredCount, and timeoutMs', () => {
      expect(() => validateBenchmarkScenario(buildTestScenario({ warmUpCount: -1 }))).toThrow();
      expect(() => validateBenchmarkScenario(buildTestScenario({ measuredCount: 0 }))).toThrow();
      expect(() => validateBenchmarkScenario(buildTestScenario({ timeoutMs: 0 }))).toThrow();
    });
  });

  describe('2. Statistical Calculations & Warm-up Separation', () => {
    it('excludes warm-up samples from summary statistics and marks p99 N/A when N < 100', () => {
      const observations: BenchmarkObservation[] = [
        // Warm-ups (very slow cold outliers that must NOT pollute stats)
        {
          iterationIndex: 0,
          isWarmUp: true,
          status: 'SUCCESS',
          startedAtIso: '2026-12-11T00:00:00.000Z',
          durationMs: 9999,
        },
        // Measured samples: [10, 20, 30, 40, 50]
        ...[10, 20, 30, 40, 50].map((d, idx) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS' as const,
          startedAtIso: '2026-12-11T00:00:01.000Z',
          durationMs: d,
        })),
      ];

      const summary = computeBenchmarkStatistics({
        observations,
        elapsedWallMs: 500,
      });

      expect(summary.warmUpCount).toBe(1);
      expect(summary.sampleCount).toBe(5);
      expect(summary.successCount).toBe(5);
      expect(summary.failureCount).toBe(0);
      expect(summary.failureRate).toBe(0);
      expect(summary.minMs).toBe(10);
      expect(summary.maxMs).toBe(50);
      expect(summary.meanMs).toBe(30);
      expect(summary.medianMs).toBe(30);
      expect(summary.p90Ms).toBe(46);
      expect(summary.p95Ms).toBe(48);
      expect(summary.p99Ms).toBeNull();
      expect(summary.p99Note).toContain('insufficient sample size');
      expect(summary.stdDevMs).toBeCloseTo(14.14, 2);
      expect(summary.throughputPerSec).toBe(10);
    });

    it('computes p99 when successCount >= 100', () => {
      const observations: BenchmarkObservation[] = Array.from({ length: 100 }, (_, i) => ({
        iterationIndex: i,
        isWarmUp: false,
        status: 'SUCCESS' as const,
        startedAtIso: '2026-12-11T00:00:01.000Z',
        durationMs: i + 1,
      }));

      const summary = computeBenchmarkStatistics({
        observations,
        elapsedWallMs: 1000,
      });

      expect(summary.p99Ms).toBe(99.01);
      expect(summary.p99Note).toBeNull();
    });

    it('counts failed and cancelled samples in failureRate without silently dropping them', () => {
      const observations: BenchmarkObservation[] = [
        {
          iterationIndex: 0,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: '2026-12-11T00:00:01.000Z',
          durationMs: 20,
        },
        {
          iterationIndex: 1,
          isWarmUp: false,
          status: 'FAILED',
          startedAtIso: '2026-12-11T00:00:01.100Z',
          durationMs: 5,
          errorCategory: 'EXECUTION_ERROR',
          errorCode: 'ERR_TEST',
        },
        {
          iterationIndex: 2,
          isWarmUp: false,
          status: 'CANCELLED',
          startedAtIso: '2026-12-11T00:00:01.200Z',
          durationMs: 2,
        },
      ];

      const summary = computeBenchmarkStatistics({
        observations,
        elapsedWallMs: 200,
      });

      expect(summary.sampleCount).toBe(3);
      expect(summary.successCount).toBe(1);
      expect(summary.failureCount).toBe(2);
      expect(summary.cancelledCount).toBe(1);
      expect(summary.failureRate).toBeCloseTo(0.6667, 4);
      expect(summary.meanMs).toBe(20);
    });
  });

  describe('3. Execution Lifecycle, Failures, Cancellation & Cleanup', () => {
    it('executes built-in CONTEXT_CONSTRUCTION scenario with warm-up separation and cleanup', async () => {
      const runner = new RagBenchmarkRunner({
        metadataDeps: {
          getGitCommitSha: async () => 'abc1234',
          getOllamaVersion: async () => '0.40.16',
        },
      });
      const scenario = buildTestScenario({ warmUpCount: 2, measuredCount: 4 });
      const artifact = await runner.runScenarios([scenario]);

      expect(artifact.schemaVersion).toBe(BENCHMARK_SCHEMA_VERSION);
      expect(artifact.environment.gitCommitSha).toBe('abc1234');
      expect(artifact.results).toHaveLength(1);

      const res = artifact.results[0]!;
      expect(res.summary.warmUpCount).toBe(2);
      expect(res.summary.sampleCount).toBe(4);
      expect(res.summary.successCount).toBe(4);
      expect(res.cleanupCompleted).toBe(true);
      expect(res.observations.filter((o) => o.isWarmUp)).toHaveLength(2);
      expect(res.observations.filter((o) => !o.isWarmUp)).toHaveLength(4);
    });

    it('records sanitized failures and guarantees cleanup on iteration errors', async () => {
      let cleanedUp = false;
      const runner = new RagBenchmarkRunner({
        metadataDeps: {
          getGitCommitSha: async () => 'abc1234',
          getOllamaVersion: async () => null,
        },
        executors: {
          RETRIEVAL: {
            async executeIteration({ iterationIndex }) {
              if (iterationIndex === 1) {
                throw new Error('Connection failed to http://secret-host:11434 with Bearer tok123');
              }
              return { retrievedChunkCount: 5 };
            },
            async cleanup() {
              cleanedUp = true;
            },
          },
        },
      });

      const scenario = buildTestScenario({
        stage: 'RETRIEVAL',
        warmUpCount: 0,
        measuredCount: 3,
      });

      const artifact = await runner.runScenarios([scenario]);
      const res = artifact.results[0]!;

      expect(cleanedUp).toBe(true);
      expect(res.cleanupCompleted).toBe(true);
      expect(res.summary.sampleCount).toBe(3);
      expect(res.summary.successCount).toBe(2);
      expect(res.summary.failureCount).toBe(1);
      expect(res.failures).toHaveLength(1);
      expect(res.failures[0]!.sanitizedMessage).not.toContain('tok123');
    });

    it('honors AbortSignal cancellation and still runs cleanup', async () => {
      let cleanedUp = false;
      const controller = new AbortController();

      const runner = new RagBenchmarkRunner({
        metadataDeps: {
          getGitCommitSha: async () => 'abc1234',
          getOllamaVersion: async () => null,
        },
        executors: {
          GENERATION: {
            async executeIteration({ iterationIndex }) {
              if (iterationIndex === 1) {
                controller.abort();
              }
              return { completionTokens: 64 };
            },
            async cleanup() {
              cleanedUp = true;
            },
          },
        },
      });

      const scenario = buildTestScenario({
        stage: 'GENERATION',
        warmUpCount: 0,
        measuredCount: 10,
      });

      const artifact = await runner.runScenarios([scenario], { signal: controller.signal });
      const res = artifact.results[0]!;

      expect(cleanedUp).toBe(true);
      expect(res.summary.sampleCount).toBeLessThan(10);
    });
  });

  describe('4. Environment Metadata & Result Serialization', () => {
    it('captures non-sensitive environment metadata without credentials', async () => {
      const meta = await collectBenchmarkEnvironmentMetadata({
        datasetVersion: 'eval-v1',
        modelConfig: buildTestScenario().modelConfig,
        deps: {
          getGitCommitSha: async () => 'deadbeef',
          getOllamaVersion: async () => '0.40.16',
          getPostgresVersion: async () => '16.16',
        },
      });

      expect(meta.cpuModel.length).toBeGreaterThan(0);
      expect(meta.cpuCores).toBeGreaterThan(0);
      expect(meta.totalSystemMemoryBytes).toBeGreaterThan(0);
      expect(meta.gitCommitSha).toBe('deadbeef');
      expect(meta.ollamaVersion).toBe('0.40.16');

      const serialized = JSON.stringify(meta);
      expect(serialized).not.toContain('POSTGRES_PASSWORD');
      expect(serialized).not.toContain('DATABASE_URL');
    });
  });

  describe('5. Run Comparison', () => {
    function buildArtifact(
      runId: string,
      medianMs: number,
      scenarioOverrides: Partial<BenchmarkScenarioDefinition> = {},
      hardwareOverrides: Partial<BenchmarkRunArtifact['environment']> = {},
    ): BenchmarkRunArtifact {
      const scenario = buildTestScenario(scenarioOverrides);
      return {
        schemaVersion: BENCHMARK_SCHEMA_VERSION,
        environment: {
          runId,
          timestampIso: '2026-12-11T00:00:00.000Z',
          gitCommitSha: 'abc1234',
          environment: 'test',
          hostnameHash: 'hosthash',
          platform: 'win32/x64',
          nodeVersion: 'v22.0.0',
          cpuModel: 'Test CPU',
          cpuCores: 12,
          totalSystemMemoryBytes: 16_000_000_000,
          availableSystemMemoryBytes: 8_000_000_000,
          gpuModel: 'RTX 3060 Ti',
          gpuDriverVersion: '616.92',
          gpuTotalMemoryBytes: 8_589_934_592,
          gpuFreeMemoryBytes: 6_500_000_000,
          containerMemoryLimitBytes: null,
          containerCpuLimitCores: null,
          ollamaVersion: '0.40.16',
          postgresVersion: '16.16',
          embeddingModel: scenario.modelConfig.embeddingModel,
          llmModel: scenario.modelConfig.llmModel,
          modelConfig: scenario.modelConfig,
          datasetVersion: scenario.datasetVersion,
          aiSettings: {},
          ...hardwareOverrides,
        },
        results: [
          {
            scenario,
            scenarioFingerprint: 'fp-1',
            summary: {
              warmUpCount: 2,
              sampleCount: 10,
              successCount: 10,
              failureCount: 0,
              cancelledCount: 0,
              failureRate: 0,
              minMs: medianMs - 5,
              maxMs: medianMs + 5,
              meanMs: medianMs,
              medianMs,
              p90Ms: medianMs + 4,
              p95Ms: medianMs + 4.5,
              p99Ms: null,
              p99Note: 'N/A',
              stdDevMs: 2,
              elapsedWallMs: 1000,
              throughputPerSec: 10,
              throughputUnit: 'requests/s',
            },
            observations: [],
            failures: [],
            resourceSnapshots: [],
            measurementLimitations: [],
            cleanupCompleted: true,
          },
        ],
      };
    }

    it('compares matching scenarios cleanly when environment and parameters match', () => {
      const base = buildArtifact('run-base', 100);
      const cand = buildArtifact('run-cand', 80);

      const cmp = compareBenchmarkRuns(base, cand);
      expect(cmp.overallComparable).toBe(true);
      expect(cmp.scenarioComparisons).toHaveLength(1);
      expect(cmp.scenarioComparisons[0]!.comparable).toBe(true);
      expect(cmp.scenarioComparisons[0]!.deltaMedianMs).toBe(-20);
      expect(cmp.scenarioComparisons[0]!.deltaMedianPercent).toBe(-20);
    });

    it('flags invalid comparisons when model, hardware, or dataset differ', () => {
      const base = buildArtifact('run-base', 100);
      const cand = buildArtifact(
        'run-cand',
        80,
        {
          datasetVersion: 'synthetic-v2',
          modelConfig: {
            llmProvider: 'ollama',
            llmModel: 'qwen3:8b',
            embeddingProvider: 'ollama',
            embeddingModel: 'bge-m3:latest',
            embeddingDimensions: 1024,
          },
        },
        { gpuModel: 'RTX 4090' },
      );

      const cmp = compareBenchmarkRuns(base, cand);
      expect(cmp.overallComparable).toBe(false);
      const sc = cmp.scenarioComparisons[0]!;
      expect(sc.comparable).toBe(false);
      const dims = sc.mismatches.map((m) => m.dimension);
      expect(dims).toContain('MODEL_VERSION');
      expect(dims).toContain('HARDWARE');
      expect(dims).toContain('DATASET_SIZE');
    });
  });
});
