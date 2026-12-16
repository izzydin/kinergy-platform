import {
  computeRetrievalMetricsAtK,
  DeterministicRetrievalMetricsEngine,
  GradedJudgmentEntry,
} from '../evaluation/deterministic-retrieval-metrics';
import { RelevanceGrade } from '../evaluation/evaluation-contracts';

function scoreOf(results: ReturnType<typeof computeRetrievalMetricsAtK>, suffix: string): number {
  const found = results.find((r) => r.metricId.endsWith(suffix));
  expect(found).toBeDefined();
  expect(found?.value.status).toBe('COMPUTED');
  if (found?.value.status !== 'COMPUTED') throw new Error(`Expected COMPUTED for ${suffix}`);
  return found.value.score;
}

describe('AI-12.3.3 Deterministic Retrieval Metrics Engine', () => {
  it('computes exact 1.0 across all metrics for perfect ranking [chkA(3), chkB(2)] at K=2', () => {
    const judgments: GradedJudgmentEntry[] = [
      { id: 'chkA', grade: 3 },
      { id: 'chkB', grade: 2 },
      { id: 'chkC', grade: 0 },
    ];
    const res = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 2,
      retrievedIds: ['chkA', 'chkB'],
      judgments,
    });

    expect(scoreOf(res, 'precision_at_2')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'recall_at_2')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'mrr_at_2')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'ndcg_at_2')).toBeCloseTo(1.0, 6);
  });

  it('computes reverse ranking [chkX(0), chkB(2), chkA(3)] at K=3 with exact DCG/IDCG', () => {
    const judgments: GradedJudgmentEntry[] = [
      { id: 'chkA', grade: 3 },
      { id: 'chkB', grade: 2 },
    ];
    // DCG@3 = 0 + 3/log2(3) + 7/log2(4) = 1.892789 + 3.5 = 5.392789
    // IDCG@3 = 7/log2(2) + 3/log2(3) = 7 + 1.892789 = 8.892789
    const expectedNdcg = (3 / Math.log2(3) + 7 / Math.log2(4)) / (7 + 3 / Math.log2(3));

    const res = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 3,
      retrievedIds: ['chkX', 'chkB', 'chkA'],
      judgments,
    });

    expect(scoreOf(res, 'precision_at_3')).toBeCloseTo(2 / 3, 6);
    expect(scoreOf(res, 'recall_at_3')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'mrr_at_3')).toBeCloseTo(0.5, 6); // first relevant at rank 2
    expect(scoreOf(res, 'ndcg_at_3')).toBeCloseTo(expectedNdcg, 6);
  });

  it('treats Grade 1 as non-binary-relevant for Precision/Recall/MRR (default threshold=2) while keeping Grade 1 gain in NDCG', () => {
    const judgments: GradedJudgmentEntry[] = [
      { id: 'chk1', grade: 1 },
      { id: 'chk2', grade: 3 },
    ];
    const res = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 2,
      retrievedIds: ['chk1', 'chk2'],
      judgments,
    });

    // Only chk2 (grade 3) passes binary threshold 2; rank 2 => MRR=0.5, P@2=1/2, R@2=1/1
    expect(scoreOf(res, 'precision_at_2')).toBeCloseTo(0.5, 6);
    expect(scoreOf(res, 'recall_at_2')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'mrr_at_2')).toBeCloseTo(0.5, 6);
    // DCG = (2^1-1)/log2(2) + (2^3-1)/log2(3) = 1 + 7/log2(3)
    // IDCG = 7 + 1/log2(3)
    const expectedNdcg = (1 + 7 / Math.log2(3)) / (7 + 1 / Math.log2(3));
    expect(scoreOf(res, 'ndcg_at_2')).toBeCloseTo(expectedNdcg, 6);
  });

  it('uses fixed denominator K when fewer than K results are returned and returns 0 on empty retrieval', () => {
    const judgments: GradedJudgmentEntry[] = [
      { id: 'chk1', grade: 3 },
      { id: 'chk2', grade: 2 },
    ];

    const fewer = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 5,
      retrievedIds: ['chk1'], // only 1 returned for K=5
      judgments,
    });
    expect(scoreOf(fewer, 'precision_at_5')).toBeCloseTo(1 / 5, 6);
    expect(scoreOf(fewer, 'recall_at_5')).toBeCloseTo(0.5, 6);
    expect(scoreOf(fewer, 'mrr_at_5')).toBeCloseTo(1.0, 6);

    const empty = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 5,
      retrievedIds: [],
      judgments,
    });
    expect(scoreOf(empty, 'precision_at_5')).toBe(0);
    expect(scoreOf(empty, 'recall_at_5')).toBe(0);
    expect(scoreOf(empty, 'mrr_at_5')).toBe(0);
    expect(scoreOf(empty, 'ndcg_at_5')).toBe(0);
  });

  it('ignores results beyond K when more than K results are returned', () => {
    const judgments: GradedJudgmentEntry[] = [{ id: 'chk3', grade: 3 }];
    const res = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 2,
      retrievedIds: ['chkX', 'chkY', 'chk3', 'chkZ'],
      judgments,
    });

    expect(scoreOf(res, 'precision_at_2')).toBe(0);
    expect(scoreOf(res, 'recall_at_2')).toBe(0);
    expect(scoreOf(res, 'mrr_at_2')).toBe(0);
    expect(scoreOf(res, 'ndcg_at_2')).toBe(0);
  });

  it('deduplicates duplicate retrieved IDs keeping first occurrence so duplicates never inflate metrics', () => {
    const judgments: GradedJudgmentEntry[] = [
      { id: 'chk1', grade: 3 },
      { id: 'chk2', grade: 3 },
    ];
    const res = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 3,
      retrievedIds: ['chk1', 'chk1', 'chk2', 'chkX'],
      judgments,
    });

    // Deduplicated top-3: [chk1(3), chk2(3), chkX(0)] => 2 relevant in top 3
    expect(scoreOf(res, 'precision_at_3')).toBeCloseTo(2 / 3, 6);
    expect(scoreOf(res, 'recall_at_3')).toBeCloseTo(1.0, 6);
    expect(scoreOf(res, 'ndcg_at_3')).toBeCloseTo(1.0, 6);
  });

  it('returns NOT_APPLICABLE for all-zero / empty ground truth (zero IDCG) and incomplete judgments', () => {
    const zeroTruth = computeRetrievalMetricsAtK({
      level: 'document',
      k: 5,
      retrievedIds: ['doc-1', 'doc-2'],
      judgments: [{ id: 'doc-1', grade: 0 }],
    });
    expect(zeroTruth.every((m) => m.value.status === 'NOT_APPLICABLE')).toBe(true);

    const incomplete = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 5,
      retrievedIds: ['chk-1'],
      judgments: [],
      incompleteGroundTruth: true,
      incompleteReason: 'TIER2_CHUNKS_PENDING_SEEDING',
    });
    expect(
      incomplete.every(
        (m) =>
          m.value.status === 'NOT_APPLICABLE' && m.value.reason === 'TIER2_CHUNKS_PENDING_SEEDING',
      ),
    ).toBe(true);
  });

  it('returns FAILED for invalid K or invalid relevance grades', () => {
    const badK = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 0,
      retrievedIds: ['chk-1'],
      judgments: [{ id: 'chk-1', grade: 3 }],
    });
    expect(badK.every((m) => m.value.status === 'FAILED')).toBe(true);

    const badGrade = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 3,
      retrievedIds: ['chk-1'],
      judgments: [{ id: 'chk-1', grade: 4 as RelevanceGrade }],
    });
    expect(badGrade.every((m) => m.value.status === 'FAILED')).toBe(true);
  });

  it('evaluates document-level and chunk-level independently and aggregates only COMPUTED cases', () => {
    const docMetrics = computeRetrievalMetricsAtK({
      level: 'document',
      k: 2,
      retrievedIds: ['doc-1', 'doc-2'],
      judgments: [{ id: 'doc-1', grade: 3 }],
    });
    const chunkMetrics = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 2,
      retrievedIds: ['chk-1', 'chk-2'],
      judgments: [{ id: 'chk-2', grade: 2 }],
    });

    expect(docMetrics[0]?.metricId).toBe('doc_precision_at_2');
    expect(chunkMetrics[0]?.metricId).toBe('chunk_precision_at_2');
    expect(scoreOf(docMetrics, 'mrr_at_2')).toBe(1.0);
    expect(scoreOf(chunkMetrics, 'mrr_at_2')).toBe(0.5);

    // Aggregation excludes NOT_APPLICABLE and FAILED from mean
    const naCase = computeRetrievalMetricsAtK({
      level: 'chunk',
      k: 2,
      retrievedIds: ['chk-1'],
      judgments: [],
    });
    const engine = new DeterministicRetrievalMetricsEngine();
    const agg = engine.aggregateMetrics([...chunkMetrics, ...naCase]);
    const mrrAgg = agg.find((a) => a.metricId === 'chunk_mrr_at_2');

    expect(mrrAgg?.computedCount).toBe(1);
    expect(mrrAgg?.notApplicableCount).toBe(1);
    expect(mrrAgg?.failedCount).toBe(0);
    expect(mrrAgg?.mean).toBeCloseTo(0.5, 6);
  });
});
