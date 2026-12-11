/* eslint-disable no-console */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import { PrismaClient } from '@prisma/client';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../apps/api/src/ai/config/ai.config';
import { OllamaEmbeddingAdapter } from '../apps/api/src/ai/adapters/embedding/ollama-embedding.adapter';
import { OllamaLLMAdapter } from '../apps/api/src/ai/adapters/llm/ollama-llm.adapter';
import { CompositeDocumentParserAdapter } from '../apps/api/src/ai/adapters/parsers';
import { DeterministicBpeTokenizerAdapter } from '../apps/api/src/ai/adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { StructureAwareChunkerService } from '../apps/api/src/ai/services/chunking/structure-aware-chunker.service';
import {
  DeterministicDocumentNormalizerService,
  DeterministicLanguageDetectorService,
} from '../apps/api/src/ai/services/normalization';
import { QueryEmbeddingService } from '../apps/api/src/ai/services/retrieval/query-embedding.service';
import { RetrievalSecurityPolicyService } from '../apps/api/src/ai/services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../apps/api/src/ai/services/retrieval/secure-semantic-search.service';
import { RAGContextBuilderService } from '../apps/api/src/ai/services/rag/rag-context-builder.service';
import { GroundedGenerationService } from '../apps/api/src/ai/services/rag/grounded-generation.service';
import { CitationValidatorService } from '../apps/api/src/ai/services/rag/citation-validator.service';
import { RAGOrchestratorService } from '../apps/api/src/ai/services/rag/rag-orchestrator.service';
import { EVALUATION_CORPUS } from '../apps/api/src/ai/evaluation/corpus/evaluation-corpus';
import {
  BenchmarkRunArtifact,
  BenchmarkScenarioDefinition,
  DEFAULT_BENCHMARK_SCENARIOS,
  RagBenchmarkRunner,
  SYNTHETIC_BENCHMARK_QUERIES,
} from '../apps/api/src/ai/evaluation/benchmark';
import {
  PrismaIndexGenerationRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '../packages/core/src/ai/infrastructure/persistence/prisma/repositories';
import {
  EmbeddingProfile,
  NormalizationPolicy,
  PoolingStrategy,
  EmbeddingType,
  RetrievalSearchMode,
  VisibilityScope,
} from '../packages/core/src/ai';

const execFileAsync = promisify(execFile);

const BENCH_DB_URL =
  process.env.BENCH_DATABASE_URL ??
  'postgresql://kinergy_staging_admin:kinergy_staging_admin_password@127.0.0.1:5434/kinergy_bench?schema=public';

const BENCH_TENANT_ID = 'bench-tenant-ai119';

async function main(): Promise<void> {
  process.env.DATABASE_URL = BENCH_DB_URL;

  const aiConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    embeddingProvider: 'ollama',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    chatModel: 'qwen3:4b',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    chatMaxConcurrent: 2,
    embeddingMaxConcurrent: 2,
    retrievalSimilarityThreshold: 0.4,
    ollamaKeepAlive: process.env.AI_OLLAMA_KEEP_ALIVE,
    gpuTelemetryEnabled: true,
    resourceTelemetryEnabled: true,
  };

  const prisma = new PrismaClient({ datasources: { db: { url: BENCH_DB_URL } } });
  await prisma.$connect();

  const embeddingAdapter = new OllamaEmbeddingAdapter(aiConfig);
  const llmAdapter = new OllamaLLMAdapter(aiConfig);
  const parser = new CompositeDocumentParserAdapter();
  const langDetector = new DeterministicLanguageDetectorService();
  const normalizer = new DeterministicDocumentNormalizerService(langDetector);
  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const chunker = new StructureAwareChunkerService(tokenizer);

  const documentRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const generationRepo = new PrismaIndexGenerationRepository(prisma);
  const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);
  const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
  const queryEmbeddingSvc = new QueryEmbeddingService(embeddingAdapter, aiConfig);
  const securityPolicy = new RetrievalSecurityPolicyService(documentRepo);
  const searchService = new SecureSemanticSearchService(
    queryEmbeddingSvc,
    semanticRepo,
    generationRepo,
    securityPolicy,
    aiConfig,
    undefined,
    lexicalRepo,
  );
  const contextBuilder = new RAGContextBuilderService(tokenizer, aiConfig);
  const groundedGen = new GroundedGenerationService(llmAdapter, aiConfig);
  const citationValidator = new CitationValidatorService();
  const ragOrchestrator = new RAGOrchestratorService(
    searchService,
    contextBuilder,
    groundedGen,
    citationValidator,
    undefined,
    undefined,
    aiConfig,
  );

  // Resolve Ollama & Postgres versions
  const pgVerRows = await prisma.$queryRawUnsafe<Array<{ version: string }>>('SELECT version();');
  const pgVecRows = await prisma.$queryRawUnsafe<Array<{ extversion: string }>>(
    "SELECT extversion FROM pg_extension WHERE extname = 'vector';",
  );
  const pgVersionStr = `${(pgVerRows[0]?.version ?? '').split(' on ')[0]} (pgvector ${pgVecRows[0]?.extversion ?? 'unknown'})`;

  // Seed isolated bench tenant corpus (11 EVALUATION_CORPUS docs)
  console.log('[BASELINE] Seeding isolated EVALUATION_CORPUS into kinergy_bench...');
  await prisma.$executeRawUnsafe(
    `DELETE FROM "document_embeddings" WHERE "document_id" LIKE 'bench-doc-%';`,
  );
  await prisma.knowledgeChunk.deleteMany({ where: { tenantId: BENCH_TENANT_ID } });
  await prisma.knowledgeDocument.deleteMany({ where: { tenantId: BENCH_TENANT_ID } });
  await prisma.$executeRawUnsafe(
    `DELETE FROM "index_generations" WHERE "tenant_id" = $1;`,
    BENCH_TENANT_ID,
  );

  const profile = EmbeddingProfile.create({
    profileId: 'prof_bge-m3_1024_bench',
    provider: 'ollama',
    modelName: 'bge-m3',
    modelVersion: 'latest',
    modelDigest: 'local-bge-m3',
    dimensions: 1024,
    tokenizerIdentity: 'BAAI/bge-m3',
    normalizationPolicy: NormalizationPolicy.UNIT_L2,
    poolingStrategy: PoolingStrategy.CLS,
    embeddingType: EmbeddingType.DENSE,
  });

  await prisma.$executeRawUnsafe(
    `INSERT INTO "embedding_profiles" ("id", "profile_id", "provider", "model_name", "model_version", "model_digest", "dimensions", "tokenizer_identity", "normalization_policy", "pooling_strategy", "embedding_type", "created_at")
     VALUES ('prof-bench-1', $1, 'ollama', 'bge-m3', 'latest', 'local-bge-m3', 1024, 'BAAI/bge-m3', 'UNIT_L2', 'CLS', 'DENSE', NOW())
     ON CONFLICT ("profile_id") DO NOTHING;`,
    profile.profileId,
  );

  const genId = 'gen-bench-active-1';
  await prisma.$executeRawUnsafe(
    `INSERT INTO "index_generations" ("id", "tenant_id", "generation_number", "profile_id", "status", "version", "created_at", "activated_at")
     VALUES ($1, $2, 1, $3, 'ACTIVE'::"IndexGenerationStatus", 1, NOW(), NOW());`,
    genId,
    BENCH_TENANT_ID,
    profile.profileId,
  );

  const ingestionMetrics: Array<{
    id: string;
    format: string;
    bytes: number;
    chunks: number;
    parseMs: number;
    normMs: number;
    chunkMs: number;
    embedMs: number;
    persistMs: number;
    totalMs: number;
  }> = [];

  for (const item of EVALUATION_CORPUS) {
    const t0 = performance.now();
    const buf = item.getBuffer();

    const p0 = performance.now();
    const extracted = await parser.parse({
      tenantId: BENCH_TENANT_ID,
      documentId: `bench-doc-${item.id}`,
      documentVersionId: `bench-ver-${item.id}`,
      format: item.format,
      buffer: buf,
      originalFileName: item.name,
    });
    const parseMs = performance.now() - p0;

    const n0 = performance.now();
    const normalized = await normalizer.normalize(extracted);
    const normMs = performance.now() - n0;

    const c0 = performance.now();
    const chunks = await chunker.chunk(normalized);
    const chunkMs = performance.now() - c0;

    const e0 = performance.now();
    const vectors = await embeddingAdapter.generateBatchEmbeddings(chunks.map((c) => c.content));
    const embedMs = performance.now() - e0;

    const s0 = performance.now();
    const docId = `bench-doc-${item.id}`;
    const verId = `bench-ver-${item.id}`;
    await prisma.knowledgeDocument.create({
      data: {
        id: docId,
        tenantId: BENCH_TENANT_ID,
        title: item.name,
        uploadedBy: 'bench-user',
        visibilityScope: 'ALL_STAFF',
        category: 'BUSINESS_PROCEDURES',
        dataClassification: 'INTERNAL',
        approvalStatus: 'APPROVED_FOR_RAG',
        lifecycleStatus: 'ACTIVE',
        currentVersionId: verId,
        activeVersionId: verId,
      },
    });
    await prisma.documentVersion.create({
      data: {
        id: verId,
        documentId: docId,
        versionNumber: 1,
        status: 'ACTIVE',
        originalFileName: item.name,
        mimeType: item.mimeType,
        fileSize: buf.length,
        checksum: `chk-${item.id}`,
        storageKey: `bench/${item.name}`,
        language: item.expectedLanguage === 'en' ? 'en' : 'es',
        uploadedBy: 'bench-user',
      },
    });

    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i]!;
      const vec = vectors[i]!;
      const chunkRowId = `bench-chk-${item.id}-${i}`;
      await prisma.knowledgeChunk.create({
        data: {
          id: chunkRowId,
          tenantId: BENCH_TENANT_ID,
          documentId: docId,
          documentVersionId: verId,
          sequence: i,
          content: ch.content,
          tokenCount: ch.tokenCount,
          language: item.expectedLanguage === 'en' ? 'en' : 'es',
          provenance: {
            documentTitle: item.name,
            documentVersionNumber: 1,
            originalFileName: item.name,
            mimeType: item.mimeType,
            chunkSequence: i,
            pageNumber: ch.provenance.pageNumber ?? undefined,
          },
          metadata: { section: ch.provenance.sectionHierarchy?.[0] ?? item.name },
          checksum: ch.provenance.checksum,
        },
      });
      await prisma.$executeRawUnsafe(
        `INSERT INTO "document_embeddings" ("id", "chunk_id", "document_id", "document_version_id", "index_generation_id", "profile_id", "dimensions", "embedding", "content_fingerprint", "created_at")
         VALUES ($1, $2, $3, $4, $5, $6, 1024, $7::vector, $8, NOW());`,
        `bench-emb-${item.id}-${i}`,
        chunkRowId,
        docId,
        verId,
        genId,
        profile.profileId,
        `[${vec.join(',')}]`,
        ch.provenance.checksum,
      );
    }
    const persistMs = performance.now() - s0;
    const totalMs = performance.now() - t0;

    ingestionMetrics.push({
      id: item.id,
      format: item.format,
      bytes: buf.length,
      chunks: chunks.length,
      parseMs: Number(parseMs.toFixed(2)),
      normMs: Number(normMs.toFixed(2)),
      chunkMs: Number(chunkMs.toFixed(2)),
      embedMs: Number(embedMs.toFixed(2)),
      persistMs: Number(persistMs.toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
    });
  }

  console.log(`[BASELINE] Seeded ${ingestionMetrics.length} documents into kinergy_bench.`);

  const runner = new RagBenchmarkRunner({
    aiConfig,
    metadataDeps: {
      getPostgresVersion: async () => pgVersionStr,
    },
  });

  // Register live stage executors
  const queriesByClass = new Map(SYNTHETIC_BENCHMARK_QUERIES.map((q) => [q.id, q]));

  runner.registerExecutor('EMBEDDING', {
    async executeIteration({ scenario }) {
      const qKey = scenario.inputFixtureRef.split(':')[1] ?? 'Q-01';
      const q = queriesByClass.get(qKey) ?? SYNTHETIC_BENCHMARK_QUERIES[0]!;
      const t0 = performance.now();
      await queryEmbeddingSvc.generateQueryEmbedding({
        query: q.queryText,
      });
      return {
        stageDurationsMs: {
          queryEmbeddingMs: Number((performance.now() - t0).toFixed(2)),
        },
      };
    },
  });

  runner.registerExecutor('RETRIEVAL', {
    async executeIteration({ scenario, iterationIndex }) {
      const qList = (scenario.inputFixtureRef.split(':')[1] ?? 'Q-02').split(',');
      const qKey = qList[iterationIndex % qList.length]!;
      const q = queriesByClass.get(qKey) ?? SYNTHETIC_BENCHMARK_QUERIES[1]!;
      const mode =
        scenario.retrievalParams?.searchMode === 'HYBRID'
          ? RetrievalSearchMode.HYBRID
          : scenario.retrievalParams?.searchMode === 'KEYWORD'
            ? RetrievalSearchMode.KEYWORD
            : RetrievalSearchMode.SEMANTIC;

      const res = await searchService.execute({
        query: q.queryText,
        authContext: {
          tenantId: BENCH_TENANT_ID,
          userId: 'bench-user',
          roles: ['OWNER'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        topK: scenario.retrievalParams?.topK ?? 5,
        minSimilarity: scenario.retrievalParams?.minSimilarity ?? 0.4,
        searchMode: mode,
        requestId: `bench-ret-${iterationIndex}`,
      });
      return {
        retrievedChunkCount: res.chunks.length,
        stageDurationsMs: {
          queryEmbeddingMs: res.embeddingDurationMs,
          retrievalMs: res.executionDurationMs,
        },
      };
    },
  });

  runner.registerExecutor('GENERATION', {
    async executeIteration({ scenario }) {
      const isCold = scenario.generationParams?.executionState === 'COLD';
      if (isCold) {
        try {
          await execFileAsync('ollama', ['stop', 'qwen3:4b'], { timeout: 5000, windowsHide: true });
        } catch {
          // ignore if not loaded
        }
      }
      const t0 = performance.now();
      const res = await llmAdapter.generateText(
        'Responde en JSON {"answer":"...","grounded":true,"citedChunkIds":["chk-1"],"abstentionReason":null}: ¿Cuáles son los criterios de progresión estándar en sala de rehabilitación?',
        {
          systemPrompt: 'Eres Kinergy Intelligence. Responde brevemente en JSON válido.',
          temperature: scenario.generationParams?.temperature ?? 0.2,
          maxTokens: scenario.generationParams?.maxTokens ?? 256,
          format: 'json',
        },
      );
      return {
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
        stageDurationsMs: {
          generationMs: Number((performance.now() - t0).toFixed(2)),
        },
      };
    },
  });

  runner.registerExecutor('END_TO_END_RAG', {
    async executeIteration({ scenario, iterationIndex }) {
      const qKey = scenario.inputFixtureRef.split(':')[1] ?? 'Q-01';
      const q = queriesByClass.get(qKey) ?? SYNTHETIC_BENCHMARK_QUERIES[0]!;
      const ans = await ragOrchestrator.execute({
        query: q.queryText,
        authContext: {
          tenantId: BENCH_TENANT_ID,
          userId: 'bench-user',
          roles: ['OWNER'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        topK: scenario.retrievalParams?.topK ?? 5,
        minSimilarity: scenario.retrievalParams?.minSimilarity ?? 0.4,
        searchMode: RetrievalSearchMode.SEMANTIC,
        requestId: `bench-e2e-${iterationIndex}`,
      });
      return {
        grounded: ans.grounded,
        retrievedChunkCount: ans.metadata.retrievalCount,
      };
    },
  });

  const modelRef = DEFAULT_BENCHMARK_SCENARIOS[0]!.modelConfig;
  const baselineScenarios: BenchmarkScenarioDefinition[] = [
    // Context construction (Small, Medium, Large)
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'C-02-MEDIUM')!,
      scenarioId: 'C-01-SMALL',
      description: 'Isolated context construction with 2 chunks, 0 history turns.',
      contextParams: {
        maxTotalContextTokens: 4096,
        reservedCompletionTokens: 512,
        maxHistoryTurns: 0,
        maxHistoryTokens: 500,
        candidateChunkCount: 2,
      },
    },
    DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'C-02-MEDIUM')!,
    DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'C-03-OVERFLOW')!,

    // Query Embedding (Short, Medium, Long)
    {
      scenarioId: 'QE-01-SHORT',
      description: 'Short query embedding (Q-01) via bge-m3.',
      stage: 'EMBEDDING',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-01',
      datasetVersion: 'eval-corpus-v1-11docs',
      modelConfig: modelRef,
      concurrency: 1,
      warmUpCount: 3,
      measuredCount: 15,
      timeoutMs: 10_000,
      resourceConstraints: { maxConcurrency: 2 },
      methodologyVersion: 'ai-11.9.2-v1',
    },
    {
      scenarioId: 'QE-02-MEDIUM',
      description: 'Medium query embedding (Q-02) via bge-m3.',
      stage: 'EMBEDDING',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-02',
      datasetVersion: 'eval-corpus-v1-11docs',
      modelConfig: modelRef,
      concurrency: 1,
      warmUpCount: 3,
      measuredCount: 15,
      timeoutMs: 10_000,
      resourceConstraints: { maxConcurrency: 2 },
      methodologyVersion: 'ai-11.9.2-v1',
    },
    {
      scenarioId: 'QE-03-LONG',
      description: 'Long multi-clause query embedding (Q-03) via bge-m3.',
      stage: 'EMBEDDING',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-03',
      datasetVersion: 'eval-corpus-v1-11docs',
      modelConfig: modelRef,
      concurrency: 1,
      warmUpCount: 3,
      measuredCount: 15,
      timeoutMs: 10_000,
      resourceConstraints: { maxConcurrency: 2 },
      methodologyVersion: 'ai-11.9.2-v1',
    },

    // Retrieval (Semantic K=3, 5, 10; Keyword K=5; Hybrid K=5)
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'R-02-SEMANTIC')!,
      scenarioId: 'R-01-SEM-K3',
      datasetVersion: 'eval-corpus-v1-11docs',
      retrievalParams: {
        searchMode: 'SEMANTIC',
        topK: 3,
        minSimilarity: 0.4,
        rerankerEnabled: false,
      },
      warmUpCount: 2,
      measuredCount: 15,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'R-02-SEMANTIC')!,
      scenarioId: 'R-02-SEM-K5',
      datasetVersion: 'eval-corpus-v1-11docs',
      retrievalParams: {
        searchMode: 'SEMANTIC',
        topK: 5,
        minSimilarity: 0.4,
        rerankerEnabled: false,
      },
      warmUpCount: 2,
      measuredCount: 15,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'R-02-SEMANTIC')!,
      scenarioId: 'R-03-SEM-K10',
      datasetVersion: 'eval-corpus-v1-11docs',
      retrievalParams: {
        searchMode: 'SEMANTIC',
        topK: 10,
        minSimilarity: 0.4,
        rerankerEnabled: false,
      },
      warmUpCount: 2,
      measuredCount: 15,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'R-02-SEMANTIC')!,
      scenarioId: 'R-05-LEX-K5',
      datasetVersion: 'eval-corpus-v1-11docs',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-08',
      retrievalParams: {
        searchMode: 'KEYWORD',
        topK: 5,
        minSimilarity: 0.4,
        rerankerEnabled: false,
      },
      warmUpCount: 2,
      measuredCount: 15,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'R-06-HYBRID')!,
      scenarioId: 'R-06-HYBRID-K5',
      datasetVersion: 'eval-corpus-v1-11docs',
      retrievalParams: {
        searchMode: 'HYBRID',
        topK: 5,
        minSimilarity: 0.4,
        rerankerEnabled: false,
      },
      warmUpCount: 2,
      measuredCount: 15,
    },

    // Generation (Short, Medium, Long, Cold)
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'G-02-WARM')!,
      scenarioId: 'G-01-SHORT',
      generationParams: {
        temperature: 0.2,
        maxTokens: 128,
        contextWindow: 4096,
        streaming: false,
        executionState: 'WARM',
      },
      warmUpCount: 2,
      measuredCount: 5,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'G-02-WARM')!,
      scenarioId: 'G-02-MEDIUM',
      warmUpCount: 2,
      measuredCount: 5,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'G-02-WARM')!,
      scenarioId: 'G-03-LONG',
      generationParams: {
        temperature: 0.2,
        maxTokens: 512,
        contextWindow: 4096,
        streaming: false,
        executionState: 'WARM',
      },
      warmUpCount: 2,
      measuredCount: 5,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'G-05-COLD')!,
      measuredCount: 3,
    },

    // End-to-End RAG
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'CON-02-RAG-E2E')!,
      scenarioId: 'E2E-01-SIMPLE',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-01',
      concurrency: 1,
      warmUpCount: 1,
      measuredCount: 5,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'CON-02-RAG-E2E')!,
      scenarioId: 'E2E-02-COMPLEX',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-03',
      concurrency: 1,
      warmUpCount: 1,
      measuredCount: 5,
    },
    {
      ...DEFAULT_BENCHMARK_SCENARIOS.find((s) => s.scenarioId === 'CON-02-RAG-E2E')!,
      scenarioId: 'E2E-03-ABSTENTION',
      inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-07',
      concurrency: 1,
      warmUpCount: 1,
      measuredCount: 5,
    },
  ];

  console.log(`[BASELINE] Executing ${baselineScenarios.length} scenarios...`);
  const artifact: BenchmarkRunArtifact = await runner.runScenarios(baselineScenarios, {
    maxDurationMs: 240_000,
  });

  const outDir = path.resolve('docs/ai/performance/artifacts');
  fs.mkdirSync(outDir, { recursive: true });
  const artifactPath = path.join(outDir, 'AI-11.9-INITIAL-BASELINE.json');
  const ingestionPath = path.join(outDir, 'AI-11.9-INITIAL-INGESTION-BASELINE.json');

  fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2), 'utf8');
  fs.writeFileSync(
    ingestionPath,
    JSON.stringify({ tenantId: BENCH_TENANT_ID, documents: ingestionMetrics }, null, 2),
    'utf8',
  );

  console.log(`[BASELINE] Saved artifact: ${artifactPath}`);
  console.log(`[BASELINE] Saved ingestion artifact: ${ingestionPath}`);

  // Print concise summary table
  for (const r of artifact.results) {
    console.log(
      `${r.scenario.scenarioId.padEnd(20)} | ok=${r.summary.successCount}/${r.summary.sampleCount} | p50=${r.summary.medianMs}ms | p95=${r.summary.p95Ms}ms | mean=${r.summary.meanMs}ms | rps=${r.summary.throughputPerSec}`,
    );
  }

  // Cleanup isolated bench tenant data
  await prisma.$executeRawUnsafe(
    `DELETE FROM "document_embeddings" WHERE "document_id" LIKE 'bench-doc-%';`,
  );
  await prisma.knowledgeChunk.deleteMany({ where: { tenantId: BENCH_TENANT_ID } });
  await prisma.knowledgeDocument.deleteMany({ where: { tenantId: BENCH_TENANT_ID } });
  await prisma.$executeRawUnsafe(
    `DELETE FROM "index_generations" WHERE "tenant_id" = $1;`,
    BENCH_TENANT_ID,
  );
  await prisma.$disconnect();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
