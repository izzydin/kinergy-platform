import { computeRetrievalMetricsAtK } from '../evaluation/deterministic-retrieval-metrics';
import {
  buildRetrievalDiagnosticReport,
  RetrievalCaseDiagnosticInput,
} from '../evaluation/retrieval-diagnostics';

describe('AI-12.3.4 Retrieval Metric Aggregation & Diagnostics', () => {
  it('computes macro and micro-pooled aggregates, slice breakdowns, and diagnostics deterministically', () => {
    const k = 2;

    // Case 1: ES, business_policies, multi-doc partial miss (found doc-1, missed doc-2 in top-2, doc-2 ranked at 3)
    const c1DocMetrics = computeRetrievalMetricsAtK({
      level: 'document',
      k,
      retrievedIds: ['doc-1', 'doc-x', 'doc-2'],
      judgments: [
        { id: 'doc-1', grade: 3 },
        { id: 'doc-2', grade: 2 },
      ],
    });
    const c1ChunkMetrics = computeRetrievalMetricsAtK({
      level: 'chunk',
      k,
      retrievedIds: ['chk-1', 'chk-1', 'chk-x'], // duplicate chk-1
      judgments: [
        { id: 'chk-1', grade: 3 },
        { id: 'chk-2', grade: 2 },
      ],
    });

    // Case 2: EN, gym_operations, zero relevant retrieved
    const c2DocMetrics = computeRetrievalMetricsAtK({
      level: 'document',
      k,
      retrievedIds: ['doc-z'],
      judgments: [{ id: 'doc-3', grade: 3 }],
    });
    const c2ChunkMetrics = computeRetrievalMetricsAtK({
      level: 'chunk',
      k,
      retrievedIds: ['chk-z'],
      judgments: [{ id: 'chk-3', grade: 3 }],
    });

    // Case 3: Incomplete ground truth (Tier 2 chunk seeding pending)
    const c3DocMetrics = computeRetrievalMetricsAtK({
      level: 'document',
      k,
      retrievedIds: ['doc-4'],
      judgments: [{ id: 'doc-4', grade: 3 }],
    });
    const c3ChunkMetrics = computeRetrievalMetricsAtK({
      level: 'chunk',
      k,
      retrievedIds: [],
      judgments: [],
      incompleteGroundTruth: true,
      incompleteReason: 'TIER2_CHUNKS_PENDING_SEEDING',
    });

    // Case 4: Execution failure
    const cases: RetrievalCaseDiagnosticInput[] = [
      {
        caseId: 'CASE-1',
        category: 'business_policies',
        language: 'es',
        partition: 'dev',
        questionStructure: 'multi_hop',
        retrievalChallenge: 'cross_document',
        answerability: 'answerable',
        retrievalConfig: { searchMode: 'HYBRID', topK: 2 },
        retrievalDurationMs: 30,
        rawChunkIds: ['chk-1', 'chk-1', 'chk-x'],
        rawDocumentIds: ['doc-1', 'doc-x', 'doc-2'],
        relevantDocumentIds: ['doc-1', 'doc-2'],
        relevantChunkIds: ['chk-1', 'chk-2'],
        documentMetrics: c1DocMetrics,
        chunkMetrics: c1ChunkMetrics,
      },
      {
        caseId: 'CASE-2',
        category: 'gym_operations',
        language: 'en',
        partition: 'val',
        questionStructure: 'direct_factual',
        retrievalChallenge: 'exact_terminology',
        answerability: 'answerable',
        retrievalConfig: { searchMode: 'HYBRID', topK: 2 },
        retrievalDurationMs: 20,
        rawChunkIds: ['chk-z'],
        rawDocumentIds: ['doc-z'],
        relevantDocumentIds: ['doc-3'],
        relevantChunkIds: ['chk-3'],
        documentMetrics: c2DocMetrics,
        chunkMetrics: c2ChunkMetrics,
      },
      {
        caseId: 'CASE-3',
        category: 'technical_docs',
        language: 'en',
        partition: 'test',
        questionStructure: 'procedural',
        retrievalChallenge: 'exact_terminology',
        answerability: 'answerable',
        retrievalConfig: { searchMode: 'HYBRID', topK: 2 },
        retrievalDurationMs: 15,
        rawChunkIds: [],
        rawDocumentIds: ['doc-4'],
        relevantDocumentIds: ['doc-4'],
        relevantChunkIds: [],
        documentMetrics: c3DocMetrics,
        chunkMetrics: c3ChunkMetrics,
        incompleteGroundTruthReason: 'TIER2_CHUNKS_PENDING_SEEDING',
      },
      {
        caseId: 'CASE-4',
        category: 'unanswerable',
        language: 'es',
        partition: 'test',
        questionStructure: 'direct_factual',
        retrievalChallenge: 'exact_terminology',
        answerability: 'unanswerable',
        retrievalConfig: { searchMode: 'HYBRID', topK: 2 },
        retrievalDurationMs: 5,
        rawChunkIds: [],
        rawDocumentIds: [],
        relevantDocumentIds: [],
        relevantChunkIds: [],
        documentMetrics: [],
        chunkMetrics: [],
        executionFailureReason: 'PROVIDER_TIMEOUT',
      },
    ];

    const report = buildRetrievalDiagnosticReport({
      runId: 'run-diag-1',
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0-draft.1',
      datasetContentHash: 'a'.repeat(64),
      corpusSnapshotId: 'SNAP-1',
      retrievalConfig: { searchMode: 'HYBRID', topK: 2 },
      evaluatedAt: '2026-12-15T12:00:00Z',
      thresholds: { cutoffK: 2, lowRankWarningThreshold: 2, weakSliceMeanThreshold: 0.6 },
      cases,
    });

    // Overall counts
    expect(report.overall.counts).toEqual({
      total: 4,
      evaluated: 2,
      excludedIncompleteGt: 1,
      excludedNoRelevantGt: 0,
      failed: 1,
    });

    // Macro document Precision@2 over CASE-1 (0.5) & CASE-2 (0.0) & CASE-3 (0.5): (0.5+0+0.5)/3 = 1/3
    const docPrecMacro = report.overall.documentMacro.find(
      (m) => m.metricId === 'doc_precision_at_2',
    );
    expect(docPrecMacro?.computedCount).toBe(3);
    expect(docPrecMacro?.mean).toBeCloseTo(1 / 3, 6);

    // Micro-pooled document over EVALUATED cases (CASE-1 + CASE-2): 1 hit / (2*2=4 slots) = 0.25, recall = 1 / 3
    expect(report.overall.documentMicro.eligibleCaseCount).toBe(2);
    expect(report.overall.documentMicro.pooledHitsInTopK).toBe(1);
    expect(report.overall.documentMicro.microPrecisionAtK).toBeCloseTo(0.25, 6);
    expect(report.overall.documentMicro.microRecallAtK).toBeCloseTo(1 / 3, 6);

    // Breakdowns
    expect(Object.keys(report.breakdowns.byCategory)).toEqual([
      'business_policies',
      'gym_operations',
      'technical_docs',
      'unanswerable',
    ]);
    expect(Object.keys(report.breakdowns.byLanguage)).toEqual(['es', 'en']);

    // Diagnostics preserve raw chunks (duplicates not stripped) and flag issues accurately
    expect(report.caseResults[0]?.rawChunkIds).toEqual(['chk-1', 'chk-1', 'chk-x']);
    expect(report.diagnostics.duplicateRetrievalCases).toEqual([
      { caseId: 'CASE-1', duplicateChunkIds: ['chk-1'], duplicateCount: 1 },
    ]);
    expect(report.diagnostics.zeroRelevantDocumentCases).toEqual(['CASE-2']);
    expect(report.diagnostics.zeroRelevantChunkCases).toEqual(['CASE-2']);
    expect(report.diagnostics.multiDocumentFailures).toEqual([
      { caseId: 'CASE-1', foundCount: 1, expectedCount: 2, missingDocumentIds: ['doc-2'] },
    ]);
    expect(report.diagnostics.lowRankedRelevantDocuments).toEqual([
      { caseId: 'CASE-1', documentId: 'doc-2', rank: 3, cutoffK: 2 },
    ]);
    expect(report.diagnostics.incompleteGroundTruthCases).toEqual([
      { caseId: 'CASE-3', reason: 'TIER2_CHUNKS_PENDING_SEEDING' },
    ]);
    expect(report.diagnostics.executionFailures).toEqual([
      { caseId: 'CASE-4', reason: 'PROVIDER_TIMEOUT' },
    ]);
    expect(
      report.diagnostics.weakCategoryWarnings.some((w) => w.category === 'gym_operations'),
    ).toBe(true);
  });

  it('handles empty group / all-ineligible cases without NaN or division by zero', () => {
    const report = buildRetrievalDiagnosticReport({
      runId: 'run-empty',
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0-draft.1',
      datasetContentHash: 'a'.repeat(64),
      corpusSnapshotId: 'SNAP-1',
      retrievalConfig: { searchMode: 'SEMANTIC', topK: 5 },
      evaluatedAt: '2026-12-15T12:00:00Z',
      thresholds: { cutoffK: 5 },
      cases: [],
    });

    expect(report.overall.counts.total).toBe(0);
    expect(report.overall.documentMicro.microPrecisionAtK).toBeNull();
    expect(report.overall.documentMicro.microRecallAtK).toBeNull();
    expect(report.overall.chunkMicro.microPrecisionAtK).toBeNull();
  });
});
