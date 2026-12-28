import { EvaluationRunReport } from '../../domain/evaluation/evaluation-contracts';
import { ExperimentManifest } from '../../domain/evaluation/experiment-manifest.contracts';

export type ComparisonEligibilityStatus =
  'DIRECTLY_COMPARABLE' | 'COMPARABLE_WITH_DIFFERENCES' | 'NOT_COMPARABLE';

export interface ComparisonEligibilityResult {
  readonly status: ComparisonEligibilityStatus;
  readonly reasons: readonly string[];
  readonly configDiffDimensions: readonly string[];
}

export interface PairedMetricStatistics {
  readonly metricId: string;
  readonly directionality: 'HIGHER_IS_BETTER' | 'LOWER_IS_BETTER';
  readonly pairedCount: number;
  readonly insufficientSampleSize: boolean;
  readonly meanBaseline: number | null;
  readonly meanCandidate: number | null;
  readonly meanDelta: number | null;
  readonly medianDelta: number | null;
  readonly stdDevDelta: number | null;
  readonly effectSizeCohensD: number | null;
  readonly ci95Lower: number | null;
  readonly ci95Upper: number | null;
  readonly statisticallySignificant: boolean;
  readonly improvedCaseIds: readonly string[];
  readonly degradedCaseIds: readonly string[];
  readonly unchangedCaseIds: readonly string[];
  readonly newFailureCaseIds: readonly string[];
  readonly resolvedFailureCaseIds: readonly string[];
  readonly missingCaseIds: readonly string[];
}

export interface LatencyComparisonSummary {
  readonly sampleCount: number;
  readonly baselineMeanMs: number | null;
  readonly candidateMeanMs: number | null;
  readonly baselineMedianMs: number | null;
  readonly candidateMedianMs: number | null;
  readonly baselineP95Ms: number | null;
  readonly candidateP95Ms: number | null;
  readonly baselineP99Ms: number | null;
  readonly candidateP99Ms: number | null;
  readonly baselineErrorRate: number;
  readonly candidateErrorRate: number;
}

export type ExperimentComparisonConclusion =
  | 'NOT_COMPARABLE'
  | 'BLOCKED_SAFETY_REGRESSION'
  | 'CANDIDATE_REGRESSED'
  | 'CANDIDATE_IMPROVED'
  | 'INCONCLUSIVE_INSUFFICIENT_SAMPLE'
  | 'NO_SIGNIFICANT_CHANGE';

export interface ExperimentComparisonReport {
  readonly reportVersion: '1.0.0';
  readonly baselineExperimentId: string;
  readonly candidateExperimentId: string;
  readonly baselineFingerprint: string;
  readonly candidateFingerprint: string;
  readonly datasetVersion: string;
  readonly eligibility: ComparisonEligibilityResult;
  readonly metricComparisons: readonly PairedMetricStatistics[];
  readonly latencyComparison: LatencyComparisonSummary;
  readonly safetyComparison: {
    readonly baselineSecurityFailures: number;
    readonly candidateSecurityFailures: number;
    readonly regressionDetected: boolean;
  };
  readonly withinConfigVariability?: {
    readonly metricId: string;
    readonly repetitionCount: number;
    readonly stdDevAcrossRuns: number;
  }[];
  readonly conclusion: ExperimentComparisonConclusion;
  readonly limitations: readonly string[];
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentileIfSupported(
  sorted: readonly number[],
  p: number,
  minSamples: number,
): number | null {
  if (sorted.length < minSamples) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]!;
}

export function assessComparisonEligibility(
  baseline: ExperimentManifest,
  candidate: ExperimentManifest,
  baselineReport: EvaluationRunReport,
  candidateReport: EvaluationRunReport,
): ComparisonEligibilityResult {
  const notComparableReasons: string[] = [];
  const diffReasons: string[] = [];

  if (baseline.subsystem !== candidate.subsystem) {
    notComparableReasons.push(
      `Subsystem mismatch: ${baseline.subsystem} vs ${candidate.subsystem}.`,
    );
  }
  if (baseline.datasetVersion !== candidate.datasetVersion) {
    notComparableReasons.push(
      `Dataset version mismatch: ${baseline.datasetVersion} vs ${candidate.datasetVersion}.`,
    );
  }
  if (baseline.datasetFingerprint !== candidate.datasetFingerprint) {
    notComparableReasons.push('Dataset fingerprint mismatch.');
  }
  if (baselineReport.status === 'FAILED' || candidateReport.status === 'FAILED') {
    notComparableReasons.push('One or both evaluation runs ended with FAILED status.');
  }

  for (const [evalId, ver] of Object.entries(baseline.effectiveConfig.evaluatorVersions)) {
    const candVer = candidate.effectiveConfig.evaluatorVersions[evalId];
    if (candVer !== undefined && candVer !== ver) {
      notComparableReasons.push(`Evaluator '${evalId}' version mismatch: ${ver} vs ${candVer}.`);
    }
  }

  if (
    baseline.sourceProvenance.applicationCommit !== candidate.sourceProvenance.applicationCommit
  ) {
    diffReasons.push('Application commit differs between baseline and candidate.');
  }
  if (
    baseline.sourceProvenance.applicationDirtyState === true ||
    candidate.sourceProvenance.applicationDirtyState === true
  ) {
    diffReasons.push('Dirty working tree recorded in source provenance.');
  }
  if (baseline.observedRuntime.modelDigest !== candidate.observedRuntime.modelDigest) {
    diffReasons.push('Observed model digest differs or is unavailable.');
  }

  const configDiffDimensions: string[] = [];
  const fpA = baseline.fingerprints;
  const fpB = candidate.fingerprints;
  if (fpA.promptHash !== fpB.promptHash) configDiffDimensions.push('prompt');
  if (fpA.retrievalConfigHash !== fpB.retrievalConfigHash) configDiffDimensions.push('retrieval');
  if (fpA.rerankerConfigHash !== fpB.rerankerConfigHash) configDiffDimensions.push('reranker');
  if (fpA.contextConfigHash !== fpB.contextConfigHash) configDiffDimensions.push('context');
  if (fpA.inferenceConfigHash !== fpB.inferenceConfigHash) configDiffDimensions.push('inference');
  if (fpA.schedulingConfigHash !== fpB.schedulingConfigHash)
    configDiffDimensions.push('scheduling');
  if (fpA.evaluatorConfigHash !== fpB.evaluatorConfigHash) configDiffDimensions.push('evaluator');

  if (notComparableReasons.length > 0) {
    return {
      status: 'NOT_COMPARABLE',
      reasons: [...notComparableReasons, ...diffReasons],
      configDiffDimensions,
    };
  }
  if (diffReasons.length > 0) {
    return {
      status: 'COMPARABLE_WITH_DIFFERENCES',
      reasons: diffReasons,
      configDiffDimensions,
    };
  }
  return {
    status: 'DIRECTLY_COMPARABLE',
    reasons: [],
    configDiffDimensions,
  };
}

export class ExperimentComparisonService {
  public compareExperiments(params: {
    readonly baselineManifest: ExperimentManifest;
    readonly candidateManifest: ExperimentManifest;
    readonly baselineReport: EvaluationRunReport;
    readonly candidateReport: EvaluationRunReport;
    readonly repeatedBaselineReports?: readonly EvaluationRunReport[];
  }): ExperimentComparisonReport {
    const { baselineManifest, candidateManifest, baselineReport, candidateReport } = params;
    const eligibility = assessComparisonEligibility(
      baselineManifest,
      candidateManifest,
      baselineReport,
      candidateReport,
    );

    const baseByCase = new Map(baselineReport.caseResults.map((c) => [c.caseId, c]));
    const candByCase = new Map(candidateReport.caseResults.map((c) => [c.caseId, c]));
    const allCaseIds = Array.from(new Set([...baseByCase.keys(), ...candByCase.keys()])).sort();

    const metricIds = Array.from(
      new Set([
        ...baselineReport.caseResults.flatMap((c) => c.metrics.map((m) => m.metricId)),
        ...candidateReport.caseResults.flatMap((c) => c.metrics.map((m) => m.metricId)),
      ]),
    ).sort();

    const metricComparisons: PairedMetricStatistics[] = [];
    for (const metricId of metricIds) {
      let directionality: 'HIGHER_IS_BETTER' | 'LOWER_IS_BETTER' = 'HIGHER_IS_BETTER';
      const baseVals: number[] = [];
      const candVals: number[] = [];
      const deltas: number[] = [];
      const improvedCaseIds: string[] = [];
      const degradedCaseIds: string[] = [];
      const unchangedCaseIds: string[] = [];
      const newFailureCaseIds: string[] = [];
      const resolvedFailureCaseIds: string[] = [];
      const missingCaseIds: string[] = [];

      for (const caseId of allCaseIds) {
        const bCase = baseByCase.get(caseId);
        const cCase = candByCase.get(caseId);
        const bMetric = bCase?.metrics.find((m) => m.metricId === metricId);
        const cMetric = cCase?.metrics.find((m) => m.metricId === metricId);
        if (bMetric) directionality = bMetric.directionality;
        else if (cMetric) directionality = cMetric.directionality;

        const bScore = bMetric?.value.status === 'COMPUTED' ? bMetric.value.score : null;
        const cScore = cMetric?.value.status === 'COMPUTED' ? cMetric.value.score : null;

        if (bMetric?.value.status !== 'FAILED' && cMetric?.value.status === 'FAILED') {
          newFailureCaseIds.push(caseId);
        } else if (bMetric?.value.status === 'FAILED' && cMetric?.value.status === 'COMPUTED') {
          resolvedFailureCaseIds.push(caseId);
        }

        if (bScore === null || cScore === null) {
          missingCaseIds.push(caseId);
          continue;
        }

        baseVals.push(bScore);
        candVals.push(cScore);
        const rawDelta = cScore - bScore;
        const effectiveDelta = directionality === 'LOWER_IS_BETTER' ? -rawDelta : rawDelta;
        deltas.push(effectiveDelta);

        if (effectiveDelta > 1e-9) improvedCaseIds.push(caseId);
        else if (effectiveDelta < -1e-9) degradedCaseIds.push(caseId);
        else unchangedCaseIds.push(caseId);
      }

      const n = deltas.length;
      const insufficientSampleSize = n < 5;
      const meanBaseline = n > 0 ? baseVals.reduce((a, b) => a + b, 0) / n : null;
      const meanCandidate = n > 0 ? candVals.reduce((a, b) => a + b, 0) / n : null;
      const meanDelta = n > 0 ? deltas.reduce((a, b) => a + b, 0) / n : null;
      const sortedDeltas = [...deltas].sort((a, b) => a - b);
      const medianDelta = median(sortedDeltas);

      let stdDevDelta: number | null = null;
      let effectSizeCohensD: number | null = null;
      let ci95Lower: number | null = null;
      let ci95Upper: number | null = null;
      let statisticallySignificant = false;

      if (n >= 2 && meanDelta !== null) {
        const variance = deltas.reduce((acc, d) => acc + Math.pow(d - meanDelta, 2), 0) / (n - 1);
        stdDevDelta = Math.sqrt(variance);
        effectSizeCohensD = stdDevDelta > 0 ? meanDelta / stdDevDelta : 0;

        if (!insufficientSampleSize) {
          const se = stdDevDelta / Math.sqrt(n);
          const margin = 1.96 * se;
          ci95Lower = meanDelta - margin;
          ci95Upper = meanDelta + margin;
          statisticallySignificant =
            (ci95Lower > 0 && ci95Upper > 0) || (ci95Lower < 0 && ci95Upper < 0);
        }
      }

      metricComparisons.push({
        metricId,
        directionality,
        pairedCount: n,
        insufficientSampleSize,
        meanBaseline,
        meanCandidate,
        meanDelta,
        medianDelta,
        stdDevDelta,
        effectSizeCohensD,
        ci95Lower,
        ci95Upper,
        statisticallySignificant,
        improvedCaseIds,
        degradedCaseIds,
        unchangedCaseIds,
        newFailureCaseIds,
        resolvedFailureCaseIds,
        missingCaseIds,
      });
    }

    const baseLat = baselineReport.caseResults.map((c) => c.durationMs).sort((a, b) => a - b);
    const candLat = candidateReport.caseResults.map((c) => c.durationMs).sort((a, b) => a - b);
    const avg = (xs: readonly number[]) =>
      xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

    const latencyComparison: LatencyComparisonSummary = {
      sampleCount: Math.min(baseLat.length, candLat.length),
      baselineMeanMs: avg(baseLat),
      candidateMeanMs: avg(candLat),
      baselineMedianMs: median(baseLat),
      candidateMedianMs: median(candLat),
      baselineP95Ms: percentileIfSupported(baseLat, 95, 20),
      candidateP95Ms: percentileIfSupported(candLat, 95, 20),
      baselineP99Ms: percentileIfSupported(baseLat, 99, 100),
      candidateP99Ms: percentileIfSupported(candLat, 99, 100),
      baselineErrorRate:
        baselineReport.summary.totalCases > 0
          ? baselineReport.summary.errorCases / baselineReport.summary.totalCases
          : 0,
      candidateErrorRate:
        candidateReport.summary.totalCases > 0
          ? candidateReport.summary.errorCases / candidateReport.summary.totalCases
          : 0,
    };

    const countSecurityFailures = (report: EvaluationRunReport) =>
      report.caseResults.reduce(
        (sum, c) =>
          sum +
          c.metrics.filter(
            (m) => m.category === 'SECURITY' && m.value.status === 'COMPUTED' && m.value.score < 1,
          ).length,
        0,
      );

    const baselineSecurityFailures = countSecurityFailures(baselineReport);
    const candidateSecurityFailures = countSecurityFailures(candidateReport);
    const safetyRegression = candidateSecurityFailures > baselineSecurityFailures;

    let withinConfigVariability: ExperimentComparisonReport['withinConfigVariability'];
    if (params.repeatedBaselineReports && params.repeatedBaselineReports.length >= 2) {
      withinConfigVariability = metricIds.map((metricId) => {
        const means = params
          .repeatedBaselineReports!.map(
            (rep) => rep.metricSummaries.find((s) => s.metricId === metricId)?.mean,
          )
          .filter((v): v is number => v !== null && v !== undefined);
        const mAvg = means.length > 0 ? means.reduce((a, b) => a + b, 0) / means.length : 0;
        const stdDev =
          means.length >= 2
            ? Math.sqrt(means.reduce((a, v) => a + Math.pow(v - mAvg, 2), 0) / (means.length - 1))
            : 0;
        return { metricId, repetitionCount: means.length, stdDevAcrossRuns: stdDev };
      });
    }

    let conclusion: ExperimentComparisonConclusion = 'NO_SIGNIFICANT_CHANGE';
    const limitations: string[] = [];
    if (eligibility.status === 'NOT_COMPARABLE') {
      conclusion = 'NOT_COMPARABLE';
      limitations.push(...eligibility.reasons);
    } else if (safetyRegression || candidateSecurityFailures > 0) {
      conclusion = 'BLOCKED_SAFETY_REGRESSION';
      limitations.push('Critical safety failure detected in candidate experiment.');
    } else {
      const anySigRegression = metricComparisons.some(
        (m) => m.statisticallySignificant && (m.meanDelta ?? 0) < 0,
      );
      const anySigImprovement = metricComparisons.some(
        (m) => m.statisticallySignificant && (m.meanDelta ?? 0) > 0,
      );
      const allSmallSample =
        metricComparisons.length > 0 && metricComparisons.every((m) => m.insufficientSampleSize);

      if (anySigRegression) conclusion = 'CANDIDATE_REGRESSED';
      else if (anySigImprovement) conclusion = 'CANDIDATE_IMPROVED';
      else if (allSmallSample) {
        conclusion = 'INCONCLUSIVE_INSUFFICIENT_SAMPLE';
        limitations.push('Sample size < 5 paired cases; confidence intervals omitted.');
      }
    }

    return {
      reportVersion: '1.0.0',
      baselineExperimentId: baselineManifest.experimentId,
      candidateExperimentId: candidateManifest.experimentId,
      baselineFingerprint: baselineManifest.fingerprints.experimentConfigFingerprint,
      candidateFingerprint: candidateManifest.fingerprints.experimentConfigFingerprint,
      datasetVersion: baselineManifest.datasetVersion,
      eligibility,
      metricComparisons,
      latencyComparison,
      safetyComparison: {
        baselineSecurityFailures,
        candidateSecurityFailures,
        regressionDetected: safetyRegression,
      },
      withinConfigVariability,
      conclusion,
      limitations,
    };
  }
}
