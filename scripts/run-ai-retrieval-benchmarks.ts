/* eslint-disable no-console */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import { PrismaClient } from '@prisma/client';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../apps/api/src/ai/config/ai.config';
import { OllamaEmbeddingAdapter } from '../apps/api/src/ai/adapters/embedding/ollama-embedding.adapter';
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
import { EVALUATION_CORPUS } from '../apps/api/src/ai/evaluation/corpus/evaluation-corpus';
import {
  computeBenchmarkStatistics,
  collectBenchmarkEnvironmentMetadata,
  SYNTHETIC_BENCHMARK_QUERIES,
  BenchmarkObservation,
} from '../apps/api/src/ai/evaluation/benchmark';
import {
  PrismaIndexGenerationRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '../packages/core/src/ai/infrastructure/persistence/prisma/repositories';
import {
  ReciprocalRankFusion,
  RetrievalCriteria,
  RetrievalQuery,
  RetrievalSearchMode,
  SimilarityScore,
  VisibilityScope,
} from '../packages/core/src/ai';

const execFileAsync = promisify(execFile);

const BENCH_DB_URL =
  process.env.BENCH_DATABASE_URL ??
  'postgresql://kinergy_staging_admin:kinergy_staging_admin_password@127.0.0.1:5434/kinergy_bench?schema=public';

const TENANT_EVAL = 'bench-ret-eval';
const TENANT_5K = 'bench-ret-5k';
const TENANT_20K = 'bench-ret-20k';

class SeededRng {
  private s: number;
  constructor(seed: number) {
    this.s = seed;
  }
  public nextFloat(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  public nextGaussian(): number {
    let u = 0;
    let v = 0;
    while (u === 0) u = this.nextFloat();
    while (v === 0) v = this.nextFloat();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }
}

function generateNormalizedVector(rng: SeededRng, dims = 1024): number[] {
  const vec = new Array<number>(dims);
  let sumSq = 0;
  for (let i = 0; i < dims; i++) {
    const val = rng.nextGaussian();
    vec[i] = val;
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq);
  for (let i = 0; i < dims; i++) {
    vec[i] = Number((vec[i]! / norm).toFixed(6));
  }
  return vec;
}

async function measureSeries(
  warmUpCount: number,
  measuredCount: number,
  concurrency: number,
  fn: (
    idx: number,
    isWarmUp: boolean,
  ) => Promise<{
    stageDurationsMs?: Record<string, number>;
    retrievedChunkCount?: number;
    includedChunkCount?: number;
  }>,
) {
  const observations: BenchmarkObservation[] = [];
  for (let i = 0; i < warmUpCount; i++) {
    const t0 = performance.now();
    try {
      const res = await fn(i, true);
      observations.push({
        iterationIndex: i,
        isWarmUp: true,
        status: 'SUCCESS',
        startedAtIso: new Date().toISOString(),
        durationMs: Number((performance.now() - t0).toFixed(2)),
        stageDurationsMs: res.stageDurationsMs,
        retrievedChunkCount: res.retrievedChunkCount,
        includedChunkCount: res.includedChunkCount,
      });
    } catch (err: unknown) {
      observations.push({
        iterationIndex: i,
        isWarmUp: true,
        status: 'FAILED',
        startedAtIso: new Date().toISOString(),
        durationMs: Number((performance.now() - t0).toFixed(2)),
        sanitizedError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const wallStart = performance.now();
  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= measuredCount) return;
      const t0 = performance.now();
      try {
        const res = await fn(idx, false);
        observations.push({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs: Number((performance.now() - t0).toFixed(2)),
          stageDurationsMs: res.stageDurationsMs,
          retrievedChunkCount: res.retrievedChunkCount,
          includedChunkCount: res.includedChunkCount,
        });
      } catch (err: unknown) {
        observations.push({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'FAILED',
          startedAtIso: new Date().toISOString(),
          durationMs: Number((performance.now() - t0).toFixed(2)),
          sanitizedError: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedWallMs = performance.now() - wallStart;
  return {
    summary: computeBenchmarkStatistics({ observations, elapsedWallMs }),
    observations,
  };
}

function computeQualityMetrics(
  retrievedDocIds: readonly string[],
  relevantDocIds: readonly string[],
  k: number,
): { recallAtK: number; precisionAtK: number; mrr: number; ndcgAtK: number } {
  const topKDocs = retrievedDocIds.slice(0, k);
  const relSet = new Set(relevantDocIds);
  if (relSet.size === 0) {
    return { recallAtK: 0, precisionAtK: 0, mrr: 0, ndcgAtK: 0 };
  }

  let hits = 0;
  let mrr = 0;
  let dcg = 0;
  const seen = new Set<string>();

  for (let i = 0; i < topKDocs.length; i++) {
    const docId = topKDocs[i]!;
    if (relSet.has(docId) && !seen.has(docId)) {
      seen.add(docId);
      hits++;
      if (mrr === 0) mrr = 1 / (i + 1);
      dcg += 1 / Math.log2(i + 2);
    }
  }

  const idealHits = Math.min(k, relSet.size);
  let idcg = 0;
  for (let i = 0; i < idealHits; i++) {
    idcg += 1 / Math.log2(i + 2);
  }

  return {
    recallAtK: Number((hits / relSet.size).toFixed(4)),
    precisionAtK: Number((hits / Math.max(1, topKDocs.length)).toFixed(4)),
    mrr: Number(mrr.toFixed(4)),
    ndcgAtK: idcg > 0 ? Number((dcg / idcg).toFixed(4)) : 0,
  };
}

async function seedSyntheticTenant(
  prisma: PrismaClient,
  tenantId: string,
  profileId: string,
  vectorCount: number,
  seed: number,
): Promise<void> {
  const rng = new SeededRng(seed);
  const genId = `gen-${tenantId}`;
  const docId = `doc-${tenantId}-1`;
  const verId = `ver-${tenantId}-1`;

  await prisma.$executeRawUnsafe(
    `INSERT INTO "index_generations" ("id", "tenant_id", "generation_number", "profile_id", "status", "version", "created_at", "activated_at")
     VALUES ($1, $2, 1, $3, 'ACTIVE'::"IndexGenerationStatus", 1, NOW(), NOW())
     ON CONFLICT ("id") DO NOTHING;`,
    genId,
    tenantId,
    profileId,
  );

  await prisma.knowledgeDocument.upsert({
    where: { id: docId },
    update: {},
    create: {
      id: docId,
      tenantId,
      title: `Synthetic Corpus ${tenantId}`,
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

  await prisma.documentVersion.upsert({
    where: { id: verId },
    update: {},
    create: {
      id: verId,
      documentId: docId,
      versionNumber: 1,
      status: 'ACTIVE',
      originalFileName: `${tenantId}.txt`,
      mimeType: 'text/plain',
      fileSize: 1024,
      checksum: `chk-${tenantId}`,
      storageKey: `bench/${tenantId}.txt`,
      language: 'es',
      uploadedBy: 'bench-user',
    },
  });

  const batchSize = 500;
  for (let start = 0; start < vectorCount; start += batchSize) {
    const end = Math.min(start + batchSize, vectorCount);
    const chunkValues: string[] = [];
    const embValues: string[] = [];

    for (let i = start; i < end; i++) {
      const cId = `chk-${tenantId}-${i}`;
      const eId = `emb-${tenantId}-${i}`;
      const vec = generateNormalizedVector(rng, 1024);
      const text =
        i % 50 === 0
          ? `Protocolo de evaluación kinésica funcional y arancel mensual sesión fisioterapia lote ${i}`
          : `Documento sintético de entrenamiento y rehabilitación kinergy bloque ${i} control estándar`;
      chunkValues.push(
        `('${cId}', '${tenantId}', '${docId}', '${verId}', ${i}, '${text}', 20, 'es', '{"documentTitle":"Synthetic","documentVersionNumber":1,"originalFileName":"s.txt","mimeType":"text/plain","chunkSequence":${i}}'::jsonb, '{"section":"general"}'::jsonb, 'hash-${i}', NOW())`,
      );
      embValues.push(
        `('${eId}', '${cId}', '${docId}', '${verId}', '${genId}', '${profileId}', 1024, '[${vec.join(',')}]'::vector, 'fp-${i}', NOW())`,
      );
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_chunks" ("id", "tenant_id", "document_id", "document_version_id", "sequence", "content", "token_count", "language", "provenance", "metadata", "checksum", "created_at")
       VALUES ${chunkValues.join(',')} ON CONFLICT ("id") DO NOTHING;`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "document_embeddings" ("id", "chunk_id", "document_id", "document_version_id", "index_generation_id", "profile_id", "dimensions", "embedding", "content_fingerprint", "created_at")
       VALUES ${embValues.join(',')} ON CONFLICT ("id") DO NOTHING;`,
    );
  }
}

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
    embeddingMaxConcurrent: 2,
    retrievalSimilarityThreshold: 0.0,
    gpuTelemetryEnabled: true,
    resourceTelemetryEnabled: true,
  };

  const prisma = new PrismaClient({ datasources: { db: { url: BENCH_DB_URL } } });
  await prisma.$connect();

  const embeddingAdapter = new OllamaEmbeddingAdapter(aiConfig);
  const parser = new CompositeDocumentParserAdapter();
  const normalizer = new DeterministicDocumentNormalizerService(
    new DeterministicLanguageDetectorService(),
  );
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

  const profileId = 'prof_bge-m3_1024_bench';
  await prisma.$executeRawUnsafe(
    `INSERT INTO "embedding_profiles" ("id", "profile_id", "provider", "model_name", "model_version", "model_digest", "dimensions", "tokenizer_identity", "normalization_policy", "pooling_strategy", "embedding_type", "created_at")
     VALUES ('prof-bench-1', $1, 'ollama', 'bge-m3', 'latest', 'local-bge-m3', 1024, 'BAAI/bge-m3', 'UNIT_L2', 'CLS', 'DENSE', NOW())
     ON CONFLICT ("profile_id") DO NOTHING;`,
    profileId,
  );

  // Clean previous bench tenants
  for (const t of [TENANT_EVAL, TENANT_5K, TENANT_20K]) {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "document_embeddings" WHERE "document_id" IN (SELECT "id" FROM "knowledge_documents" WHERE "tenant_id" = $1);`,
      t,
    );
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: t } });
    await prisma.knowledgeDocument.deleteMany({ where: { tenantId: t } });
    await prisma.$executeRawUnsafe(`DELETE FROM "index_generations" WHERE "tenant_id" = $1;`, t);
  }

  // 1. Seed EVALUATION_CORPUS (28 chunks)
  console.log('[RET-BENCH] Seeding EVALUATION_CORPUS...');
  const evalGenId = `gen-${TENANT_EVAL}`;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "index_generations" ("id", "tenant_id", "generation_number", "profile_id", "status", "version", "created_at", "activated_at")
     VALUES ($1, $2, 1, $3, 'ACTIVE'::"IndexGenerationStatus", 1, NOW(), NOW());`,
    evalGenId,
    TENANT_EVAL,
    profileId,
  );

  for (const item of EVALUATION_CORPUS) {
    const buf = item.getBuffer();
    const extracted = await parser.parse({
      tenantId: TENANT_EVAL,
      documentId: `evaldoc-${item.id}`,
      documentVersionId: `evalver-${item.id}`,
      format: item.format,
      buffer: buf,
      originalFileName: item.name,
    });
    const normalized = await normalizer.normalize(extracted);
    const chunks = await chunker.chunk(normalized);
    const vectors = await embeddingAdapter.generateBatchEmbeddings(chunks.map((c) => c.content));

    const docId = item.id; // matches expectedCorpusIds directly!
    const verId = `evalver-${item.id}`;
    await prisma.knowledgeDocument.create({
      data: {
        id: docId,
        tenantId: TENANT_EVAL,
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
      const cId = `evalchk-${item.id}-${i}`;
      await prisma.knowledgeChunk.create({
        data: {
          id: cId,
          tenantId: TENANT_EVAL,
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
          },
          metadata: { section: ch.provenance.sectionHierarchy?.[0] ?? item.name },
          checksum: ch.provenance.checksum,
        },
      });
      await prisma.$executeRawUnsafe(
        `INSERT INTO "document_embeddings" ("id", "chunk_id", "document_id", "document_version_id", "index_generation_id", "profile_id", "dimensions", "embedding", "content_fingerprint", "created_at")
         VALUES ($1, $2, $3, $4, $5, $6, 1024, $7::vector, $8, NOW());`,
        `evalemb-${item.id}-${i}`,
        cId,
        docId,
        verId,
        evalGenId,
        profileId,
        `[${vec.join(',')}]`,
        ch.provenance.checksum,
      );
    }
  }

  // 2. Seed 5k & 20k synthetic corpora
  console.log('[RET-BENCH] Seeding 5,000 synthetic chunks...');
  await seedSyntheticTenant(prisma, TENANT_5K, profileId, 5000, 101);
  console.log('[RET-BENCH] Seeding 20,000 synthetic chunks...');
  await seedSyntheticTenant(prisma, TENANT_20K, profileId, 20000, 202);

  // 3. Query Embedding Benchmarks
  console.log('[RET-BENCH] Benchmarking Query Embedding...');
  const qShort = SYNTHETIC_BENCHMARK_QUERIES[0]!.queryText;
  const qMed = SYNTHETIC_BENCHMARK_QUERIES[1]!.queryText;
  const qLong = SYNTHETIC_BENCHMARK_QUERIES[2]!.queryText;

  const qeShort = await measureSeries(3, 20, 1, async () => {
    await queryEmbeddingSvc.generateQueryEmbedding({ query: qShort });
    return {};
  });
  const qeMed = await measureSeries(3, 20, 1, async () => {
    await queryEmbeddingSvc.generateQueryEmbedding({ query: qMed });
    return {};
  });
  const qeLong = await measureSeries(3, 20, 1, async () => {
    await queryEmbeddingSvc.generateQueryEmbedding({ query: qLong });
    return {};
  });
  const qeConc2 = await measureSeries(2, 20, 2, async () => {
    await queryEmbeddingSvc.generateQueryEmbedding({ query: qMed });
    return {};
  });
  const qeBatch4 = await measureSeries(2, 10, 1, async () => {
    await embeddingAdapter.generateBatchEmbeddings([qShort, qMed, qLong, qShort]);
    return {};
  });
  const qeBatch16 = await measureSeries(2, 10, 1, async () => {
    await embeddingAdapter.generateBatchEmbeddings(Array(16).fill(qMed));
    return {};
  });
  const qeCold = await measureSeries(0, 3, 1, async () => {
    try {
      await execFileAsync('ollama', ['stop', 'bge-m3:latest'], {
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // ignore
    }
    await queryEmbeddingSvc.generateQueryEmbedding({ query: qMed });
    return {};
  });

  // 4. Semantic Retrieval Scaling (28 vs 5k vs 20k) & Top-K (1, 3, 5, 10, 20)
  console.log('[RET-BENCH] Benchmarking Semantic Retrieval & Corpus Scaling...');
  const preEmbedded = await embeddingAdapter.generateEmbedding(qMed);

  const runSemanticSql = async (tenantId: string, topK: number, minSim: number) => {
    const criteria = RetrievalCriteria.create({
      tenantId,
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    });
    const qObj = RetrievalQuery.create({
      query: qMed,
      criteria,
      topK,
      minSimilarity: SimilarityScore.create(minSim),
    });
    const chunks = await semanticRepo.search(preEmbedded, qObj);
    return { retrievedChunkCount: chunks.length };
  };

  const sem28k5 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_EVAL, 5, 0.0));
  const sem5kK5 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_5K, 5, 0.0));
  const sem20kK5 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_20K, 5, 0.0));
  const sem20kK1 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_20K, 1, 0.0));
  const sem20kK3 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_20K, 3, 0.0));
  const sem20kK10 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_20K, 10, 0.0));
  const sem20kK20 = await measureSeries(3, 20, 1, () => runSemanticSql(TENANT_20K, 20, 0.0));

  // EXPLAIN ANALYZE on 20k semantic query
  const explainRows = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
    `EXPLAIN (ANALYZE, BUFFERS)
     SELECT de."id", (de."embedding" <=> $1::vector) AS "distance"
     FROM "document_embeddings" de
     JOIN "index_generations" ig ON ig."id" = de."index_generation_id"
     JOIN "knowledge_documents" kd ON kd."id" = de."document_id"
     JOIN "document_versions" dv ON dv."id" = de."document_version_id"
     JOIN "knowledge_chunks" kc ON kc."id" = de."chunk_id"
     WHERE ig."tenant_id" = $2 AND kd."tenant_id" = $2 AND kc."tenant_id" = $2
       AND kd."deleted_at" IS NULL AND kd."lifecycle_status" = 'ACTIVE'
       AND kd."approval_status" = 'APPROVED_FOR_RAG' AND ig."status" = 'ACTIVE'
     ORDER BY (de."embedding" <=> $1::vector) ASC LIMIT 5;`,
    `[${preEmbedded.join(',')}]`,
    TENANT_20K,
  );

  // 5. Lexical Retrieval Benchmarks
  console.log('[RET-BENCH] Benchmarking Lexical Retrieval...');
  const runLexical = async (tenantId: string, text: string, topK: number) => {
    const criteria = RetrievalCriteria.create({
      tenantId,
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    });
    const qObj = RetrievalQuery.create({
      query: text,
      criteria,
      topK,
      minSimilarity: SimilarityScore.create(0.0),
    });
    const chunks = await lexicalRepo.search(qObj);
    return { retrievedChunkCount: chunks.length };
  };

  const lex28 = await measureSeries(3, 20, 1, () =>
    runLexical(TENANT_EVAL, 'evaluación kinésica arancel', 5),
  );
  const lex5k = await measureSeries(3, 20, 1, () =>
    runLexical(TENANT_5K, 'evaluación kinésica arancel', 5),
  );
  const lex20k = await measureSeries(3, 20, 1, () =>
    runLexical(TENANT_20K, 'evaluación kinésica arancel', 5),
  );
  const lexExact = await measureSeries(3, 20, 1, () =>
    runLexical(TENANT_EVAL, 'ForcePlateReading', 5),
  );
  const lexNoOverlap = await measureSeries(3, 20, 1, () =>
    runLexical(TENANT_20K, 'kubernetes helm eks', 5),
  );

  // 6. Hybrid & Fusion Breakdown + Quality Metrics on EVALUATION_CORPUS
  console.log('[RET-BENCH] Benchmarking Hybrid Fusion & Quality Metrics...');
  const qualityQueries = SYNTHETIC_BENCHMARK_QUERIES.filter((q) => !q.expectAbstention);
  const qualityResults: Array<{
    queryId: string;
    mode: string;
    topK: number;
    recallAtK: number;
    precisionAtK: number;
    mrr: number;
    ndcgAtK: number;
    retrievedDocs: string[];
    contextIncludedChunks: number;
    contextTokens: number;
  }> = [];

  for (const mode of [
    RetrievalSearchMode.SEMANTIC,
    RetrievalSearchMode.KEYWORD,
    RetrievalSearchMode.HYBRID,
  ]) {
    for (const k of [1, 3, 5, 10]) {
      for (const q of qualityQueries) {
        const res = await searchService.execute({
          query: q.queryText,
          authContext: {
            tenantId: TENANT_EVAL,
            userId: 'bench-user',
            roles: ['OWNER'],
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          },
          topK: k,
          minSimilarity: 0.0,
          searchMode: mode,
        });
        const ctx = await contextBuilder.buildContext({
          query: q.queryText,
          evidenceChunks: res.chunks,
        });
        const docIds = res.chunks.map((c) => c.documentId);
        const qm = computeQualityMetrics(docIds, q.expectedCorpusIds, k);
        qualityResults.push({
          queryId: q.id,
          mode,
          topK: k,
          ...qm,
          retrievedDocs: docIds,
          contextIncludedChunks: ctx.includedChunks.length,
          contextTokens: ctx.totalContextTokens,
        });
      }
    }
  }

  // Hybrid stage breakdown (embed + semantic + lexical + RRF) on 20k corpus
  const hybrid20kBreakdown = await measureSeries(3, 15, 1, async () => {
    const tEmbed0 = performance.now();
    const vec = await embeddingAdapter.generateEmbedding('evaluación kinésica arancel');
    const embedMs = performance.now() - tEmbed0;

    const criteria = RetrievalCriteria.create({
      tenantId: TENANT_20K,
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    });
    const qSem = RetrievalQuery.create({
      query: 'evaluación kinésica arancel',
      criteria,
      topK: 20,
      minSimilarity: SimilarityScore.create(0.0),
    });
    const qLex = RetrievalQuery.create({
      query: 'evaluación kinésica arancel',
      criteria,
      topK: 20,
      minSimilarity: SimilarityScore.create(0.0),
    });

    const tSem0 = performance.now();
    const semChunks = await semanticRepo.search(vec, qSem);
    const semMs = performance.now() - tSem0;

    const tLex0 = performance.now();
    const lexChunks = await lexicalRepo.search(qLex);
    const lexMs = performance.now() - tLex0;

    const tFus0 = performance.now();
    const fused = ReciprocalRankFusion.fuse(semChunks, lexChunks, { rrfConstant: 60, topK: 5 });
    const fusMs = performance.now() - tFus0;

    return {
      retrievedChunkCount: fused.length,
      stageDurationsMs: {
        queryEmbeddingMs: Number(embedMs.toFixed(2)),
        semanticRetrievalMs: Number(semMs.toFixed(2)),
        lexicalRetrievalMs: Number(lexMs.toFixed(2)),
        fusionMs: Number(fusMs.toFixed(2)),
      },
    };
  });

  const envMeta = await collectBenchmarkEnvironmentMetadata({
    datasetVersion: 'eval-28+5k+20k',
    modelConfig: {
      llmProvider: 'ollama',
      llmModel: 'qwen3:4b',
      embeddingProvider: 'ollama',
      embeddingModel: 'bge-m3:latest',
      embeddingDimensions: 1024,
    },
    aiConfig,
  });

  const outPath = path.resolve('docs/ai/performance/artifacts/AI-11.9-RETRIEVAL-EMBEDDING.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        environment: envMeta,
        queryEmbedding: {
          short: qeShort.summary,
          medium: qeMed.summary,
          long: qeLong.summary,
          concurrent2: qeConc2.summary,
          batch4: qeBatch4.summary,
          batch16: qeBatch16.summary,
          cold: qeCold.summary,
        },
        semanticRetrieval: {
          corpus28_k5: sem28k5.summary,
          corpus5k_k5: sem5kK5.summary,
          corpus20k_k5: sem20kK5.summary,
          corpus20k_k1: sem20kK1.summary,
          corpus20k_k3: sem20kK3.summary,
          corpus20k_k10: sem20kK10.summary,
          corpus20k_k20: sem20kK20.summary,
          explain20k: explainRows.map((r) => r['QUERY PLAN']),
        },
        lexicalRetrieval: {
          corpus28: lex28.summary,
          corpus5k: lex5k.summary,
          corpus20k: lex20k.summary,
          exactTerm: lexExact.summary,
          noOverlap: lexNoOverlap.summary,
        },
        hybridBreakdown20k: {
          summary: hybrid20kBreakdown.summary,
          sampleStages: hybrid20kBreakdown.observations
            .filter((o) => !o.isWarmUp)
            .map((o) => o.stageDurationsMs),
        },
        qualityResults,
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(`[RET-BENCH] Saved artifact: ${outPath}`);

  // Cleanup all 3 bench tenants
  for (const t of [TENANT_EVAL, TENANT_5K, TENANT_20K]) {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "document_embeddings" WHERE "document_id" IN (SELECT "id" FROM "knowledge_documents" WHERE "tenant_id" = $1);`,
      t,
    );
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: t } });
    await prisma.knowledgeDocument.deleteMany({ where: { tenantId: t } });
    await prisma.$executeRawUnsafe(`DELETE FROM "index_generations" WHERE "tenant_id" = $1;`, t);
  }
  await prisma.$disconnect();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
