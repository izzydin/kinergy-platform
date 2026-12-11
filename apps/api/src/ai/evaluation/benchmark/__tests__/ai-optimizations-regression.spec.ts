import {
  EmbeddingProfile,
  EmbeddingType,
  IncompleteIndexGenerationException,
  IndexGeneration,
  NormalizationPolicy,
  PoolingStrategy,
  RetrievalCriteria,
  RetrievalQuery,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { PrismaSemanticRetrievalRepository } from '@kinergy-platform/core/server';
import { OllamaEmbeddingAdapter } from '../../../adapters/embedding/ollama-embedding.adapter';
import { OllamaLLMAdapter } from '../../../adapters/llm/ollama-llm.adapter';
import { VectorIndexingOrchestratorService } from '../../../services/indexing/vector-indexing-orchestrator.service';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';

describe('AI-11.9.10: Approved RAG Performance Optimizations Regression Suite', () => {
  describe('OPT-1: PrismaSemanticRetrievalRepository HNSW Query Structure', () => {
    it('executes inside $transaction with SET LOCAL hnsw.iterative_scan and inner HNSW ORDER BY', async () => {
      const executedSqls: string[] = [];
      const mockTx = {
        $executeRawUnsafe: jest.fn(async (sql: string) => {
          executedSqls.push(sql);
          return 0;
        }),
        $queryRawUnsafe: jest.fn(async (sql: string) => {
          executedSqls.push(sql);
          return [];
        }),
      };
      const mockPrisma = {
        $transaction: jest.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
        $queryRawUnsafe: jest.fn(),
      };

      const repo = new PrismaSemanticRetrievalRepository(mockPrisma as never);
      const query = RetrievalQuery.create({
        query: 'criterios de progresión',
        criteria: RetrievalCriteria.create({
          tenantId: 'tenant-1',
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        }),
        topK: 5,
        minSimilarity: SimilarityScore.create(0.4),
      });

      const vec = new Array<number>(1024).fill(1 / Math.sqrt(1024));
      const res = await repo.search(vec, query);

      expect(res).toEqual([]);
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(executedSqls[0]).toContain('SET LOCAL hnsw.iterative_scan = relaxed_order');
      expect(executedSqls[1]).toContain('ORDER BY (de."embedding" <=> $1::vector) ASC LIMIT');
      expect(executedSqls[1]).toContain(
        'ORDER BY "hnsw_ranked"."distance" ASC, "hnsw_ranked"."id" ASC',
      );
      expect(executedSqls[1]).toContain('ig."tenant_id" = $2');
      expect(executedSqls[1]).toContain('kd."deleted_at" IS NULL');
    });
  });

  describe('OPT-2: VectorIndexingOrchestratorService Fail-Closed on Zero Embeddings', () => {
    it('throws IncompleteIndexGenerationException and records job failure when 0 embeddings succeed', async () => {
      const profile = EmbeddingProfile.create({
        profileId: 'prof_bge-m3_1024_test',
        provider: 'ollama',
        modelName: 'bge-m3',
        modelVersion: 'latest',
        modelDigest: 'digest-1',
        dimensions: 1024,
        tokenizerIdentity: 'BAAI/bge-m3',
        normalizationPolicy: NormalizationPolicy.UNIT_L2,
        poolingStrategy: PoolingStrategy.CLS,
        embeddingType: EmbeddingType.DENSE,
      });
      const generation = IndexGeneration.create({
        id: 'gen-1',
        tenantId: 'tenant-1',
        generationNumber: 1,
        profile,
      });
      generation.startBuilding();
      const doc = {
        id: 'doc-1',
        tenantId: 'tenant-1',
        isDeleted: () => false,
        isApprovedForRag: () => true,
        isEligibleForIndexing: () => true,
        isEligibleForRetrieval: () => true,
        getVersionById: () => ({ id: 'ver-1', status: 'ACTIVE' }),
        lifecycleStatus: 'ACTIVE',
        approvalStatus: 'APPROVED_FOR_RAG',
        visibilityScope: 'ALL_STAFF',
        category: 'BUSINESS_PROCEDURES',
        dataClassification: 'INTERNAL',
        activeVersionId: 'ver-1',
      };
      const chunk = {
        id: 'chk-1',
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        sequence: 0,
        content: 'Contenido de prueba',
        tokenCount: 5,
      };

      const generationRepo = {
        findActiveByTenant: jest.fn(async () => generation),
        findActiveByTenantId: jest.fn(async () => generation),
        findById: jest.fn(async () => generation),
        save: jest.fn(async (g: unknown) => g),
      };
      const vectorStore = {
        findIndexedChunkIds: jest.fn(async () => new Set<string>()),
        findByDocumentVersionId: jest.fn(async () => []),
      };
      const jobRepo = {
        findActiveByScope: jest.fn(async () => null),
        findByScopeAndGeneration: jest.fn(async () => null),
        claimExecution: jest.fn(async () => true),
        claimJob: jest.fn(async () => ({
          id: 'vec-job-1',
          processedChunks: 0,
          failedChunks: 0,
          totalChunks: 1,
          batchSize: 10,
          status: 'RUNNING',
          setTotalChunks: jest.fn(),
          complete: jest.fn(),
          fail: jest.fn(),
        })),
        create: jest.fn(async (j: unknown) => j),
        save: jest.fn(async (j: unknown) => j),
      };
      const chunkRepo = {
        findByVersionId: jest.fn(async () => [chunk]),
      };
      const pipelineService = {
        calculateProcessingFingerprint: jest.fn(() => 'fp-1'),
        generateEmbeddings: jest.fn(async () => ({
          documentId: 'doc-1',
          documentVersionId: 'ver-1',
          generationId: 'gen-1',
          profileId: profile.profileId,
          totalChunksRequested: 1,
          successfulEmbeddings: [],
          failedChunks: [
            {
              chunkId: chunk.id,
              sequence: 0,
              errorCode: 'EMBEDDING_FAILED',
              errorMessage: 'Ollama unreachable',
              retryAttempts: 3,
              permanent: true,
            },
          ],
          batchCount: 1,
          totalDurationMs: 100,
          totalTokensProcessed: 0,
          retryCount: 3,
        })),
      };
      const docRepo = {
        findById: jest.fn(async () => doc),
      };
      const prisma = {
        $transaction: jest.fn(async (cb: (tx: unknown) => Promise<void>) =>
          cb({
            $executeRawUnsafe: jest.fn(),
            indexGeneration: { update: jest.fn() },
            vectorIndexingJob: { update: jest.fn() },
          }),
        ),
        $queryRawUnsafe: jest.fn(),
      };

      const orchestrator = new VectorIndexingOrchestratorService(
        generationRepo as never,
        vectorStore as never,
        jobRepo as never,
        chunkRepo as never,
        pipelineService as never,
        DEFAULT_AI_CONFIG,
        prisma as never,
        docRepo as never,
      );

      await expect(
        orchestrator.indexDocumentVersion({
          tenantId: 'tenant-1',
          documentId: 'doc-1',
          versionId: 'ver-1',
        }),
      ).rejects.toThrow(IncompleteIndexGenerationException);

      expect(jobRepo.save).toHaveBeenCalled();
    });
  });

  describe('OPT-4: Configurable Ollama keep_alive', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('includes keep_alive in /api/generate and /api/embed payloads when configured', async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedBodies.push(body);
        if (url.endsWith('/api/generate')) {
          return new Response(
            JSON.stringify({
              response: '{"ok":true}',
              done: true,
              prompt_eval_count: 5,
              eval_count: 3,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            model: 'bge-m3:latest',
            embeddings: [new Array<number>(1024).fill(1 / Math.sqrt(1024))],
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const cfg = { ...DEFAULT_AI_CONFIG, enabled: true, ollamaKeepAlive: '30m' };
      const llm = new OllamaLLMAdapter(cfg);
      const emb = new OllamaEmbeddingAdapter(cfg);

      await llm.generateText('hola');
      await emb.generateEmbedding('hola');

      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]!.keep_alive).toBe('30m');
      expect(capturedBodies[1]!.keep_alive).toBe('30m');
    });
  });
});
