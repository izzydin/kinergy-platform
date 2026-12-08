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
  ReciprocalRankFusion,
  RerankedChunk,
  RetrievalDatabaseException,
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
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

interface CapturedLogEntry {
  level: 'log' | 'warn' | 'error' | 'debug';
  message: string;
  event: AiStructuredLogEvent;
}

function createCapturingLogger(): {
  structuredLogger: StructuredAiLoggerService;
  entries: CapturedLogEntry[];
} {
  const entries: CapturedLogEntry[] = [];
  const capture = (level: CapturedLogEntry['level']) => (message: string) => {
    entries.push({
      level,
      message,
      event: JSON.parse(message) as AiStructuredLogEvent,
    });
  };

  const port: ILoggerPort = {
    log: jest.fn(capture('log')),
    warn: jest.fn(capture('warn')),
    error: jest.fn(capture('error')),
    debug: jest.fn(capture('debug')),
  };

  return {
    structuredLogger: new StructuredAiLoggerService(port),
    entries,
  };
}

const VALID_SHA256 = 'a591a6d40bf420404a011733cfb7b190d62c65bf0bcda32b57b277d9ad9f146e';

function makeChunk(id: string, content: string, similarity = 0.91): RetrievedChunk {
  const provenance = RetrievalProvenance.create({
    documentTitle: 'Manual Clinico',
    documentVersionNumber: 1,
    originalFileName: 'manual.pdf',
    mimeType: 'application/pdf',
    chunkSequence: 1,
    pageNumber: 3,
    language: 'es',
  });

  return RetrievedChunk.create({
    id: `uuid-${id}`,
    chunkId: ChunkId.fromString(id),
    documentId: `doc-secret-${id}`,
    documentVersionId: `ver-${id}`,
    indexGenerationId: 'gen-active-1',
    content,
    tokenCount: 25,
    similarity: SimilarityScore.create(similarity),
    distance: 1 - similarity,
    provenance,
  });
}

function makeDocumentChunk(sequence: number, content: string): DocumentChunk {
  const provenance = ChunkProvenance.create({
    documentId: 'doc-ingest-secret-42',
    documentVersionId: 'ver-ingest-1',
    chunkIndex: sequence,
    pageNumber: 1,
    sectionHierarchy: ['Protocolo'],
    sourceBlockIds: [`blk-${sequence}`],
    language: 'es',
    checksum: VALID_SHA256,
    configurationVersion: 'v1-target450',
  });

  return DocumentChunk.create({
    id: `chunk-ingest-${sequence}`,
    documentId: 'doc-ingest-secret-42',
    documentVersionId: 'ver-ingest-1',
    sequence,
    content,
    tokenCount: 30,
    language: 'es',
    provenance,
  });
}

describe('Embedding and Retrieval Structured Logging (AI-11.1.06)', () => {
  const sampleVector1024 = new Array(1024).fill(0.03125);
  const tenantId = 'tenant-secret-clinic-77';
  const userId = 'user-secret-physio-99';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('QueryEmbeddingService and EmbeddingGenerationPipelineService', () => {
    it('logs successful query embedding with correlation, duration, itemCount=1, and excludes query/vector content', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockProvider: jest.Mocked<IEmbeddingProviderPort> = {
        generateEmbedding: jest.fn().mockResolvedValue(sampleVector1024),
        generateBatchEmbeddings: jest.fn(),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3:latest'),
        getDimensions: jest.fn().mockReturnValue(1024),
      };

      const service = new QueryEmbeddingService(
        mockProvider,
        {
          ...DEFAULT_AI_CONFIG,
          embeddingProvider: 'ollama',
          embeddingDimensions: 1024,
        },
        structuredLogger,
      );

      const sensitiveQuery = 'Paciente Maria Lopez lesion ligamento cruzado anterior';

      await CorrelationContext.run(
        {
          correlationId: 'corr-emb-query-1',
          requestId: 'req-emb-query-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () =>
          service.generateQueryEmbedding({
            query: sensitiveQuery,
            expectedDimensions: 1024,
          }),
      );

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.embedding.started',
        'ai.embedding.completed',
      ]);

      const started = entries[0]!.event;
      const completed = entries[1]!.event;

      expect(started.correlationId).toBe('corr-emb-query-1');
      expect(started.operation).toBe('embedding.query');
      expect(started.provider).toBe('ollama');
      expect(started.model).toBe('bge-m3:latest');
      expect(started.itemCount).toBe(1);

      expect(completed.status).toBe('SUCCESS');
      expect(completed.operation).toBe('embedding.query');
      expect(completed.provider).toBe('ollama');
      expect(completed.model).toBe('bge-m3:latest');
      expect(completed.itemCount).toBe(1);
      expect(completed.durationMs).toBeGreaterThanOrEqual(0);

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Maria Lopez');
      expect(serialized).not.toContain('ligamento cruzado');
      expect(serialized).not.toContain('0.03125');
    });

    it('logs ai.embedding.failed on embedding provider failure and provider timeout', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockProvider: jest.Mocked<IEmbeddingProviderPort> = {
        generateEmbedding: jest
          .fn()
          .mockRejectedValueOnce(new EmbeddingProviderUnavailableException('Ollama down'))
          .mockRejectedValueOnce(new ProviderTimeoutException('Embedding timeout after 10s')),
        generateBatchEmbeddings: jest.fn(),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3:latest'),
        getDimensions: jest.fn().mockReturnValue(1024),
      };

      const service = new QueryEmbeddingService(
        mockProvider,
        {
          ...DEFAULT_AI_CONFIG,
          embeddingProvider: 'ollama',
          embeddingDimensions: 1024,
        },
        structuredLogger,
      );

      await expect(
        service.generateQueryEmbedding({ query: 'Consulta', maxRetries: 0 }),
      ).rejects.toThrow();

      await expect(
        service.generateQueryEmbedding({ query: 'Consulta timeout', maxRetries: 0 }),
      ).rejects.toThrow();

      const failures = entries.filter((e) => e.event.event === 'ai.embedding.failed');
      expect(failures).toHaveLength(2);
      expect(failures[0]!.event.status).toBe('FAILED');
      expect(failures[0]!.event.errorCategory).toBe('PROVIDER_UNAVAILABLE');
      expect(failures[1]!.event.status).toBe('FAILED');
      expect(failures[1]!.event.errorCategory).toBe('PROVIDER_TIMEOUT');
      expect(failures[1]!.event.errorCode).toBe('PROVIDER_TIMEOUT');
    });

    it('logs batch document embedding with batchSize, batchCount, itemCount, and excludes tenant/doc/chunk text', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockProvider: jest.Mocked<IEmbeddingProviderPort> = {
        generateEmbedding: jest.fn(),
        generateBatchEmbeddings: jest
          .fn()
          .mockResolvedValueOnce([sampleVector1024, sampleVector1024])
          .mockResolvedValueOnce([sampleVector1024]),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3'),
        getDimensions: jest.fn().mockReturnValue(1024),
      };

      const pipeline = new EmbeddingGenerationPipelineService(
        mockProvider,
        {
          ...DEFAULT_AI_CONFIG,
          embeddingProvider: 'ollama',
          embeddingBatchSize: 2,
        },
        structuredLogger,
      );

      const chunks = [
        makeDocumentChunk(0, 'Contenido secreto clinico chunk 0'),
        makeDocumentChunk(1, 'Contenido secreto clinico chunk 1'),
        makeDocumentChunk(2, 'Contenido secreto clinico chunk 2'),
      ];

      await CorrelationContext.run(
        {
          correlationId: 'corr-ingest-emb-1',
          requestId: 'req-ingest-emb-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'WORKER',
        },
        () =>
          pipeline.generateEmbeddings({
            tenantId,
            documentId: 'doc-ingest-secret-42',
            documentVersionId: 'ver-ingest-1',
            generationId: 'gen-1',
            profile: EmbeddingProfile.bgeM3DenseDefault(),
            chunks,
            batchSize: 2,
          }),
      );

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.embedding.started',
        'ai.embedding.completed',
      ]);

      const completed = entries[1]!.event;
      expect(completed.service).toBe('kinergy-worker');
      expect(completed.correlationId).toBe('corr-ingest-emb-1');
      expect(completed.operation).toBe('embedding.document');
      expect(completed.provider).toBe('ollama');
      expect(completed.model).toBe('bge-m3');
      expect(completed.batchSize).toBe(2);
      expect(completed.batchCount).toBe(2);
      expect(completed.itemCount).toBe(3);
      expect(completed.status).toBe('SUCCESS');
      expect(completed.durationMs).toBeGreaterThanOrEqual(0);

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Contenido secreto clinico');
      expect(serialized).not.toContain('doc-ingest-secret-42');
      expect(serialized).not.toContain(tenantId);
      expect(serialized).not.toContain('0.03125');
    });
  });

  describe('SecureSemanticSearchService retrieval, fusion, and reranking logging', () => {
    let mockEmbeddingUseCase: jest.Mocked<IQueryEmbeddingUseCase>;
    let mockRetrievalRepo: jest.Mocked<ISemanticRetrievalPort>;
    let mockLexicalRepo: jest.Mocked<ILexicalRetrievalPort>;
    let mockGenerationRepo: jest.Mocked<IIndexGenerationRepositoryPort>;
    let mockSecurityPolicy: jest.Mocked<RetrievalSecurityPolicyService>;
    let mockReranker: jest.Mocked<ICrossEncoderRerankingPort> & { getModelName: jest.Mock };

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
          durationMs: 10,
          normalizedQuery: 'rehabilitacion',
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
        getModelName: jest.fn().mockReturnValue('BAAI/bge-reranker-m3'),
      };
    });

    it('logs successful semantic retrieval and distinguishes empty results without emitting errors', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const chunk = makeChunk('chk-sem-1', 'Texto secreto clinico de rodilla');
      mockRetrievalRepo.search.mockResolvedValueOnce([chunk]).mockResolvedValueOnce([]);
      mockRetrievalRepo.countMatches.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      const service = new SecureSemanticSearchService(
        mockEmbeddingUseCase,
        mockRetrievalRepo,
        mockGenerationRepo,
        mockSecurityPolicy,
        {
          ...DEFAULT_AI_CONFIG,
          retrievalSearchMode: 'SEMANTIC',
          retrievalRerankerEnabled: false,
        },
        new RetrievalObservabilityService(),
        mockLexicalRepo,
        undefined,
        structuredLogger,
      );

      await CorrelationContext.run(
        {
          correlationId: 'corr-sem-1',
          requestId: 'req-sem-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () =>
          service.execute({
            query: 'Consulta secreta paciente X',
            authContext: {
              tenantId,
              userId,
              roles: ['Trainer'],
              allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            },
            searchMode: RetrievalSearchMode.SEMANTIC,
          }),
      );

      const firstRunEvents = entries.map((e) => e.event);
      expect(firstRunEvents.map((e) => `${e.event}:${e.operation}`)).toEqual([
        'ai.retrieval.started:retrieval.search',
        'ai.retrieval.completed:retrieval.semantic',
        'ai.retrieval.completed:retrieval.search',
      ]);
      expect(firstRunEvents[2]!.status).toBe('SUCCESS');
      expect(firstRunEvents[2]!.resultCount).toBe(1);
      expect(firstRunEvents[2]!.isEmpty).toBe(false);
      expect(firstRunEvents[2]!.rerankingEnabled).toBe(false);
      expect(firstRunEvents[2]!.correlationId).toBe('corr-sem-1');

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Consulta secreta paciente X');
      expect(serialized).not.toContain('Texto secreto clinico de rodilla');
      expect(serialized).not.toContain(tenantId);
      expect(serialized).not.toContain(userId);
      expect(serialized).not.toContain('doc-secret-');

      // Second run: empty result set
      entries.length = 0;
      await service.execute({
        query: 'Sin coincidencias',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.SEMANTIC,
      });

      expect(entries.some((e) => e.event.event === 'ai.retrieval.failed')).toBe(false);
      const finalEmpty = entries[entries.length - 1]!.event;
      expect(finalEmpty.event).toBe('ai.retrieval.completed');
      expect(finalEmpty.status).toBe('EMPTY');
      expect(finalEmpty.isEmpty).toBe(true);
      expect(finalEmpty.resultCount).toBe(0);
    });

    it('logs lexical retrieval failure without inventing a model identifier and marks degraded hybrid fallback when one arm fails', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      mockLexicalRepo.search.mockRejectedValue(new Error('PostgreSQL ts_query syntax failure'));
      mockRetrievalRepo.search.mockResolvedValue([makeChunk('chk-sem-fallback', 'Evidencia')]);

      const service = new SecureSemanticSearchService(
        mockEmbeddingUseCase,
        mockRetrievalRepo,
        mockGenerationRepo,
        mockSecurityPolicy,
        {
          ...DEFAULT_AI_CONFIG,
          retrievalRerankerEnabled: false,
        },
        new RetrievalObservabilityService(),
        mockLexicalRepo,
        undefined,
        structuredLogger,
      );

      // Pure KEYWORD failure
      await expect(
        service.execute({
          query: 'busqueda lexical',
          authContext: {
            tenantId,
            userId,
            roles: ['Trainer'],
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          },
          searchMode: RetrievalSearchMode.KEYWORD,
        }),
      ).rejects.toThrow(RetrievalDatabaseException);

      const keywordFail = entries.find(
        (e) => e.event.event === 'ai.retrieval.failed' && e.event.operation === 'retrieval.lexical',
      );
      expect(keywordFail).toBeDefined();
      expect(keywordFail!.event.provider).toBe('postgresql');
      expect('model' in keywordFail!.event).toBe(false);

      // HYBRID with lexical arm failing and semantic arm succeeding -> degraded=true
      entries.length = 0;
      const hybridResult = await service.execute({
        query: 'busqueda hibrida degradada',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.HYBRID,
      });

      expect(hybridResult.count).toBe(1);
      const armFailure = entries.find(
        (e) => e.event.event === 'ai.retrieval.failed' && e.event.operation === 'retrieval.lexical',
      );
      expect(armFailure).toBeDefined();
      expect(armFailure!.event.level).toBe('WARN');
      expect(armFailure!.event.degraded).toBe(true);

      const finalHybrid = entries[entries.length - 1]!.event;
      expect(finalHybrid.operation).toBe('retrieval.search');
      expect(finalHybrid.status).toBe('SUCCESS');
      expect(finalHybrid.degraded).toBe(true);
      expect(finalHybrid.level).toBe('WARN');
    });

    it('logs fusion failure and does not log reranking as executed when fusion throws', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      mockRetrievalRepo.search.mockResolvedValue([makeChunk('chk-1', 'Texto 1')]);
      mockLexicalRepo.search.mockResolvedValue([makeChunk('chk-2', 'Texto 2')]);
      jest.spyOn(ReciprocalRankFusion, 'fuse').mockImplementation(() => {
        throw new Error('RRF scoring invariant failure');
      });

      const service = new SecureSemanticSearchService(
        mockEmbeddingUseCase,
        mockRetrievalRepo,
        mockGenerationRepo,
        mockSecurityPolicy,
        {
          ...DEFAULT_AI_CONFIG,
          retrievalRerankerEnabled: true,
        },
        new RetrievalObservabilityService(),
        mockLexicalRepo,
        mockReranker,
        structuredLogger,
      );

      await expect(
        service.execute({
          query: 'fusion failure test',
          authContext: {
            tenantId,
            userId,
            roles: ['Trainer'],
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          },
          searchMode: RetrievalSearchMode.HYBRID,
        }),
      ).rejects.toThrow('RRF scoring invariant failure');

      expect(
        entries.some(
          (e) =>
            e.event.event === 'ai.retrieval.failed' && e.event.operation === 'retrieval.fusion',
        ),
      ).toBe(true);
      expect(entries.some((e) => e.event.operation === 'retrieval.rerank')).toBe(false);
    });

    it('logs reranking success and optional reranking fallback failure accurately', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const chunk1 = makeChunk('chk-r1', 'Texto rerank 1', 0.85);
      mockRetrievalRepo.search.mockResolvedValue([chunk1]);
      mockLexicalRepo.search.mockResolvedValue([chunk1]);

      // 1) Rerank succeeds
      mockReranker.rerank.mockResolvedValueOnce([
        RerankedChunk.create({
          chunk: chunk1,
          rerankerScore: 0.98,
          originalRank: 1,
          finalRank: 1,
        }),
      ]);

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
        structuredLogger,
      );

      await service.execute({
        query: 'rerank success',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.HYBRID,
      });

      const rerankDone = entries.find(
        (e) =>
          e.event.event === 'ai.retrieval.completed' && e.event.operation === 'retrieval.rerank',
      );
      expect(rerankDone).toBeDefined();
      expect(rerankDone!.event.provider).toBe('tei');
      expect(rerankDone!.event.model).toBe('BAAI/bge-reranker-m3');
      expect(rerankDone!.event.rerankingEnabled).toBe(true);
      expect(rerankDone!.event.resultCount).toBe(1);

      // 2) Rerank fails -> optional fallback recorded, overall retrieval still returns RRF result with degraded=true
      entries.length = 0;
      mockReranker.rerank.mockRejectedValueOnce(new Error('TEI reranker unavailable'));

      const fallbackRes = await service.execute({
        query: 'rerank fallback',
        authContext: {
          tenantId,
          userId,
          roles: ['Trainer'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        searchMode: RetrievalSearchMode.HYBRID,
      });

      expect(fallbackRes.count).toBe(1);
      const rerankFail = entries.find(
        (e) => e.event.event === 'ai.retrieval.failed' && e.event.operation === 'retrieval.rerank',
      );
      expect(rerankFail).toBeDefined();
      expect(rerankFail!.event.level).toBe('WARN');
      expect(rerankFail!.event.degraded).toBe(true);

      const finalHybrid = entries[entries.length - 1]!.event;
      expect(finalHybrid.operation).toBe('retrieval.search');
      expect(finalHybrid.status).toBe('SUCCESS');
      expect(finalHybrid.degraded).toBe(true);
    });
  });
});
