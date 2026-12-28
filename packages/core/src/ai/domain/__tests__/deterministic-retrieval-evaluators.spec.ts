import {
  ControlledContextChunk,
  EvaluationContextSnapshot,
  NormalizedRetrievalResult,
} from '../evaluation/evaluation-contracts';
import {
  DeterministicContextPrecisionEvaluator,
  DeterministicContextRelevanceEvaluator,
  DeterministicRetrievalMetricsEvaluator,
} from '../evaluation/deterministic-retrieval-evaluators';
import { RagEvaluatorInput } from '../evaluation/rag-evaluator.contracts';

function makeRetrieval(
  chunkIds: readonly string[],
  docIds?: readonly string[],
): NormalizedRetrievalResult {
  return {
    query: '¿Cuánto dura la sesión de kinesiología?',
    strategy: 'HYBRID_RERANKED',
    rerankingStatus: 'APPLIED',
    activeGenerationId: 'gen-1',
    totalMatches: chunkIds.length,
    timingsMs: {
      embedding: { available: true, value: 5 },
      semanticSearch: { available: true, value: 10 },
      lexicalSearch: { available: true, value: 8 },
      fusion: { available: true, value: 2 },
      reranking: { available: true, value: 4 },
      total: 29,
    },
    chunks: chunkIds.map((chunkId, idx) => ({
      chunkId,
      documentId: docIds?.[idx] ?? `doc-${chunkId}`,
      revisionId: 'rev-1',
      revisionNumber: 1,
      rank: idx + 1,
      content: `Content for ${chunkId}`,
      tokenCount: 50,
      semanticScore: { available: true, value: 0.9 - idx * 0.05 },
      lexicalScore: { available: true, value: 0.8 - idx * 0.05 },
      fusedScore: { available: true, value: 0.85 - idx * 0.05 },
      rerankingScore: { available: true, value: 0.88 - idx * 0.05 },
      provenance: {
        documentTitle: 'Kinergy Policy',
        language: 'es',
      },
    })),
  };
}

function makeContextSnapshot(
  selectedChunkIds: readonly string[],
  excludedChunkIds: readonly string[] = [],
): EvaluationContextSnapshot {
  return {
    query: '¿Cuánto dura la sesión de kinesiología?',
    selectedChunkIds,
    excludedChunkIds,
    orderingPreserved: true,
    tokenUsage: {
      systemPromptTokens: 200,
      historyTokens: 0,
      evidenceTokens: selectedChunkIds.length * 50,
      totalContextTokens: 200 + selectedChunkIds.length * 50,
      budgetRemaining: 1000,
    },
    truncatedChunkCount: excludedChunkIds.length,
    promptVersion: 'v1',
    promptTemplateId: 'rag-v1',
    contextHash: 'ctx-hash-1',
  };
}

function makeBaseInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'KYN-EVAL-POL-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuánto dura la sesión de kinesiología?',
    language: 'es',
    ...overrides,
  };
}

function metricScore(
  metrics: readonly {
    readonly metricId: string;
    readonly value: { readonly status: string; readonly score?: number };
  }[],
  metricId: string,
): number {
  const found = metrics.find((m) => m.metricId === metricId);
  expect(found).toBeDefined();
  expect(found?.value.status).toBe('COMPUTED');
  return found!.value.score!;
}

describe('AI-15.9.2 Deterministic Retrieval Evaluators', () => {
  const retrievalEval = new DeterministicRetrievalMetricsEvaluator();
  const ctxPrecisionEval = new DeterministicContextPrecisionEvaluator();
  const ctxRelevanceEval = new DeterministicContextRelevanceEvaluator();

  describe('DeterministicRetrievalMetricsEvaluator (reusing computeRetrievalMetricsAtK)', () => {
    it('computes hand-calculated perfect retrieval at K=3', async () => {
      const input = makeBaseInput({
        retrieval: makeRetrieval(['c1', 'c2', 'c3']),
        retrievalJudgments: [
          { id: 'c1', grade: 3 },
          { id: 'c2', grade: 2 },
          { id: 'c3', grade: 2 },
        ],
      });

      const res = await retrievalEval.evaluate(input, { k: 3, level: 'chunk' });
      expect(res.status).toBe('PASS');
      expect(metricScore(res.metrics, 'chunk_precision_at_3')).toBeCloseTo(1.0, 6);
      expect(metricScore(res.metrics, 'chunk_recall_at_3')).toBeCloseTo(1.0, 6);
      expect(metricScore(res.metrics, 'chunk_mrr_at_3')).toBeCloseTo(1.0, 6);
      expect(metricScore(res.metrics, 'chunk_ndcg_at_3')).toBeCloseTo(1.0, 6);
    });

    it('computes hand-calculated partial retrieval with duplicates and K=4', async () => {
      // Deduplicated order: [c_bad, c1(grade=2), c2(grade=3), c_unlabeled]
      // Relevant set (grade >= 2): {c1, c2, c3} -> size 3
      // Hits in top 4: 2 (at rank 2 and rank 3)
      // Precision@4 = 2 / 4 = 0.5
      // Recall@4 = 2 / 3 = 0.6666667
      // MRR@4 = 1 / 2 = 0.5
      // DCG@4 = 0 + (2^2-1)/log2(3) + (2^3-1)/log2(4) + 0 = 3/1.5849625 + 7/2 = 1.892789 + 3.5 = 5.392789
      // IDCG@4 = (2^3-1)/log2(2) + (2^2-1)/log2(3) + (2^2-1)/log2(4) = 7 + 1.892789 + 1.5 = 10.392789
      // NDCG@4 = 5.392789 / 10.392789 = 0.518897
      const input = makeBaseInput({
        retrieval: makeRetrieval(['c_bad', 'c1', 'c1', 'c2', 'c_unlabeled']),
        retrievalJudgments: [
          { id: 'c_bad', grade: 0 },
          { id: 'c1', grade: 2 },
          { id: 'c2', grade: 3 },
          { id: 'c3', grade: 2 },
        ],
      });

      const res = await retrievalEval.evaluate(input, { k: 4, level: 'chunk' });
      expect(res.status).toBe('PASS');
      expect(metricScore(res.metrics, 'chunk_precision_at_4')).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'chunk_recall_at_4')).toBeCloseTo(2 / 3, 6);
      expect(metricScore(res.metrics, 'chunk_mrr_at_4')).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'chunk_ndcg_at_4')).toBeCloseTo(0.518897, 5);
    });

    it('handles no relevant retrieval, fewer than K, and empty retrieval', async () => {
      const noRelevant = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c_bad']),
          retrievalJudgments: [{ id: 'c1', grade: 3 }],
        }),
        { k: 5, level: 'chunk', passThreshold: 0.5 },
      );
      expect(noRelevant.status).toBe('FAIL');
      expect(metricScore(noRelevant.metrics, 'chunk_precision_at_5')).toBe(0);
      expect(metricScore(noRelevant.metrics, 'chunk_recall_at_5')).toBe(0);
      expect(metricScore(noRelevant.metrics, 'chunk_mrr_at_5')).toBe(0);
      expect(metricScore(noRelevant.metrics, 'chunk_ndcg_at_5')).toBe(0);

      // Fewer than K keeps fixed denominator K=5
      const fewerThanK = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c1']),
          retrievalJudgments: [{ id: 'c1', grade: 3 }],
        }),
        { k: 5, level: 'chunk' },
      );
      expect(metricScore(fewerThanK.metrics, 'chunk_precision_at_5')).toBeCloseTo(0.2, 6);
      expect(metricScore(fewerThanK.metrics, 'chunk_recall_at_5')).toBeCloseTo(1.0, 6);

      // Empty retrieval with ground truth -> 0 (not SKIPPED)
      const emptyRet = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval([]),
          retrievalJudgments: [{ id: 'c1', grade: 3 }],
        }),
        { k: 5, level: 'chunk' },
      );
      expect(metricScore(emptyRet.metrics, 'chunk_precision_at_5')).toBe(0);
      expect(metricScore(emptyRet.metrics, 'chunk_recall_at_5')).toBe(0);
    });

    it('returns SKIPPED for missing input, NOT_APPLICABLE for empty ground truth, and ERROR for invalid K/grades', async () => {
      const skipped = await retrievalEval.evaluate(makeBaseInput({}), { k: 5 });
      expect(skipped.status).toBe('SKIPPED');
      expect(skipped.score).toBeNull();

      const emptyGt = await retrievalEval.evaluate(
        makeBaseInput({ retrieval: makeRetrieval(['c1']), retrievalJudgments: [] }),
        { k: 5 },
      );
      expect(emptyGt.status).toBe('NOT_APPLICABLE');
      expect(emptyGt.score).toBeNull();

      const invalidK = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c1']),
          retrievalJudgments: [{ id: 'c1', grade: 3 }],
        }),
        { k: 0 },
      );
      expect(invalidK.status).toBe('ERROR');
      expect(invalidK.score).toBeNull();

      const invalidGrade = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c1']),
          retrievalJudgments: [{ id: 'c1', grade: 9 as 3 }],
        }),
        { k: 5 },
      );
      expect(invalidGrade.status).toBe('ERROR');
      expect(invalidGrade.score).toBeNull();
    });

    it('handles tied relevance grades and reordered results deterministically', async () => {
      const judgments = [
        { id: 'c1', grade: 2 as const },
        { id: 'c2', grade: 2 as const },
        { id: 'c_bad', grade: 0 as const },
      ];
      const orderA = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c1', 'c2', 'c_bad']),
          retrievalJudgments: judgments,
        }),
        { k: 3 },
      );
      const orderB = await retrievalEval.evaluate(
        makeBaseInput({
          retrieval: makeRetrieval(['c_bad', 'c1', 'c2']),
          retrievalJudgments: judgments,
        }),
        { k: 3 },
      );
      // MRR drops from 1.0 to 0.5 when c_bad is placed first
      expect(metricScore(orderA.metrics, 'chunk_mrr_at_3')).toBeCloseTo(1.0, 6);
      expect(metricScore(orderB.metrics, 'chunk_mrr_at_3')).toBeCloseTo(0.5, 6);
      // NDCG drops when c_bad is placed first
      expect(metricScore(orderA.metrics, 'chunk_ndcg_at_3')).toBeGreaterThan(
        metricScore(orderB.metrics, 'chunk_ndcg_at_3'),
      );
    });
  });

  describe('DeterministicContextPrecisionEvaluator', () => {
    it('computes hand-calculated weighted context precision, contamination, and truncation loss', async () => {
      // Selected order (after dedup): [c_bad, c1(rel), c_unlabeled, c2(rel)] -> M = 4
      // Hits at rank 2 (1/2 = 0.5) and rank 4 (2/4 = 0.5) -> Weighted Context Precision = (0.5 + 0.5) / 2 = 0.5
      // Contamination Rate = 2 / 4 = 0.5
      // Excluded relevant = [c3] out of 3 total relevant -> Truncation Loss Rate = 1 / 3
      const contextChunks: ControlledContextChunk[] = [
        {
          chunkKey: 'c1',
          documentKey: '',
          documentTitle: '',
          revisionNumber: 1,
          content: 'text',
        },
      ];
      const input = makeBaseInput({
        contextSnapshot: makeContextSnapshot(['c_bad', 'c1', 'c1', 'c_unlabeled', 'c2'], ['c3']),
        contextChunks,
        retrievalJudgments: [
          { id: 'c_bad', grade: 1 },
          { id: 'c1', grade: 3 },
          { id: 'c2', grade: 2 },
          { id: 'c3', grade: 3 },
        ],
      });

      const res = await ctxPrecisionEval.evaluate(input);
      expect(res.status).toBe('PASS');
      expect(res.score).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'context_precision_weighted')).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'context_contamination_rate')).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'context_truncation_loss_rate')).toBeCloseTo(1 / 3, 6);
      expect(res.diagnostics['duplicatesRemoved']).toBe(1);
      expect(res.diagnostics['metadataOmittedCount']).toBe(1);
    });

    it('reordering relevant chunks earlier increases weighted context precision', async () => {
      const judgments = [
        { id: 'c1', grade: 3 as const },
        { id: 'c_bad', grade: 0 as const },
      ];
      const early = await ctxPrecisionEval.evaluate(
        makeBaseInput({
          contextSnapshot: makeContextSnapshot(['c1', 'c_bad']),
          retrievalJudgments: judgments,
        }),
      );
      const late = await ctxPrecisionEval.evaluate(
        makeBaseInput({
          contextSnapshot: makeContextSnapshot(['c_bad', 'c1']),
          retrievalJudgments: judgments,
        }),
      );
      expect(early.score).toBeCloseTo(1.0, 6);
      expect(late.score).toBeCloseTo(0.5, 6);
    });

    it('returns SKIPPED when contextSnapshot is missing and FAIL when empty with ground truth', async () => {
      const skipped = await ctxPrecisionEval.evaluate(makeBaseInput({ retrievalJudgments: [] }));
      expect(skipped.status).toBe('SKIPPED');
      expect(skipped.score).toBeNull();

      const emptyCtx = await ctxPrecisionEval.evaluate(
        makeBaseInput({
          contextSnapshot: makeContextSnapshot([]),
          retrievalJudgments: [{ id: 'c1', grade: 3 }],
        }),
      );
      expect(emptyCtx.status).toBe('FAIL');
      expect(emptyCtx.score).toBe(0);
    });
  });

  describe('DeterministicContextRelevanceEvaluator', () => {
    it('evaluates ground-truth coverage, max grade, and unlabeled context ratio', async () => {
      const input = makeBaseInput({
        contextSnapshot: makeContextSnapshot(['c1', 'c_unlabeled']),
        retrievalJudgments: [
          { id: 'c1', grade: 2 },
          { id: 'c2', grade: 3 },
        ],
      });

      const res = await ctxRelevanceEval.evaluate(input);
      expect(res.status).toBe('PASS');
      expect(metricScore(res.metrics, 'context_ground_truth_coverage')).toBeCloseTo(0.5, 6);
      expect(metricScore(res.metrics, 'context_max_relevance_grade')).toBeCloseTo(2 / 3, 6);
      expect(metricScore(res.metrics, 'context_unlabeled_ratio')).toBeCloseTo(0.5, 6);
      expect(res.diagnostics['missingExpectedCount']).toBe(1);
    });
  });

  describe('Determinism & Idempotence Property Check', () => {
    it('produces byte-identical results across repeated runs with identical inputs', async () => {
      const input = makeBaseInput({
        retrieval: makeRetrieval(['c1', 'c2', 'c_bad']),
        contextSnapshot: makeContextSnapshot(['c1', 'c_bad'], ['c2']),
        retrievalJudgments: [
          { id: 'c1', grade: 3 },
          { id: 'c2', grade: 2 },
          { id: 'c_bad', grade: 0 },
        ],
      });

      const runs = await Promise.all([
        Promise.all([
          retrievalEval.evaluate(input, { k: 3 }),
          ctxPrecisionEval.evaluate(input),
          ctxRelevanceEval.evaluate(input),
        ]),
        Promise.all([
          retrievalEval.evaluate(input, { k: 3 }),
          ctxPrecisionEval.evaluate(input),
          ctxRelevanceEval.evaluate(input),
        ]),
      ]);

      expect(runs[0]).toEqual(runs[1]);
    });
  });
});
