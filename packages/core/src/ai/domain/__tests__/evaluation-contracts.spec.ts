import {
  EvaluationRunRequestSchema,
  RetrievalEvaluationCaseSchema,
  NormalizedRetrievalResult,
  NormalizedGenerationResult,
  CaseMetricResult,
} from '../evaluation/evaluation-contracts';

describe('AI-12.1.4 Evaluation Execution & Result Contracts', () => {
  it('validates a retrieval evaluation case via Zod schema', () => {
    const parsed = RetrievalEvaluationCaseSchema.safeParse({
      caseId: 'eval-ret-001',
      evaluationType: 'retrieval',
      category: 'scheduling',
      language: 'en',
      tags: ['cancellation'],
      description: 'Validates graded retrieval case',
      query: 'What is the cancellation window?',
      retrievalGroundTruth: {
        judgments: [
          {
            chunkKey: 'chk-1',
            documentKey: 'doc-1',
            revisionNumber: 1,
            grade: 3,
          },
        ],
      },
      review: {
        status: 'approved',
        reviewerRef: 'rev_01',
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('validates an evaluation run request via Zod schema', () => {
    const parsed = EvaluationRunRequestSchema.safeParse({
      runId: 'run-001',
      mode: 'RETRIEVAL_ONLY',
      datasetId: 'kynergy-eval-v1',
      config: {
        searchMode: 'HYBRID',
        topK: 5,
        rerankerEnabled: false,
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('represents unavailable scores and non-applicable metrics explicitly', () => {
    const retrievalResult: NormalizedRetrievalResult = {
      query: 'test',
      strategy: 'SEMANTIC',
      rerankingStatus: 'DISABLED',
      activeGenerationId: 'gen-1',
      chunks: [
        {
          chunkId: 'chk-1',
          documentId: 'doc-1',
          revisionId: 'ver-1',
          revisionNumber: 1,
          rank: 1,
          content: 'Sample content',
          tokenCount: 10,
          semanticScore: { available: true, value: 0.88 },
          lexicalScore: { available: false, reason: 'SEMANTIC_ONLY_MODE' },
          fusedScore: { available: false, reason: 'SEMANTIC_ONLY_MODE' },
          rerankingScore: { available: false, reason: 'RERANKER_DISABLED' },
          provenance: { documentTitle: 'Doc 1', language: 'en' },
        },
      ],
      totalMatches: 1,
      timingsMs: {
        embedding: { available: true, value: 12 },
        semanticSearch: { available: true, value: 8 },
        lexicalSearch: { available: false, reason: 'SEMANTIC_ONLY_MODE' },
        fusion: { available: false, reason: 'SEMANTIC_ONLY_MODE' },
        reranking: { available: false, reason: 'RERANKER_DISABLED' },
        total: 20,
      },
    };

    const generationResult: NormalizedGenerationResult = {
      query: 'test',
      contextRef: { contextHash: 'abc123', includedChunkIds: ['chk-1'] },
      answer: 'Answer text',
      grounded: true,
      citedChunkIds: ['chk-1'],
      unverifiedChunkIds: [],
      abstentionReason: null,
      modelProvider: 'mock',
      modelIdentifier: 'mock-llm-model',
      promptVersion: 'kinergy-rag-v1.0.0',
      generationParameters: { temperature: 0.2, maxTokens: 512, contextWindow: 4096 },
      inputTokens: { available: true, value: 100 },
      outputTokens: { available: true, value: 20 },
      timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
      totalDurationMs: 5,
      status: 'COMPLETED',
    };

    const metric: CaseMetricResult = {
      metricId: 'ndcg_at_5',
      name: 'nDCG@5',
      category: 'RETRIEVAL',
      version: '1.0.0',
      scale: { min: 0, max: 1 },
      directionality: 'HIGHER_IS_BETTER',
      value: { status: 'NOT_APPLICABLE', reason: 'GENERATION_ONLY_MODE' },
      evidenceRefs: [],
    };

    expect(retrievalResult.chunks[0]?.lexicalScore.available).toBe(false);
    expect(generationResult.timeToFirstTokenMs.available).toBe(false);
    expect(metric.value.status).toBe('NOT_APPLICABLE');
  });
});
