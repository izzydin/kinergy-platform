import {
  aggregateRetrievalMetrics,
  RETRIEVAL_METRICS_ENGINE_VERSION,
} from './deterministic-retrieval-metrics';
import {
  AggregatedMetricSummary,
  CaseMetricResult,
  EvaluationRunConfig,
} from './evaluation-contracts';

export interface RetrievalDiagnosticThresholds {
  readonly cutoffK: number;
  readonly binaryRelevanceThreshold?: 1 | 2 | 3;
  readonly lowRankWarningThreshold?: number;
  readonly weakSliceMeanThreshold?: number;
}

export interface RetrievalCaseDiagnosticInput {
  readonly caseId: string;
  readonly category: string;
  readonly language: 'es' | 'en';
  readonly partition: 'dev' | 'val' | 'test';
  readonly questionStructure: string;
  readonly retrievalChallenge: string;
  readonly answerability: 'answerable' | 'partially_answerable' | 'unanswerable';
  readonly retrievalConfig: EvaluationRunConfig;
  readonly retrievalDurationMs: number;
  readonly rawChunkIds: readonly string[];
  readonly rawDocumentIds: readonly string[];
  readonly relevantDocumentIds: readonly string[];
  readonly relevantChunkIds: readonly string[];
  readonly documentMetrics: readonly CaseMetricResult[];
  readonly chunkMetrics: readonly CaseMetricResult[];
  readonly incompleteGroundTruthReason?: string;
  readonly executionFailureReason?: string;
}

export interface RetrievalCaseEvaluationRecord {
  readonly caseId: string;
  readonly category: string;
  readonly language: 'es' | 'en';
  readonly partition: 'dev' | 'val' | 'test';
  readonly questionStructure: string;
  readonly retrievalChallenge: string;
  readonly answerability: 'answerable' | 'partially_answerable' | 'unanswerable';
  readonly retrievalConfig: EvaluationRunConfig;
  readonly documentMetrics: readonly CaseMetricResult[];
  readonly chunkMetrics: readonly CaseMetricResult[];
  readonly retrievedChunkCount: number;
  readonly retrievedDocumentCount: number;
  readonly relevantDocumentCount: number;
  readonly relevantChunkCount: number;
  readonly retrievalDurationMs: number;
  readonly status: 'EVALUATED' | 'EXCLUDED_INCOMPLETE_GT' | 'EXCLUDED_NO_RELEVANT_GT' | 'FAILED';
  readonly exclusionOrFailureReason?: string;
  readonly rawChunkIds: readonly string[];
  readonly rawDocumentIds: readonly string[];
  readonly duplicateChunkCount: number;
  readonly duplicateChunkIds: readonly string[];
  readonly missingExpectedDocumentIds: readonly string[];
  readonly lowRankedRelevantDocuments: readonly {
    readonly documentId: string;
    readonly rank: number;
    readonly cutoffK: number;
  }[];
  readonly multiDocumentPartialMiss: boolean;
}

export interface MicroPooledPrecisionRecall {
  readonly level: 'document' | 'chunk';
  readonly cutoffK: number;
  readonly eligibleCaseCount: number;
  readonly pooledHitsInTopK: number;
  readonly pooledReturnedDenominator: number;
  readonly pooledRelevantDenominator: number;
  readonly microPrecisionAtK: number | null;
  readonly microRecallAtK: number | null;
}

export interface SliceCounts {
  readonly total: number;
  readonly evaluated: number;
  readonly excludedIncompleteGt: number;
  readonly excludedNoRelevantGt: number;
  readonly failed: number;
}

export interface RetrievalSliceAggregate {
  readonly sliceKey: string;
  readonly counts: SliceCounts;
  readonly documentMacro: readonly AggregatedMetricSummary[];
  readonly chunkMacro: readonly AggregatedMetricSummary[];
  readonly documentMicro: MicroPooledPrecisionRecall;
  readonly chunkMicro: MicroPooledPrecisionRecall;
}

export interface RetrievalDiagnosticReport {
  readonly reportVersion: '1.0.0';
  readonly runId: string;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly datasetContentHash: string;
  readonly corpusSnapshotId: string;
  readonly retrievalConfig: EvaluationRunConfig;
  readonly evaluatedAt: string;
  readonly metricEngineVersion: string;
  readonly thresholds: RetrievalDiagnosticThresholds;
  readonly overall: RetrievalSliceAggregate;
  readonly breakdowns: {
    readonly byCategory: Readonly<Record<string, RetrievalSliceAggregate>>;
    readonly byLanguage: Readonly<Record<string, RetrievalSliceAggregate>>;
    readonly byPartition: Readonly<Record<string, RetrievalSliceAggregate>>;
    readonly byQuestionStructure: Readonly<Record<string, RetrievalSliceAggregate>>;
    readonly byRetrievalChallenge: Readonly<Record<string, RetrievalSliceAggregate>>;
    readonly byAnswerability: Readonly<Record<string, RetrievalSliceAggregate>>;
  };
  readonly diagnostics: {
    readonly zeroRelevantChunkCases: readonly string[];
    readonly zeroRelevantDocumentCases: readonly string[];
    readonly missingExpectedDocuments: readonly {
      readonly caseId: string;
      readonly missingDocumentIds: readonly string[];
    }[];
    readonly lowRankedRelevantDocuments: readonly {
      readonly caseId: string;
      readonly documentId: string;
      readonly rank: number;
      readonly cutoffK: number;
    }[];
    readonly duplicateRetrievalCases: readonly {
      readonly caseId: string;
      readonly duplicateChunkIds: readonly string[];
      readonly duplicateCount: number;
    }[];
    readonly multiDocumentFailures: readonly {
      readonly caseId: string;
      readonly foundCount: number;
      readonly expectedCount: number;
      readonly missingDocumentIds: readonly string[];
    }[];
    readonly weakCategoryWarnings: readonly {
      readonly category: string;
      readonly metricId: string;
      readonly mean: number;
      readonly threshold: number;
    }[];
    readonly languageDisparityWarnings: readonly {
      readonly metricId: string;
      readonly esMean: number | null;
      readonly enMean: number | null;
      readonly delta: number | null;
    }[];
    readonly incompleteGroundTruthCases: readonly {
      readonly caseId: string;
      readonly reason: string;
    }[];
    readonly executionFailures: readonly {
      readonly caseId: string;
      readonly reason: string;
    }[];
  };
  readonly caseResults: readonly RetrievalCaseEvaluationRecord[];
  readonly limitations: readonly string[];
}

function deduplicateFirstOccurrence(ids: readonly string[]): {
  unique: readonly string[];
  duplicateIds: readonly string[];
  duplicateCount: number;
} {
  const seen = new Set<string>();
  const unique: string[] = [];
  const dupSet = new Set<string>();
  let duplicateCount = 0;

  for (const id of ids) {
    if (seen.has(id)) {
      duplicateCount++;
      dupSet.add(id);
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return { unique, duplicateIds: [...dupSet], duplicateCount };
}

function computeMicroPooled(
  records: readonly InternalCaseRecord[],
  level: 'document' | 'chunk',
  cutoffK: number,
): MicroPooledPrecisionRecall {
  let eligibleCaseCount = 0;
  let pooledHitsInTopK = 0;
  let pooledRelevantDenominator = 0;

  for (const rec of records) {
    if (rec.status !== 'EVALUATED') continue;
    const relevantIds =
      level === 'document' ? rec.relevantDocumentIdsSafe : rec.relevantChunkIdsSafe;
    if (relevantIds.length === 0) continue;

    // Skip if this level had incomplete ground truth (e.g., Tier 2 chunks unseeded)
    const metrics = level === 'document' ? rec.documentMetrics : rec.chunkMetrics;
    const hasComputed = metrics.some((m) => m.value.status === 'COMPUTED');
    if (!hasComputed) continue;

    eligibleCaseCount++;
    const rawIds = level === 'document' ? rec.rawDocumentIds : rec.rawChunkIds;
    const { unique } = deduplicateFirstOccurrence(rawIds);
    const topK = new Set(unique.slice(0, cutoffK));

    for (const relId of new Set(relevantIds)) {
      if (topK.has(relId)) {
        pooledHitsInTopK++;
      }
    }
    pooledRelevantDenominator += new Set(relevantIds).size;
  }

  const pooledReturnedDenominator = eligibleCaseCount * cutoffK;
  return {
    level,
    cutoffK,
    eligibleCaseCount,
    pooledHitsInTopK,
    pooledReturnedDenominator,
    pooledRelevantDenominator,
    microPrecisionAtK:
      pooledReturnedDenominator > 0 ? pooledHitsInTopK / pooledReturnedDenominator : null,
    microRecallAtK:
      pooledRelevantDenominator > 0 ? pooledHitsInTopK / pooledRelevantDenominator : null,
  };
}

// Internal augmented record carrying relevant IDs for micro-pooling without polluting public JSON if stripped
interface InternalCaseRecord extends RetrievalCaseEvaluationRecord {
  readonly relevantDocumentIdsSafe: readonly string[];
  readonly relevantChunkIdsSafe: readonly string[];
}

function aggregateSlice(
  sliceKey: string,
  records: readonly InternalCaseRecord[],
  cutoffK: number,
): RetrievalSliceAggregate {
  const counts: SliceCounts = {
    total: records.length,
    evaluated: records.filter((r) => r.status === 'EVALUATED').length,
    excludedIncompleteGt: records.filter((r) => r.status === 'EXCLUDED_INCOMPLETE_GT').length,
    excludedNoRelevantGt: records.filter((r) => r.status === 'EXCLUDED_NO_RELEVANT_GT').length,
    failed: records.filter((r) => r.status === 'FAILED').length,
  };

  const docMetrics = records.flatMap((r) => r.documentMetrics);
  const chunkMetrics = records.flatMap((r) => r.chunkMetrics);

  return {
    sliceKey,
    counts,
    documentMacro: aggregateRetrievalMetrics(docMetrics),
    chunkMacro: aggregateRetrievalMetrics(chunkMetrics),
    documentMicro: computeMicroPooled(records, 'document', cutoffK),
    chunkMicro: computeMicroPooled(records, 'chunk', cutoffK),
  };
}

function groupByKey(
  records: readonly InternalCaseRecord[],
  keyFn: (r: InternalCaseRecord) => string,
  cutoffK: number,
): Readonly<Record<string, RetrievalSliceAggregate>> {
  const groups = new Map<string, InternalCaseRecord[]>();
  for (const r of records) {
    const key = keyFn(r);
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const out: Record<string, RetrievalSliceAggregate> = {};
  for (const [k, list] of groups.entries()) {
    out[k] = aggregateSlice(k, list, cutoffK);
  }
  return out;
}

/**
 * Builds deterministic per-case records, macro/micro slice aggregates,
 * and retrieval diagnostic findings without mutating raw retrieval outputs.
 */
export function buildRetrievalDiagnosticReport(params: {
  readonly runId: string;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly datasetContentHash: string;
  readonly corpusSnapshotId: string;
  readonly retrievalConfig: EvaluationRunConfig;
  readonly evaluatedAt: string;
  readonly thresholds: RetrievalDiagnosticThresholds;
  readonly cases: readonly RetrievalCaseDiagnosticInput[];
  readonly limitations?: readonly string[];
}): RetrievalDiagnosticReport {
  const cutoffK = params.thresholds.cutoffK;
  const lowRankThreshold = params.thresholds.lowRankWarningThreshold ?? cutoffK;
  const weakSliceThreshold = params.thresholds.weakSliceMeanThreshold ?? 0.5;

  const internalRecords: InternalCaseRecord[] = [];
  const zeroRelevantChunkCases: string[] = [];
  const zeroRelevantDocumentCases: string[] = [];
  const missingExpectedDocuments: Array<{ caseId: string; missingDocumentIds: readonly string[] }> =
    [];
  const lowRankedRelevantDocuments: Array<{
    caseId: string;
    documentId: string;
    rank: number;
    cutoffK: number;
  }> = [];
  const duplicateRetrievalCases: Array<{
    caseId: string;
    duplicateChunkIds: readonly string[];
    duplicateCount: number;
  }> = [];
  const multiDocumentFailures: Array<{
    caseId: string;
    foundCount: number;
    expectedCount: number;
    missingDocumentIds: readonly string[];
  }> = [];
  const incompleteGroundTruthCases: Array<{ caseId: string; reason: string }> = [];
  const executionFailures: Array<{ caseId: string; reason: string }> = [];

  for (const c of params.cases) {
    const {
      unique: dedupChunks,
      duplicateIds,
      duplicateCount,
    } = deduplicateFirstOccurrence(c.rawChunkIds);
    const { unique: dedupDocs } = deduplicateFirstOccurrence(c.rawDocumentIds);

    if (duplicateCount > 0) {
      duplicateRetrievalCases.push({
        caseId: c.caseId,
        duplicateChunkIds: duplicateIds,
        duplicateCount,
      });
    }

    let status: RetrievalCaseEvaluationRecord['status'] = 'EVALUATED';
    let exclusionOrFailureReason: string | undefined;

    if (c.executionFailureReason) {
      status = 'FAILED';
      exclusionOrFailureReason = c.executionFailureReason;
      executionFailures.push({ caseId: c.caseId, reason: c.executionFailureReason });
    } else if (c.incompleteGroundTruthReason) {
      status = 'EXCLUDED_INCOMPLETE_GT';
      exclusionOrFailureReason = c.incompleteGroundTruthReason;
      incompleteGroundTruthCases.push({ caseId: c.caseId, reason: c.incompleteGroundTruthReason });
    } else if (c.relevantDocumentIds.length === 0 && c.relevantChunkIds.length === 0) {
      status = 'EXCLUDED_NO_RELEVANT_GT';
      exclusionOrFailureReason = 'NO_RELEVANT_GROUND_TRUTH';
    }

    const topKDocs = dedupDocs.slice(0, cutoffK);
    const topKDocSet = new Set(topKDocs);
    const topKChunkSet = new Set(dedupChunks.slice(0, cutoffK));

    const missingDocs: string[] = [];
    const lowRankedDocs: Array<{ documentId: string; rank: number; cutoffK: number }> = [];

    if (status === 'EVALUATED') {
      const relDocs = [...new Set(c.relevantDocumentIds)];
      let foundDocsInTopK = 0;

      for (const relDoc of relDocs) {
        if (topKDocSet.has(relDoc)) {
          foundDocsInTopK++;
          const rank = dedupDocs.indexOf(relDoc) + 1;
          if (rank > lowRankThreshold) {
            lowRankedDocs.push({ documentId: relDoc, rank, cutoffK });
            lowRankedRelevantDocuments.push({
              caseId: c.caseId,
              documentId: relDoc,
              rank,
              cutoffK,
            });
          }
        } else {
          missingDocs.push(relDoc);
          const fullRankIdx = dedupDocs.indexOf(relDoc);
          if (fullRankIdx >= 0) {
            const rank = fullRankIdx + 1;
            lowRankedDocs.push({ documentId: relDoc, rank, cutoffK });
            lowRankedRelevantDocuments.push({
              caseId: c.caseId,
              documentId: relDoc,
              rank,
              cutoffK,
            });
          }
        }
      }

      if (relDocs.length > 0 && foundDocsInTopK === 0) {
        zeroRelevantDocumentCases.push(c.caseId);
      }
      if (missingDocs.length > 0) {
        missingExpectedDocuments.push({ caseId: c.caseId, missingDocumentIds: missingDocs });
      }
      if (relDocs.length >= 2 && foundDocsInTopK > 0 && foundDocsInTopK < relDocs.length) {
        multiDocumentFailures.push({
          caseId: c.caseId,
          foundCount: foundDocsInTopK,
          expectedCount: relDocs.length,
          missingDocumentIds: missingDocs,
        });
      }

      const relChunks = [...new Set(c.relevantChunkIds)];
      const hasChunkComputed = c.chunkMetrics.some((m) => m.value.status === 'COMPUTED');
      if (hasChunkComputed && relChunks.length > 0) {
        const chunkHits = relChunks.filter((id) => topKChunkSet.has(id)).length;
        if (chunkHits === 0) {
          zeroRelevantChunkCases.push(c.caseId);
        }
      }
    }

    internalRecords.push({
      caseId: c.caseId,
      category: c.category,
      language: c.language,
      partition: c.partition,
      questionStructure: c.questionStructure,
      retrievalChallenge: c.retrievalChallenge,
      answerability: c.answerability,
      retrievalConfig: c.retrievalConfig,
      documentMetrics: c.documentMetrics,
      chunkMetrics: c.chunkMetrics,
      retrievedChunkCount: c.rawChunkIds.length,
      retrievedDocumentCount: dedupDocs.length,
      relevantDocumentCount: c.relevantDocumentIds.length,
      relevantChunkCount: c.relevantChunkIds.length,
      retrievalDurationMs: c.retrievalDurationMs,
      status,
      exclusionOrFailureReason,
      rawChunkIds: c.rawChunkIds,
      rawDocumentIds: c.rawDocumentIds,
      duplicateChunkCount: duplicateCount,
      duplicateChunkIds: duplicateIds,
      missingExpectedDocumentIds: missingDocs,
      lowRankedRelevantDocuments: lowRankedDocs,
      multiDocumentPartialMiss:
        c.relevantDocumentIds.length >= 2 &&
        missingDocs.length > 0 &&
        missingDocs.length < c.relevantDocumentIds.length,
      relevantDocumentIdsSafe: c.relevantDocumentIds,
      relevantChunkIdsSafe: c.relevantChunkIds,
    });
  }

  const overall = aggregateSlice('overall', internalRecords, cutoffK);
  const byCategory = groupByKey(internalRecords, (r) => r.category, cutoffK);
  const byLanguage = groupByKey(internalRecords, (r) => r.language, cutoffK);
  const byPartition = groupByKey(internalRecords, (r) => r.partition, cutoffK);
  const byQuestionStructure = groupByKey(internalRecords, (r) => r.questionStructure, cutoffK);
  const byRetrievalChallenge = groupByKey(internalRecords, (r) => r.retrievalChallenge, cutoffK);
  const byAnswerability = groupByKey(internalRecords, (r) => r.answerability, cutoffK);

  // Weak category warnings (configurable threshold, diagnostic only)
  const weakCategoryWarnings: Array<{
    category: string;
    metricId: string;
    mean: number;
    threshold: number;
  }> = [];
  for (const [cat, slice] of Object.entries(byCategory)) {
    for (const m of [...slice.documentMacro, ...slice.chunkMacro]) {
      if (m.mean !== null && m.mean < weakSliceThreshold) {
        weakCategoryWarnings.push({
          category: cat,
          metricId: m.metricId,
          mean: m.mean,
          threshold: weakSliceThreshold,
        });
      }
    }
  }

  // Language disparity warnings (es vs en)
  const languageDisparityWarnings: Array<{
    metricId: string;
    esMean: number | null;
    enMean: number | null;
    delta: number | null;
  }> = [];
  const esSlice = byLanguage['es'];
  const enSlice = byLanguage['en'];
  if (esSlice && enSlice) {
    const enMap = new Map(
      [...enSlice.documentMacro, ...enSlice.chunkMacro].map((m) => [m.metricId, m.mean]),
    );
    for (const m of [...esSlice.documentMacro, ...esSlice.chunkMacro]) {
      const enMean = enMap.get(m.metricId) ?? null;
      const delta = m.mean !== null && enMean !== null ? Math.abs(m.mean - enMean) : null;
      if (delta !== null && delta >= 0.15) {
        languageDisparityWarnings.push({
          metricId: m.metricId,
          esMean: m.mean,
          enMean,
          delta,
        });
      }
    }
  }

  return {
    reportVersion: '1.0.0',
    runId: params.runId,
    datasetId: params.datasetId,
    datasetVersion: params.datasetVersion,
    datasetContentHash: params.datasetContentHash,
    corpusSnapshotId: params.corpusSnapshotId,
    retrievalConfig: params.retrievalConfig,
    evaluatedAt: params.evaluatedAt,
    metricEngineVersion: RETRIEVAL_METRICS_ENGINE_VERSION,
    thresholds: params.thresholds,
    overall,
    breakdowns: {
      byCategory,
      byLanguage,
      byPartition,
      byQuestionStructure,
      byRetrievalChallenge,
      byAnswerability,
    },
    diagnostics: {
      zeroRelevantChunkCases,
      zeroRelevantDocumentCases,
      missingExpectedDocuments,
      lowRankedRelevantDocuments,
      duplicateRetrievalCases,
      multiDocumentFailures,
      weakCategoryWarnings,
      languageDisparityWarnings,
      incompleteGroundTruthCases,
      executionFailures,
    },
    caseResults: internalRecords.map(
      ({ relevantDocumentIdsSafe: _d, relevantChunkIdsSafe: _c, ...pub }) => pub,
    ),
    limitations: params.limitations ?? [],
  };
}
