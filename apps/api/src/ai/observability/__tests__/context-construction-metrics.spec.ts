import {
  ChunkId,
  ITokenizerPort,
  RetrievalProvenance,
  RetrievedChunk,
  SimilarityScore,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';

function makeRetrievedChunk(id: string, content: string, similarity = 0.9): RetrievedChunk {
  return RetrievedChunk.create({
    id: `uuid-${id}`,
    chunkId: ChunkId.fromString(id),
    documentId: `doc-${id}`,
    documentVersionId: `ver-${id}`,
    indexGenerationId: 'gen-1',
    content,
    tokenCount: 30,
    similarity: SimilarityScore.create(similarity),
    distance: 1 - similarity,
    provenance: RetrievalProvenance.create({
      documentTitle: 'SYNTHETIC_CONFIDENTIAL_TITLE',
      documentVersionNumber: 1,
      originalFileName: 'secret-manual.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 2,
      language: 'es',
    }),
  });
}

describe('AI-11.2.05 — RAG Context Construction Performance Instrumentation', () => {
  it('records duration, token count, character count, and chunk counts with BPE tokenizer attribution and zero content leakage', async () => {
    const metricsService = new AiMetricsService(undefined, { enabled: true });
    const mockTokenizer: ITokenizerPort = {
      modelName: 'mock-tokenizer',
      tokenizerVersion: '1.0.0',
      maxContextLimit: 8192,
      countTokens: jest.fn((text: string) => Math.ceil(text.length / 4)),
      encode: jest.fn(),
      decode: jest.fn(),
      truncateToMaxTokens: jest.fn(),
    };

    const builder = new RAGContextBuilderService(
      mockTokenizer,
      { ...DEFAULT_AI_CONFIG, chatContextWindow: 4096, chatMaxTokens: 512 },
      undefined,
      metricsService,
    );

    const chunk = makeRetrievedChunk('c1', 'SYNTHETIC_CLINICAL_PASSAGE_SECRET');
    const result = await builder.buildContext({
      query: 'SYNTHETIC_QUERY_SECRET',
      evidenceChunks: [chunk],
    });

    expect(result.includedChunks).toHaveLength(1);
    expect(result.omittedChunkCount).toBe(0);

    const durSnap = metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS,
    );
    expect(durSnap?.histogramSeries).toHaveLength(1);
    expect(durSnap?.histogramSeries[0]?.labels).toEqual({
      status: 'SUCCESS',
      tokenizer_kind: 'bpe_adapter',
    });
    expect(durSnap?.histogramSeries[0]?.sum).toBeGreaterThanOrEqual(0);

    const tokSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_TOKENS);
    expect(tokSnap?.histogramSeries[0]?.labels).toEqual({
      status: 'SUCCESS',
      tokenizer_kind: 'bpe_adapter',
    });
    expect(tokSnap?.histogramSeries[0]?.sum).toBe(result.totalContextTokens);

    const charSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_CHARACTERS);
    expect(charSnap?.histogramSeries[0]?.sum).toBe(result.formattedContext.length);

    const incSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS);
    expect(incSnap?.histogramSeries[0]?.sum).toBe(1);

    const omitSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_OMITTED_CHUNKS);
    expect(omitSnap?.histogramSeries[0]?.sum).toBe(0);

    const promText = metricsService.renderPrometheusMetrics();
    expect(promText).not.toContain('SYNTHETIC_CLINICAL_PASSAGE_SECRET');
    expect(promText).not.toContain('SYNTHETIC_QUERY_SECRET');
    expect(promText).not.toContain('SYNTHETIC_CONFIDENTIAL_TITLE');
  });

  it('records EMPTY status when retrieval supplies zero chunks and uses heuristic_estimate when tokenizer is absent', async () => {
    const metricsService = new AiMetricsService(undefined, { enabled: true });
    const builder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      metricsService,
    );

    const res = await builder.buildContext({
      query: 'consulta sin evidencia',
      evidenceChunks: [],
    });

    expect(res.includedChunks).toHaveLength(0);
    const durSnap = metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS,
    );
    expect(durSnap?.histogramSeries[0]?.labels).toEqual({
      status: 'EMPTY',
      tokenizer_kind: 'heuristic_estimate',
    });
    expect(
      metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS)?.histogramSeries[0]
        ?.sum,
    ).toBe(0);
  });

  it('records TRUNCATED status with included and omitted chunk distributions when budget drops chunks', async () => {
    const metricsService = new AiMetricsService(undefined, { enabled: true });
    const builder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      metricsService,
    );

    const c1 = makeRetrievedChunk('t1', 'Primer bloque clínico corto.', 0.95);
    const c2 = makeRetrievedChunk('t2', 'Segundo bloque muy largo '.repeat(120), 0.85);

    const res = await builder.buildContext({
      query: 'consulta',
      evidenceChunks: [c1, c2],
      options: { maxEvidenceTokens: 150 },
    });

    expect(res.includedChunks).toHaveLength(1);
    expect(res.omittedChunkCount).toBe(1);

    const incSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_INCLUDED_CHUNKS);
    expect(incSnap?.histogramSeries[0]?.labels.status).toBe('TRUNCATED');
    expect(incSnap?.histogramSeries[0]?.sum).toBe(1);

    const omitSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_OMITTED_CHUNKS);
    expect(omitSnap?.histogramSeries[0]?.labels.status).toBe('TRUNCATED');
    expect(omitSnap?.histogramSeries[0]?.sum).toBe(1);
  });

  it('records FAILED status duration when context assembly throws on invalid chunk metadata', async () => {
    const metricsService = new AiMetricsService(undefined, { enabled: true });
    const builder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      metricsService,
    );

    await expect(
      builder.buildContext({
        query: 'consulta',
        evidenceChunks: [
          {
            chunkId: '',
            documentId: 'doc-1',
            similarity: SimilarityScore.create(0.9),
            provenance: { documentTitle: 't', documentVersionNumber: 1 },
            content: 'Contenido válido',
            tokenCount: 10,
          } as never,
        ],
      }),
    ).rejects.toThrow(/non-empty chunkId/);

    const durSnap = metricsService.getMetricSnapshot(
      AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS,
    );
    expect(durSnap?.histogramSeries[0]?.labels.status).toBe('FAILED');
    expect(durSnap?.histogramSeries[0]?.count).toBe(1);
    expect(
      metricsService.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_TOKENS)?.histogramSeries,
    ).toEqual([]);
  });
});
