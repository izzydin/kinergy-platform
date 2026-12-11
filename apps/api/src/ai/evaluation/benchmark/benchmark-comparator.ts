import {
  BenchmarkComparisonResult,
  BenchmarkDimensionMismatch,
  BenchmarkEnvironmentMetadata,
  BenchmarkRunArtifact,
  BenchmarkScenarioComparison,
  BenchmarkScenarioDefinition,
} from './benchmark.types';

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function detectEnvironmentMismatches(
  baseEnv: BenchmarkEnvironmentMetadata,
  candEnv: BenchmarkEnvironmentMetadata,
  baseScenario: BenchmarkScenarioDefinition,
  candScenario: BenchmarkScenarioDefinition,
): BenchmarkDimensionMismatch[] {
  const mismatches: BenchmarkDimensionMismatch[] = [];

  // 1. Model versions
  const baseModels = `${baseScenario.modelConfig.embeddingProvider}:${baseScenario.modelConfig.embeddingModel}|${baseScenario.modelConfig.llmProvider}:${baseScenario.modelConfig.llmModel}`;
  const candModels = `${candScenario.modelConfig.embeddingProvider}:${candScenario.modelConfig.embeddingModel}|${candScenario.modelConfig.llmProvider}:${candScenario.modelConfig.llmModel}`;
  if (baseModels !== candModels) {
    mismatches.push({
      dimension: 'MODEL_VERSION',
      baselineValue: baseModels,
      candidateValue: candModels,
      blocking: true,
    });
  }

  // 2. Hardware (CPU / GPU)
  const baseHw = `${baseEnv.cpuModel} (${baseEnv.cpuCores}c) | GPU=${baseEnv.gpuModel ?? 'none'}`;
  const candHw = `${candEnv.cpuModel} (${candEnv.cpuCores}c) | GPU=${candEnv.gpuModel ?? 'none'}`;
  if (baseHw !== candHw) {
    mismatches.push({
      dimension: 'HARDWARE',
      baselineValue: baseHw,
      candidateValue: candHw,
      blocking: true,
    });
  }

  // 3. Dataset size / version
  const baseDataset = `${baseScenario.datasetVersion}|chunks=${baseScenario.retrievalParams?.corpusChunkCount ?? 'n/a'}`;
  const candDataset = `${candScenario.datasetVersion}|chunks=${candScenario.retrievalParams?.corpusChunkCount ?? 'n/a'}`;
  if (baseDataset !== candDataset) {
    mismatches.push({
      dimension: 'DATASET_SIZE',
      baselineValue: baseDataset,
      candidateValue: candDataset,
      blocking: true,
    });
  }

  // 4. Generation parameters
  const baseGen = JSON.stringify(baseScenario.generationParams ?? null);
  const candGen = JSON.stringify(candScenario.generationParams ?? null);
  if (baseGen !== candGen) {
    mismatches.push({
      dimension: 'GENERATION_PARAMS',
      baselineValue: baseGen,
      candidateValue: candGen,
      blocking: true,
    });
  }

  // 5. Retrieval settings
  const baseRet = JSON.stringify(baseScenario.retrievalParams ?? null);
  const candRet = JSON.stringify(candScenario.retrievalParams ?? null);
  if (baseRet !== candRet) {
    mismatches.push({
      dimension: 'RETRIEVAL_SETTINGS',
      baselineValue: baseRet,
      candidateValue: candRet,
      blocking: true,
    });
  }

  // 6. Measurement methodology (concurrency, stage, methodologyVersion)
  const baseMeth = `${baseScenario.methodologyVersion}|stage=${baseScenario.stage}|concurrency=${baseScenario.concurrency}`;
  const candMeth = `${candScenario.methodologyVersion}|stage=${candScenario.stage}|concurrency=${candScenario.concurrency}`;
  if (baseMeth !== candMeth) {
    mismatches.push({
      dimension: 'METHODOLOGY',
      baselineValue: baseMeth,
      candidateValue: candMeth,
      blocking: true,
    });
  }

  return mismatches;
}

/**
 * Compares two benchmark run artifacts across matching scenarios.
 * Flags and blocks invalid comparisons when models, hardware, dataset size,
 * generation parameters, retrieval settings, or methodology differ.
 */
export function compareBenchmarkRuns(
  baseline: BenchmarkRunArtifact,
  candidate: BenchmarkRunArtifact,
): BenchmarkComparisonResult {
  const baselineMap = new Map(baseline.results.map((r) => [r.scenario.scenarioId, r]));
  const candidateMap = new Map(candidate.results.map((r) => [r.scenario.scenarioId, r]));

  const scenarioComparisons: BenchmarkScenarioComparison[] = [];
  const unmatchedBaselineScenarios: string[] = [];
  const unmatchedCandidateScenarios: string[] = [];

  for (const [scenarioId, baseRes] of baselineMap.entries()) {
    const candRes = candidateMap.get(scenarioId);
    if (!candRes) {
      unmatchedBaselineScenarios.push(scenarioId);
      continue;
    }

    const mismatches = detectEnvironmentMismatches(
      baseline.environment,
      candidate.environment,
      baseRes.scenario,
      candRes.scenario,
    );
    const comparable = !mismatches.some((m) => m.blocking);

    const baseMed = baseRes.summary.medianMs;
    const candMed = candRes.summary.medianMs;
    const deltaMedianMs = baseMed !== null && candMed !== null ? round2(candMed - baseMed) : null;
    const deltaMedianPercent =
      baseMed !== null && candMed !== null && baseMed > 0
        ? round2(((candMed - baseMed) / baseMed) * 100)
        : null;

    const baseP95 = baseRes.summary.p95Ms;
    const candP95 = candRes.summary.p95Ms;
    const deltaP95Ms = baseP95 !== null && candP95 !== null ? round2(candP95 - baseP95) : null;

    const deltaThroughputPerSec = round4(
      candRes.summary.throughputPerSec - baseRes.summary.throughputPerSec,
    );
    const deltaFailureRate = round4(candRes.summary.failureRate - baseRes.summary.failureRate);

    scenarioComparisons.push({
      scenarioId,
      comparable,
      mismatches,
      baselineSummary: baseRes.summary,
      candidateSummary: candRes.summary,
      deltaMedianMs,
      deltaMedianPercent,
      deltaP95Ms,
      deltaThroughputPerSec,
      deltaFailureRate,
    });
  }

  for (const scenarioId of candidateMap.keys()) {
    if (!baselineMap.has(scenarioId)) {
      unmatchedCandidateScenarios.push(scenarioId);
    }
  }

  const overallComparable =
    scenarioComparisons.length > 0 && scenarioComparisons.every((c) => c.comparable);

  return {
    baselineRunId: baseline.environment.runId,
    candidateRunId: candidate.environment.runId,
    comparedAtIso: new Date().toISOString(),
    overallComparable,
    scenarioComparisons,
    unmatchedBaselineScenarios,
    unmatchedCandidateScenarios,
  };
}
