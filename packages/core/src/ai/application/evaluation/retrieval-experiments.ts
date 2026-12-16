import {
  EvaluationRunReport,
  EvaluationRunStatus,
} from '../../domain/evaluation/evaluation-contracts';
import { RETRIEVAL_METRICS_ENGINE_VERSION } from '../../domain/evaluation/deterministic-retrieval-metrics';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';
import {
  RetrievalOnlyEvaluationOrchestrator,
  RetrievalOnlyRunResult,
} from './retrieval-only-orchestrator';

export type ExperimentStrategy = 'SEMANTIC' | 'KEYWORD' | 'HYBRID' | 'HYBRID_RERANKED';
export type ExperimentPurpose =
  'TUNING_OR_EXPLORATION' | 'VALIDATION_SELECTION' | 'FINAL_BENCHMARK';

export interface RetrievalExperimentConfig {
  readonly experimentId: string;
  readonly label: string;
  readonly strategy: ExperimentStrategy;
  readonly topK: number;
  readonly minSimilarity?: number;
  readonly rrfConstant?: number | null;
  readonly rerankerIdentity?: string | null;
  readonly embeddingModel?: string;
}

export interface ExperimentConfigurationSnapshot {
  readonly experimentId: string;
  readonly label: string;
  readonly strategy: ExperimentStrategy;
  readonly searchMode: 'SEMANTIC' | 'KEYWORD' | 'HYBRID';
  readonly rerankerEnabled: boolean;
  readonly rerankerIdentity: string | null;
  readonly rrfConstant: number | null;
  readonly topK: number;
  readonly minSimilarity?: number;
  readonly embeddingModel: string;
}

export interface ExperimentRunSummaryEntry {
  readonly experimentId: string;
  readonly snapshot: ExperimentConfigurationSnapshot;
  readonly runId: string;
  readonly status: EvaluationRunStatus;
  readonly totalDurationMs: number;
  readonly meanCaseDurationMs: number | null;
  readonly caseCounts: {
    readonly total: number;
    readonly passed: number;
    readonly error: number;
  };
  readonly documentMacroMeans: Readonly<Record<string, number | null>>;
  readonly chunkMacroMeans: Readonly<Record<string, number | null>>;
  readonly diagnosticsCounts: {
    readonly zeroRelevantChunkCases: number;
    readonly zeroRelevantDocumentCases: number;
    readonly missingExpectedDocumentsCases: number;
    readonly duplicateRetrievalCases: number;
    readonly incompleteGroundTruthCases: number;
    readonly executionFailures: number;
  };
  readonly byCategoryMeans: Readonly<Record<string, Readonly<Record<string, number | null>>>>;
  readonly byLanguageMeans: Readonly<Record<string, Readonly<Record<string, number | null>>>>;
}

export interface PairwiseExperimentDelta {
  readonly baselineExperimentId: string;
  readonly candidateExperimentId: string;
  readonly metricDeltas: Readonly<Record<string, number | null>>;
  readonly meanLatencyDeltaMs: number | null;
  readonly caseComparisons: {
    readonly metricId: string;
    readonly improvedCaseIds: readonly string[];
    readonly degradedCaseIds: readonly string[];
    readonly unchangedCaseIds: readonly string[];
  };
}

export interface RetrievalExperimentComparisonReport {
  readonly reportVersion: '1.0.0';
  readonly comparisonId: string;
  readonly createdAt: string;
  readonly purpose: ExperimentPurpose;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly datasetContentHash: string;
  readonly corpusSnapshotId: string;
  readonly partition: 'dev' | 'val' | 'test' | 'all';
  readonly kValues: readonly number[];
  readonly metricEngineVersion: string;
  readonly runs: readonly ExperimentRunSummaryEntry[];
  readonly pairwiseDeltas: readonly PairwiseExperimentDelta[];
  readonly tradeOffNotes: readonly string[];
  readonly limitations: readonly string[];
}

export function freezeExperimentSnapshot(
  cfg: RetrievalExperimentConfig,
): ExperimentConfigurationSnapshot {
  const searchMode: 'SEMANTIC' | 'KEYWORD' | 'HYBRID' =
    cfg.strategy === 'HYBRID_RERANKED' ? 'HYBRID' : cfg.strategy;
  const rerankerEnabled = cfg.strategy === 'HYBRID_RERANKED';
  return Object.freeze({
    experimentId: cfg.experimentId,
    label: cfg.label,
    strategy: cfg.strategy,
    searchMode,
    rerankerEnabled,
    rerankerIdentity: rerankerEnabled ? (cfg.rerankerIdentity ?? 'configured-reranker') : null,
    rrfConstant: searchMode === 'HYBRID' ? (cfg.rrfConstant ?? 60) : null,
    topK: cfg.topK,
    minSimilarity: cfg.minSimilarity,
    embeddingModel: cfg.embeddingModel ?? 'bge-m3:latest',
  });
}

function extractMeans(
  summaries: readonly { metricId: string; mean: number | null }[],
): Readonly<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const s of summaries) {
    out[s.metricId] = s.mean;
  }
  return out;
}

function extractCaseMetricScore(
  report: EvaluationRunReport,
  caseId: string,
  metricId: string,
): number | null {
  const c = report.caseResults.find((r) => r.caseId === caseId);
  if (!c) return null;
  const m = c.metrics.find((x) => x.metricId === metricId);
  return m?.value.status === 'COMPUTED' ? m.value.score : null;
}

function summarizeRun(
  snapshot: ExperimentConfigurationSnapshot,
  result: RetrievalOnlyRunResult,
): ExperimentRunSummaryEntry {
  const { report, diagnostics } = result;
  const durations = report.caseResults.map((c) => c.durationMs);
  const meanCaseDurationMs =
    durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : null;

  const byCategoryMeans: Record<string, Readonly<Record<string, number | null>>> = {};
  for (const [cat, slice] of Object.entries(diagnostics.breakdowns.byCategory)) {
    byCategoryMeans[cat] = extractMeans([...slice.documentMacro, ...slice.chunkMacro]);
  }

  const byLanguageMeans: Record<string, Readonly<Record<string, number | null>>> = {};
  for (const [lang, slice] of Object.entries(diagnostics.breakdowns.byLanguage)) {
    byLanguageMeans[lang] = extractMeans([...slice.documentMacro, ...slice.chunkMacro]);
  }

  return {
    experimentId: snapshot.experimentId,
    snapshot,
    runId: report.runId,
    status: report.status,
    totalDurationMs: report.totalDurationMs,
    meanCaseDurationMs,
    caseCounts: {
      total: report.summary.totalCases,
      passed: report.summary.passedCases,
      error: report.summary.errorCases,
    },
    documentMacroMeans: extractMeans(diagnostics.overall.documentMacro),
    chunkMacroMeans: extractMeans(diagnostics.overall.chunkMacro),
    diagnosticsCounts: {
      zeroRelevantChunkCases: diagnostics.diagnostics.zeroRelevantChunkCases.length,
      zeroRelevantDocumentCases: diagnostics.diagnostics.zeroRelevantDocumentCases.length,
      missingExpectedDocumentsCases: diagnostics.diagnostics.missingExpectedDocuments.length,
      duplicateRetrievalCases: diagnostics.diagnostics.duplicateRetrievalCases.length,
      incompleteGroundTruthCases: diagnostics.diagnostics.incompleteGroundTruthCases.length,
      executionFailures: diagnostics.diagnostics.executionFailures.length,
    },
    byCategoryMeans,
    byLanguageMeans,
  };
}

export function compareRetrievalExperiments(params: {
  readonly comparisonId: string;
  readonly purpose: ExperimentPurpose;
  readonly partition: 'dev' | 'val' | 'test' | 'all';
  readonly kValues: readonly number[];
  readonly results: readonly {
    readonly snapshot: ExperimentConfigurationSnapshot;
    readonly runResult: RetrievalOnlyRunResult;
  }[];
}): RetrievalExperimentComparisonReport {
  if (params.results.length === 0) {
    throw new Error('At least one experiment run is required for comparison.');
  }

  const first = params.results[0]!.runResult;
  const baseVersion = first.report.reproducibility.datasetVersion;
  const baseHash = first.report.reproducibility.datasetContentHash;
  const baseSnapshotId = first.diagnostics.corpusSnapshotId;

  for (const entry of params.results) {
    if (
      entry.runResult.report.reproducibility.datasetVersion !== baseVersion ||
      entry.runResult.report.reproducibility.datasetContentHash !== baseHash ||
      entry.runResult.diagnostics.corpusSnapshotId !== baseSnapshotId
    ) {
      throw new Error(
        `Controlled comparison violated: experiment '${entry.snapshot.experimentId}' ran against a different dataset/corpus snapshot.`,
      );
    }
  }

  const summaries = params.results.map((r) => summarizeRun(r.snapshot, r.runResult));
  const baseline = summaries[0]!;
  const baselineReport = params.results[0]!.runResult.report;
  const primaryK = params.kValues[0] ?? baseline.snapshot.topK;
  const primaryMetricId = `chunk_ndcg_at_${primaryK}`;

  const pairwiseDeltas: PairwiseExperimentDelta[] = [];
  const tradeOffNotes: string[] = [];

  for (let i = 1; i < summaries.length; i++) {
    const cand = summaries[i]!;
    const candReport = params.results[i]!.runResult.report;
    const metricDeltas: Record<string, number | null> = {};

    const baseAll = { ...baseline.documentMacroMeans, ...baseline.chunkMacroMeans };
    const candAll = { ...cand.documentMacroMeans, ...cand.chunkMacroMeans };

    for (const metricId of new Set([...Object.keys(baseAll), ...Object.keys(candAll)])) {
      const bVal = baseAll[metricId] ?? null;
      const cVal = candAll[metricId] ?? null;
      metricDeltas[metricId] = bVal !== null && cVal !== null ? cVal - bVal : null;
    }

    const improvedCaseIds: string[] = [];
    const degradedCaseIds: string[] = [];
    const unchangedCaseIds: string[] = [];

    for (const cRes of baselineReport.caseResults) {
      const bScore = extractCaseMetricScore(baselineReport, cRes.caseId, primaryMetricId);
      const cScore = extractCaseMetricScore(candReport, cRes.caseId, primaryMetricId);
      if (bScore === null || cScore === null) continue;
      if (cScore > bScore + 1e-9) improvedCaseIds.push(cRes.caseId);
      else if (cScore < bScore - 1e-9) degradedCaseIds.push(cRes.caseId);
      else unchangedCaseIds.push(cRes.caseId);
    }

    const meanLatencyDeltaMs =
      baseline.meanCaseDurationMs !== null && cand.meanCaseDurationMs !== null
        ? cand.meanCaseDurationMs - baseline.meanCaseDurationMs
        : null;

    pairwiseDeltas.push({
      baselineExperimentId: baseline.experimentId,
      candidateExperimentId: cand.experimentId,
      metricDeltas,
      meanLatencyDeltaMs,
      caseComparisons: {
        metricId: primaryMetricId,
        improvedCaseIds,
        degradedCaseIds,
        unchangedCaseIds,
      },
    });

    const recallDelta = metricDeltas[`chunk_recall_at_${primaryK}`] ?? null;
    const precDelta = metricDeltas[`chunk_precision_at_${primaryK}`] ?? null;
    if (recallDelta !== null && precDelta !== null && recallDelta > 0 && precDelta < 0) {
      tradeOffNotes.push(
        `${cand.experimentId} vs ${baseline.experimentId}: chunk Recall@${primaryK} improved (+${recallDelta.toFixed(4)}) while Precision@${primaryK} decreased (${precDelta.toFixed(4)}).`,
      );
    }
    if (meanLatencyDeltaMs !== null && meanLatencyDeltaMs > 0) {
      tradeOffNotes.push(
        `${cand.experimentId} vs ${baseline.experimentId}: mean latency increased by +${meanLatencyDeltaMs.toFixed(2)} ms.`,
      );
    }
  }

  return {
    reportVersion: '1.0.0',
    comparisonId: params.comparisonId,
    createdAt: new Date().toISOString(),
    purpose: params.purpose,
    datasetId: first.report.reproducibility.datasetId,
    datasetVersion: baseVersion,
    datasetContentHash: baseHash,
    corpusSnapshotId: baseSnapshotId,
    partition: params.partition,
    kValues: params.kValues,
    metricEngineVersion: RETRIEVAL_METRICS_ENGINE_VERSION,
    runs: summaries,
    pairwiseDeltas,
    tradeOffNotes,
    limitations: [
      'ISemanticSearchUseCase does not currently expose pre-rerank vs post-rerank scores separately on RetrievalResult; run HYBRID and HYBRID_RERANKED as separate experiments to compare.',
    ],
  };
}

export function formatExperimentComparisonMarkdown(
  report: RetrievalExperimentComparisonReport,
): string {
  const lines = [
    `# Retrieval Configuration Experiment Comparison — ${report.comparisonId}`,
    '',
    `- **Dataset:** \`${report.datasetId}\` v\`${report.datasetVersion}\` (partition: \`${report.partition}\`, purpose: \`${report.purpose}\`)`,
    `- **Corpus Snapshot:** \`${report.corpusSnapshotId}\``,
    '',
    '## Experiment Summary',
    '',
    '| Experiment | Strategy | Top-K | Status | Passed/Total | Mean Latency (ms) |',
    '|---|---|---:|---|---:|---:|',
  ];

  for (const r of report.runs) {
    lines.push(
      `| \`${r.experimentId}\` | \`${r.snapshot.strategy}\` | ${r.snapshot.topK} | \`${r.status}\` | ${r.caseCounts.passed}/${r.caseCounts.total} | ${r.meanCaseDurationMs !== null ? r.meanCaseDurationMs.toFixed(2) : 'N/A'} |`,
    );
  }

  if (report.tradeOffNotes.length > 0) {
    lines.push('', '## Observed Trade-Offs', '');
    for (const note of report.tradeOffNotes) {
      lines.push(`- ${note}`);
    }
  }

  return lines.join('\n');
}

/**
 * Executes controlled retrieval configuration experiments using RetrievalOnlyEvaluationOrchestrator,
 * enforcing held-out partition governance and independent configuration snapshots.
 */
export class RetrievalExperimentRunner {
  constructor(private readonly orchestrator: RetrievalOnlyEvaluationOrchestrator) {}

  public async runComparison(params: {
    readonly comparisonId: string;
    readonly purpose: ExperimentPurpose;
    readonly datasetId: string;
    readonly datasetVersion?: string;
    readonly partition: 'dev' | 'val' | 'test' | 'all';
    readonly kValues: readonly number[];
    readonly authContext: RetrievalAuthContext;
    readonly allowDraftCases?: boolean;
    readonly selectedCaseIds?: readonly string[];
    readonly maxCases?: number;
    readonly concurrency?: number;
    readonly expectedTotalCases?: number;
    readonly expectedCategoryCounts?: Readonly<Record<string, number>>;
    readonly experiments: readonly RetrievalExperimentConfig[];
    readonly signal?: AbortSignal;
  }): Promise<RetrievalExperimentComparisonReport> {
    if (
      (params.partition === 'test' || params.partition === 'all') &&
      params.purpose === 'TUNING_OR_EXPLORATION'
    ) {
      throw new Error(
        `Held-out partition '${params.partition}' cannot be used for TUNING_OR_EXPLORATION experiments.`,
      );
    }

    const seenIds = new Set<string>();
    const results: Array<{
      snapshot: ExperimentConfigurationSnapshot;
      runResult: RetrievalOnlyRunResult;
    }> = [];

    for (const exp of params.experiments) {
      if (seenIds.has(exp.experimentId)) {
        throw new Error(`Duplicate experimentId '${exp.experimentId}' in comparison.`);
      }
      seenIds.add(exp.experimentId);

      const snapshot = freezeExperimentSnapshot(exp);
      const runId = `${params.comparisonId}__${exp.experimentId}`;

      const runResult = await this.orchestrator.executeRetrievalOnlyRun(
        {
          runId,
          mode: 'RETRIEVAL_ONLY',
          datasetId: params.datasetId,
          datasetVersion: params.datasetVersion,
          selectedCaseIds: params.selectedCaseIds,
          config: {
            searchMode: snapshot.searchMode,
            topK: snapshot.topK,
            minSimilarity: snapshot.minSimilarity,
            rerankerEnabled: snapshot.rerankerEnabled,
            allowDraftCases: params.allowDraftCases,
          },
        },
        {
          authContext: params.authContext,
          partition: params.partition,
          kValues: params.kValues,
          concurrency: params.concurrency ?? 1,
          maxCases: params.maxCases,
          embeddingModel: snapshot.embeddingModel,
          expectedTotalCases: params.expectedTotalCases,
          expectedCategoryCounts: params.expectedCategoryCounts as Record<
            | 'business_policies'
            | 'gym_operations'
            | 'kinesiology_procedures'
            | 'scheduling_procedures'
            | 'sales_inventory'
            | 'technical_docs'
            | 'unanswerable',
            number
          >,
        },
        params.signal,
      );

      results.push({ snapshot, runResult });
    }

    return compareRetrievalExperiments({
      comparisonId: params.comparisonId,
      purpose: params.purpose,
      partition: params.partition,
      kValues: params.kValues,
      results,
    });
  }
}
