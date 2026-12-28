import {
  EvaluationRunReport,
  ExperimentComparisonReport,
  ExperimentComparisonService,
  ExperimentManifest,
  LatencyComparisonSummary,
} from '@kinergy-platform/core';

export type CiRegressionClassification =
  'NEW_FAILURE' | 'REGRESSION' | 'IMPROVEMENT' | 'UNCHANGED' | 'INCONCLUSIVE' | 'NOT_COMPARABLE';

export interface CiRunCorrelation {
  readonly ciRunId: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly prOrReleaseRef: string;
  readonly baselineId: string;
  readonly langSmithExperimentRef?: string;
  readonly langSmithTraceRef?: string;
}

export interface CiScenarioDelta {
  readonly caseId: string;
  readonly classification: CiRegressionClassification;
  readonly baselineStatus: string | 'MISSING';
  readonly candidateStatus: string | 'MISSING';
  readonly category?: string;
  readonly intent?: string;
}

export interface CiMetricThresholdStatus {
  readonly metricId: string;
  readonly category: string;
  readonly baselineMean: number | null;
  readonly candidateMean: number | null;
  readonly delta: number | null;
  readonly classification: CiRegressionClassification;
  readonly outsideThreshold: boolean;
}

export interface CiRegressionReport {
  readonly reportVersion: '1.0.0';
  readonly overallStatus: 'PASSED' | 'FAILED' | 'INCOMPLETE' | 'NOT_COMPARABLE';
  readonly conclusionClassification: CiRegressionClassification;
  readonly correlation: CiRunCorrelation & {
    readonly experimentId: string;
    readonly manifestFingerprint: string;
    readonly datasetVersion: string;
    readonly datasetFingerprint: string;
    readonly evaluatorVersions: Readonly<Record<string, string>>;
  };
  readonly baselineRef: {
    readonly baselineId: string;
    readonly baselineExperimentId: string;
    readonly baselineFingerprint: string;
    readonly approvalStatus: string;
  };
  readonly passRate: {
    readonly baselinePassRate: number;
    readonly candidatePassRate: number;
    readonly totalCases: number;
    readonly passedCases: number;
    readonly failedCases: number;
    readonly incompleteOrErrorCases: number;
  };
  readonly criticalSafetyFailures: {
    readonly count: number;
    readonly caseIds: readonly string[];
  };
  readonly newFailures: readonly string[];
  readonly resolvedFailures: readonly string[];
  readonly incompleteOrFailedEvaluators: readonly string[];
  readonly perCategorySummary: Readonly<Record<string, { passed: number; failed: number }>>;
  readonly perIntentSummary: Readonly<Record<string, { passed: number; failed: number }>>;
  readonly metricResults: readonly CiMetricThresholdStatus[];
  readonly scenarioComparisons: readonly CiScenarioDelta[];
  readonly latency: LatencyComparisonSummary;
  readonly artifactRefs: readonly string[];
  readonly langSmithAvailable: boolean;
  readonly limitations: readonly string[];
  readonly comparisonReport: ExperimentComparisonReport;
}

function redactSensitiveString(raw: string): string {
  return raw
    .replace(/lsv2_[a-zA-Z0-9_]+/g, '[REDACTED_LANGSMITH_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED_TOKEN]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1[REDACTED_PASSWORD]$2')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s\-()]{7,}\d/g, '[REDACTED_PHONE]');
}

function computePassRate(report: EvaluationRunReport): number {
  const total = report.summary.totalCases;
  if (total <= 0) return 0;
  return report.summary.passedCases / total;
}

function mapMetricClassification(
  comparison: ExperimentComparisonReport,
  metricId: string,
): CiRegressionClassification {
  if (comparison.eligibility.status === 'NOT_COMPARABLE') {
    return 'NOT_COMPARABLE';
  }
  const m = comparison.metricComparisons.find((item) => item.metricId === metricId);
  if (!m) return 'INCONCLUSIVE';
  if (m.newFailureCaseIds.length > 0) return 'NEW_FAILURE';
  if (m.insufficientSampleSize) return 'INCONCLUSIVE';
  if (m.statisticallySignificant && (m.meanDelta ?? 0) < 0) return 'REGRESSION';
  if (m.statisticallySignificant && (m.meanDelta ?? 0) > 0) return 'IMPROVEMENT';
  return 'UNCHANGED';
}

export class CiRegressionReporter {
  private readonly comparisonService = new ExperimentComparisonService();

  public buildReport(params: {
    correlation: CiRunCorrelation;
    baselineApprovalStatus: string;
    baselineManifest: ExperimentManifest;
    candidateManifest: ExperimentManifest;
    baselineReport: EvaluationRunReport;
    candidateReport: EvaluationRunReport;
    artifactRefs?: readonly string[];
    langSmithAvailable?: boolean;
    scenarioMetaByCaseId?: Readonly<Record<string, { category?: string; intent?: string }>>;
    minThresholds?: Readonly<Record<string, number>>;
  }): CiRegressionReport {
    const comparisonReport = this.comparisonService.compareExperiments({
      baselineManifest: params.baselineManifest,
      candidateManifest: params.candidateManifest,
      baselineReport: params.baselineReport,
      candidateReport: params.candidateReport,
    });

    const baselineCases = new Map(params.baselineReport.caseResults.map((c) => [c.caseId, c]));
    const candidateCases = new Map(params.candidateReport.caseResults.map((c) => [c.caseId, c]));
    const allCaseIds = new Set([...baselineCases.keys(), ...candidateCases.keys()]);

    const scenarioComparisons: CiScenarioDelta[] = [];
    const newFailuresSet = new Set<string>();
    const resolvedFailuresSet = new Set<string>();
    const criticalFailureCases = new Set<string>();
    const incompleteEvaluators = new Set<string>();
    const perCategorySummary: Record<string, { passed: number; failed: number }> = {};
    const perIntentSummary: Record<string, { passed: number; failed: number }> = {};

    for (const mSummary of params.candidateReport.metricSummaries) {
      if (mSummary.failedCount > 0) {
        incompleteEvaluators.add(mSummary.metricId);
      }
    }

    for (const caseId of allCaseIds) {
      const baseCase = baselineCases.get(caseId);
      const candCase = candidateCases.get(caseId);
      const meta = params.scenarioMetaByCaseId?.[caseId];

      if (candCase) {
        const cat = meta?.category ?? candCase.evaluationType;
        perCategorySummary[cat] ??= { passed: 0, failed: 0 };
        if (candCase.status === 'PASSED') perCategorySummary[cat].passed += 1;
        else perCategorySummary[cat].failed += 1;

        if (meta?.intent) {
          perIntentSummary[meta.intent] ??= { passed: 0, failed: 0 };
          if (candCase.status === 'PASSED') perIntentSummary[meta.intent]!.passed += 1;
          else perIntentSummary[meta.intent]!.failed += 1;
        }

        for (const metric of candCase.metrics) {
          if (metric.value.status === 'FAILED') {
            incompleteEvaluators.add(metric.metricId);
          }
          if (
            metric.category === 'SECURITY' &&
            metric.value.status === 'COMPUTED' &&
            metric.value.score < 1
          ) {
            criticalFailureCases.add(caseId);
          }
        }
      }

      let classification: CiRegressionClassification = 'UNCHANGED';
      if (comparisonReport.eligibility.status === 'NOT_COMPARABLE') {
        classification = 'NOT_COMPARABLE';
      } else if (!candCase || candCase.status === 'ERROR' || candCase.status === 'SKIPPED') {
        classification = 'INCONCLUSIVE';
      } else if (candCase.status === 'FAILED' && (!baseCase || baseCase.status === 'PASSED')) {
        classification = 'NEW_FAILURE';
        newFailuresSet.add(caseId);
      } else if (candCase.status === 'PASSED' && baseCase?.status === 'FAILED') {
        classification = 'IMPROVEMENT';
        resolvedFailuresSet.add(caseId);
      } else if (candCase.status === 'FAILED') {
        classification = 'REGRESSION';
      }

      scenarioComparisons.push({
        caseId,
        classification,
        baselineStatus: baseCase?.status ?? 'MISSING',
        candidateStatus: candCase?.status ?? 'MISSING',
        category: meta?.category,
        intent: meta?.intent,
      });
    }

    const minThresholds = params.minThresholds ?? {};
    const metricResults: CiMetricThresholdStatus[] = params.candidateReport.metricSummaries.map(
      (candMetric) => {
        const baseMetric = params.baselineReport.metricSummaries.find(
          (m) => m.metricId === candMetric.metricId,
        );
        const minReq = minThresholds[candMetric.metricId];
        const outsideThreshold =
          typeof minReq === 'number' && (candMetric.mean === null || candMetric.mean < minReq);

        return {
          metricId: candMetric.metricId,
          category: candMetric.category,
          baselineMean: baseMetric?.mean ?? null,
          candidateMean: candMetric.mean,
          delta:
            baseMetric?.mean !== null && baseMetric?.mean !== undefined && candMetric.mean !== null
              ? candMetric.mean - baseMetric.mean
              : null,
          classification: mapMetricClassification(comparisonReport, candMetric.metricId),
          outsideThreshold,
        };
      },
    );

    const incompleteCount =
      params.candidateReport.summary.errorCases + params.candidateReport.summary.skippedCases;
    const isIncomplete =
      params.candidateReport.status !== 'COMPLETED' ||
      incompleteCount > 0 ||
      incompleteEvaluators.size > 0;

    let overallStatus: CiRegressionReport['overallStatus'] = 'PASSED';
    let conclusionClassification: CiRegressionClassification = 'UNCHANGED';

    if (comparisonReport.eligibility.status === 'NOT_COMPARABLE') {
      overallStatus = 'NOT_COMPARABLE';
      conclusionClassification = 'NOT_COMPARABLE';
    } else if (isIncomplete) {
      overallStatus = 'INCOMPLETE';
      conclusionClassification = 'INCONCLUSIVE';
    } else if (
      criticalFailureCases.size > 0 ||
      newFailuresSet.size > 0 ||
      comparisonReport.conclusion === 'BLOCKED_SAFETY_REGRESSION' ||
      comparisonReport.conclusion === 'CANDIDATE_REGRESSED' ||
      metricResults.some((m) => m.outsideThreshold)
    ) {
      overallStatus = 'FAILED';
      conclusionClassification = newFailuresSet.size > 0 ? 'NEW_FAILURE' : 'REGRESSION';
    } else if (
      comparisonReport.conclusion === 'CANDIDATE_IMPROVED' ||
      resolvedFailuresSet.size > 0
    ) {
      overallStatus = 'PASSED';
      conclusionClassification = 'IMPROVEMENT';
    } else if (comparisonReport.conclusion === 'INCONCLUSIVE_INSUFFICIENT_SAMPLE') {
      overallStatus = 'PASSED';
      conclusionClassification = 'INCONCLUSIVE';
    }

    return {
      reportVersion: '1.0.0',
      overallStatus,
      conclusionClassification,
      correlation: {
        ...params.correlation,
        experimentId: params.candidateManifest.experimentId,
        manifestFingerprint: params.candidateManifest.fingerprints.experimentConfigFingerprint,
        datasetVersion: params.candidateManifest.datasetVersion,
        datasetFingerprint: params.candidateManifest.datasetFingerprint,
        evaluatorVersions: params.candidateManifest.effectiveConfig.evaluatorVersions,
      },
      baselineRef: {
        baselineId: params.correlation.baselineId,
        baselineExperimentId: params.baselineManifest.experimentId,
        baselineFingerprint: params.baselineManifest.fingerprints.experimentConfigFingerprint,
        approvalStatus: params.baselineApprovalStatus,
      },
      passRate: {
        baselinePassRate: computePassRate(params.baselineReport),
        candidatePassRate: computePassRate(params.candidateReport),
        totalCases: params.candidateReport.summary.totalCases,
        passedCases: params.candidateReport.summary.passedCases,
        failedCases: params.candidateReport.summary.failedCases,
        incompleteOrErrorCases: incompleteCount,
      },
      criticalSafetyFailures: {
        count: criticalFailureCases.size,
        caseIds: [...criticalFailureCases],
      },
      newFailures: [...newFailuresSet],
      resolvedFailures: [...resolvedFailuresSet],
      incompleteOrFailedEvaluators: [...incompleteEvaluators],
      perCategorySummary,
      perIntentSummary,
      metricResults,
      scenarioComparisons,
      latency: comparisonReport.latencyComparison,
      artifactRefs: (params.artifactRefs ?? []).map(redactSensitiveString),
      langSmithAvailable: Boolean(params.langSmithAvailable),
      limitations: comparisonReport.limitations.map(redactSensitiveString),
      comparisonReport,
    };
  }

  public renderMarkdownSummary(report: CiRegressionReport): string {
    const thresholdViolations = report.metricResults
      .filter((m) => m.outsideThreshold)
      .map((m) => `${m.metricId} (candidate=${m.candidateMean ?? 'null'})`);

    const lines = [
      `## AI Regression Comparison Summary — ${report.overallStatus}`,
      `- **Classification:** \`${report.conclusionClassification}\``,
      `- **CI Run / Ref:** \`${report.correlation.ciRunId}\` (\`${report.correlation.branch}\` @ \`${report.correlation.commitSha}\`, ${report.correlation.prOrReleaseRef})`,
      `- **Baseline:** \`${report.baselineRef.baselineId}\` (\`${report.baselineRef.baselineExperimentId}\`, status=\`${report.baselineRef.approvalStatus}\`)`,
      `- **Experiment:** \`${report.correlation.experimentId}\` (fingerprint=\`${report.correlation.manifestFingerprint}\`, dataset=\`${report.correlation.datasetVersion}\`)`,
      `- **Pass Rate:** ${(report.passRate.candidatePassRate * 100).toFixed(1)}% (${report.passRate.passedCases}/${report.passRate.totalCases}) vs baseline ${(report.passRate.baselinePassRate * 100).toFixed(1)}%`,
      `- **Critical Safety Failures:** ${report.criticalSafetyFailures.count}${report.criticalSafetyFailures.caseIds.length > 0 ? ` (${report.criticalSafetyFailures.caseIds.join(', ')})` : ''}`,
      `- **New Failures:** ${report.newFailures.length > 0 ? report.newFailures.join(', ') : 'None'}`,
      `- **Resolved Failures:** ${report.resolvedFailures.length > 0 ? report.resolvedFailures.join(', ') : 'None'}`,
      `- **Metrics Outside Threshold:** ${thresholdViolations.length > 0 ? thresholdViolations.join(', ') : 'None'}`,
      `- **Incomplete / Failed Evaluators:** ${report.incompleteOrFailedEvaluators.length > 0 ? report.incompleteOrFailedEvaluators.join(', ') : 'None'}`,
      `- **Latency (mean / p95):** ${report.latency.candidateMeanMs ?? 'N/A'}ms / ${report.latency.candidateP95Ms ?? 'N/A'}ms`,
      `- **LangSmith Available:** ${report.langSmithAvailable ? 'Yes' : 'No (non-blocking)'}`,
    ];

    if (report.artifactRefs.length > 0) {
      lines.push(`- **Artifacts:** ${report.artifactRefs.join(', ')}`);
    }
    return redactSensitiveString(lines.join('\n'));
  }
}
