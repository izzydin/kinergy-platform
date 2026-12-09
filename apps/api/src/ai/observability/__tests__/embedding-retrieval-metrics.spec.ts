import {
  ChunkId,
  ChunkProvenance,
  DocumentChunk,
  EmbeddingProfile,
  EmbeddingProviderUnavailableException,
  ICrossEncoderRerankingPort,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  ILexicalRetrievalPort,
  IQueryEmbeddingUseCase,
  ISemanticRetrievalPort,
  IndexGeneration,
  ProviderTimeoutException,
  RerankedChunk,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VectorValues,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { EmbeddingGenerationPipelineService } from '../../services/embedding-generation-pipeline.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

const VALID_SHA256 = 'a591a6d40bf420404a011733cfb7b190d62c65bf0bcda32b57b277d9ad9f146e';

function makeChunk(id: string, similarity = 0.91): RetrievedChunk {
  return RetrievedChunk.create({
    id: `uuid-${id}`,
    chunkId: ChunkId.fromString(id),
    documentId: `doc-secret-${id}`,
    documentVersionId: `ver-${id}`,
    indexGenerationId: 'gen-1',
    content: 'Contenido clínico de prueba',
    tokenCount: 20,
    similarity: SimilarityScore.create(similarity),
    distance: 1 - similarity,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Manual',
      documentVersionNumber: 1,
      originalFileName: 'manual.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'es',
    }),
  });
}

function makeDocChunk(sequence: number): DocumentChunk {
  return DocumentChunk.create({
    id: `doc-chk-${sequence}`,
    documentId: 'doc-secret-ingest',
    documentVersionId: 'ver-ingest-1',
    sequence,
    content: `Contenido chunk ${sequence}`,
    tokenCount: 25,
    language: 'es',
    provenance: ChunkProvenance.create({
      documentId: 'doc-secret-ingest',
      documentVersionId: 'ver-ingest-1',
      chunkIndex: sequence,
      pageNumber: 1,
      sectionHierarchy: ['Sec'],
      sourceBlockIds: [`b-${sequence}`],
      language: 'es',
      checksum: VALID_SHA256,
      configurationVersion: 'v1',
    }),
  });
}

describe('AI-11.2.04 — Query Embedding and Retrieval Performance Instrumentation', () => {
  const sampleVector1024 = new Array(1024).fill(0.03125);
  const tenantId = 'tenant-secret-emb-ret';
  const userId = 'user-secret-emb-ret';

  describe('Embedding duration metrics (query vs document)', () => {
    it('records query embedding success, timeout, failure, and separates document embedding', async () => {
      const metricsService = new AiMetricsService(undefined, { enabled: true });
      const mockProvider: jest.Mocked<IEmbeddingProviderPort> = {
        generateEmbedding: jest
          .fn()
          .mockResolvedValueOnce(sampleVector1024)
          .mockRejectedValueOnce(new ProviderTimeoutException('Timed out'))
          .mockRejectedValueOnce(new EmbeddingProviderUnavailableException('Offline')),
        generateBatchEmbeddings: jest.fn().mockResolvedValueOnce([sampleVector1024]),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3:latest'),
        getDimensions: jest.fn().mockReturnValue(1024),
      };

      const queryEmbedding = new QueryEmbeddingService(
        mockProvider,
        { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
        new StructuredAiLoggerService(),
        metricsService,
      );

      await queryEmbedding.generateQueryEmbedding({ query: 'Consulta clínica' });
      await expect(
        queryEmbedding.generateQueryEmbedding({ query: 'Timeout', maxRetries: 0 }),
      ).rejects.toThrow();
      await expect(
        queryEmbedding.generateQueryEmbedding({ query: 'Offline', maxRetries: 0 }),
      ).rejects.toThrow();

      const docPipeline = new EmbeddingGenerationPipelineService(
        mockProvider,
        { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
        new StructuredAiLoggerService(),
        metricsService,
      );

      await docPipeline.generateEmbeddings({
        tenantId,
        documentId: 'doc-secret-ingest',
        documentVersionId: 'ver-ingest-1',
        generationId: 'gen-1',
        profile: EmbeddingProfile.bgeM3DenseDefault(),
        chunks: [makeDocChunk(0)],
      });

      const snap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.EMBEDDING_DURATION_MS);
      const series = snap?.histogramSeries ?? [];
      expect(series.map((s) => `${s.labels.operation}:${s.labels.status}`)).toEqual([
        'query:SUCCESS',
        'query:PROVIDER_TIMEOUT',
        'query:PROVIDER_UNAVAILABLE',
        'document:SUCCESS',
      ]);
      expect(series[0]?.labels.provider).toBe('ollama');
      expect(series[0]?.labels.model).toBe('bge-m3:latest');
    });
  });

  describe('Retrieval stage durations, chunk counts, empty vs fallback, and concurrent wall-clock timing', () => {
    let mockEmbeddingUseCase: jest.Mocked<IQueryEmbeddingUseCase>;
    let mockRetrievalRepo: jest.Mocked<ISemanticRetrievalPort>;
    let mockLexicalRepo: jest.Mocked<ILexicalRetrievalPort>;
    let mockGenerationRepo: jest.Mocked<IIndexGenerationRepositoryPort>;
    let mockSecurityPolicy: jest.Mocked<RetrievalSecurityPolicyService>;
    let mockReranker: jest.Mocked<ICrossEncoderRerankingPort>;

    const activeGen = {
      id: { value: 'gen-active-1' },
      profile: EmbeddingProfile.bgeM3DenseDefault(),
    } as unknown as IndexGeneration;

    beforeEach(() => {
      mockEmbeddingUseCase = {
        generateQueryEmbedding: jest.fn().mockResolvedValue({
          vector: VectorValues.create(sampleVector1024, 1024),
          dimensions: 1024,
          modelIdentifier: 'bge-m3',
          durationMs: 5,
          normalizedQuery: 'rodilla',
        }),
      };
      mockRetrievalRepo = {
        search: jest.fn().mockResolvedValue([]),
        countMatches: jest.fn().mockResolvedValue(0),
      };
      mockLexicalRepo = {
        search: jest.fn().mockResolvedValue([]),
        countMatches: jest.fn().mockResolvedValue(0),
      };
      mockGenerationRepo = {
        findById: jest.fn(),
        findActiveByTenantId: jest.fn().mockResolvedValue(activeGen),
        findLatestGenerationNumber: jest.fn(),
        listByTenantId: jest.fn(),
        save: jest.fn(),
        promoteGeneration: jest.fn(),
      };
      mockSecurityPolicy = {
        resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
        resolveAuthorizedDocumentIds: jest
          .fn()
          .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
      } as unknown as jest.Mocked<RetrievalSecurityPolicyService>;
      mockReranker = {
        rerank: jest.fn(),
      };
    });

    it('records semantic, lexical, and empty retrieval counts without prohibited labels', async () => {
      const metricsService = new AiMetricsService(undefined, { enabled: true });
      const service = new SecureSemanticSearchService(
        mockEmbeddingUseCase,
        mockRetrievalRepo,
        mockGenerationRepo,
        mockSecurityPolicy,
        { ...DEFAULT_AI_CONFIG, retrievalRerankerEnabled: false },
        new RetrievalObservabilityService(),
        mockLexicalRepo,
        undefined,
        new StructuredAiLoggerService(),
        metricsService,
      );

      mockRetrievalRepo.search.mockResolvedValueOnce([makeChunk('s1'), makeChunk('s2')]);
      mockRetrievalRepo.countMatches.mockResolvedValueOnce(2);
      await service.execute({
        query: 'semantic ok',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.SEMANTIC,
      });

      mockLexicalRepo.search.mockResolvedValueOnce([]);
      mockLexicalRepo.countMatches.mockResolvedValueOnce(0);
      await service.execute({
        query: 'lexical empty',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.KEYWORD,
      });

      const chunksSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS);
      expect(chunksSnap?.histogramSeries).toEqual([
        expect.objectContaining({
          labels: { stage: 'final', strategy: 'SEMANTIC', is_empty: 'false' },
          count: 1,
          sum: 2,
        }),
        expect.objectContaining({
          labels: { stage: 'final', strategy: 'KEYWORD', is_empty: 'true' },
          count: 1,
          sum: 0,
        }),
      ]);

      const prom = metricsService.renderPrometheusMetrics();
      expect(prom).not.toContain(tenantId);
      expect(prom).not.toContain(userId);
      expect(prom).not.toContain('doc-secret');
    });

    it('records hybrid candidate counts, fusion, rerank, partial fallback, and wall-clock duration under concurrent arms', async () => {
      const metricsService = new AiMetricsService(undefined, { enabled: true });
      const service = new SecureSemanticSearchService(
        mockEmbeddingUseCase,
        mockRetrievalRepo,
        mockGenerationRepo,
        mockSecurityPolicy,
        {
          ...DEFAULT_AI_CONFIG,
          retrievalRerankerEnabled: true,
          retrievalRerankerProvider: 'tei',
        },
        new RetrievalObservabilityService(),
        mockLexicalRepo,
        mockReranker,
        new StructuredAiLoggerService(),
        metricsService,
      );

      const c1 = makeChunk('h1', 0.9);
      const c2 = makeChunk('h2', 0.85);
      // Concurrent 45ms arms -> wall-clock should be ~45ms, NOT >= 90ms sum
      mockRetrievalRepo.search.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve([c1, c2]), 45)),
      );
      mockLexicalRepo.search.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve([c2]), 45)),
      );
      mockReranker.rerank.mockResolvedValueOnce([
        RerankedChunk.create({
          chunk: c1,
          rerankerScore: 0.99,
          originalRank: 1,
          finalRank: 1,
        }),
      ]);

      await service.execute({
        query: 'hybrid concurrent',
        topK: 1,
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.HYBRID,
      });

      const durSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS);
      const totalSeries = durSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'total' && s.labels.status === 'SUCCESS',
      );
      expect(totalSeries).toBeDefined();
      expect(totalSeries!.sum).toBeLessThan(85);

      const chunksSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS);
      expect(
        chunksSnap?.histogramSeries.find((s) => s.labels.stage === 'semantic_candidates')?.sum,
      ).toBe(2);
      expect(
        chunksSnap?.histogramSeries.find((s) => s.labels.stage === 'lexical_candidates')?.sum,
      ).toBe(1);
      expect(
        chunksSnap?.histogramSeries.find((s) => s.labels.stage === 'fusion_candidates')?.sum,
      ).toBe(2);
      expect(chunksSnap?.histogramSeries.find((s) => s.labels.stage === 'final')?.sum).toBe(1);

      // 2) Partial fallback when reranker fails & lexical arm fails
      metricsService.reset();
      mockRetrievalRepo.search.mockResolvedValueOnce([c1]);
      mockLexicalRepo.search.mockRejectedValueOnce(new Error('FTS error'));
      mockReranker.rerank.mockRejectedValueOnce(new Error('TEI unavailable'));

      await service.execute({
        query: 'hybrid partial fallback',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.HYBRID,
      });

      const fallbackDur = metricsService.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS);
      expect(
        fallbackDur?.histogramSeries.some(
          (s) => s.labels.stage === 'rerank' && s.labels.status === 'FALLBACK',
        ),
      ).toBe(true);
      expect(
        fallbackDur?.histogramSeries.some(
          (s) => s.labels.stage === 'total' && s.labels.status === 'PARTIAL_FALLBACK',
        ),
      ).toBe(true);
    });
  });
});
