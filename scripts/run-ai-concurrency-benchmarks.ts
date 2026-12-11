/* eslint-disable no-console */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { PrismaClient } from '@prisma/client';
import {
  DataClassification,
  InitialKnowledgeCategory,
  RetrievalCriteria,
  RetrievalQuery,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaIndexGenerationRepository,
  PrismaIngestionJobRepository,
  PrismaKnowledgeChunkRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaSemanticRetrievalRepository,
  PrismaVectorIndexingJobRepository,
  PrismaVectorStoreRepository,
} from '../packages/core/src/ai/infrastructure/persistence/prisma/repositories';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../apps/api/src/ai/config/ai.config';
import { LocalStorageAdapter } from '../apps/api/src/platform/storage/adapters/local-storage.adapter';
import { PrismaService } from '../apps/api/src/platform/persistence/prisma/prisma.service';
import { OllamaEmbeddingAdapter } from '../apps/api/src/ai/adapters/embedding/ollama-embedding.adapter';
import { OllamaLLMAdapter } from '../apps/api/src/ai/adapters/llm/ollama-llm.adapter';
import { CompositeDocumentParserAdapter } from '../apps/api/src/ai/adapters/parsers';
import { DeterministicBpeTokenizerAdapter } from '../apps/api/src/ai/adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { StructureAwareChunkerService } from '../apps/api/src/ai/services/chunking/structure-aware-chunker.service';
import {
  DeterministicDocumentNormalizerService,
  DeterministicLanguageDetectorService,
} from '../apps/api/src/ai/services/normalization';
import { DocumentContentValidatorService } from '../apps/api/src/ai/services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../apps/api/src/ai/services/document-processing-pipeline.service';
import { EmbeddingGenerationPipelineService } from '../apps/api/src/ai/services/embedding-generation-pipeline.service';
import { VectorIndexingOrchestratorService } from '../apps/api/src/ai/services/indexing/vector-indexing-orchestrator.service';
import { IngestionOrchestratorService } from '../apps/api/src/ai/services/ingestion-orchestrator.service';
import { SecureDocumentUploadService } from '../apps/api/src/ai/services/secure-document-upload.service';
import { QueryEmbeddingService } from '../apps/api/src/ai/services/retrieval/query-embedding.service';
import { LocalResourceTelemetryAdapter } from '../apps/api/src/ai/adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../apps/api/src/ai/adapters/health/nvidia-gpu-telemetry.adapter';
import { EVALUATION_CORPUS } from '../apps/api/src/ai/evaluation/corpus/evaluation-corpus';
import {
  BenchmarkObservation,
  captureResourceSnapshot,
  collectBenchmarkEnvironmentMetadata,
  computeBenchmarkStatistics,
} from '../apps/api/src/ai/evaluation/benchmark';

const BENCH_DB_URL =
  process.env.BENCH_DATABASE_URL ??
  'postgresql://kinergy_staging_admin:kinergy_staging_admin_password@127.0.0.1:5434/kinergy_bench?schema=public';

const TENANT_CONC_A = 'bench-conc-ing1';
const TENANT_CONC_B = 'bench-conc-ing2';
const TENANT_MIX = 'bench-conc-mix';
const TENANT_5K = 'bench-conc-5k';

async function cleanTenant(prisma: PrismaClient, tenantId: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "document_embeddings" WHERE "document_id" IN (SELECT "id" FROM "knowledge_documents" WHERE "tenant_id" = $1);`,
    tenantId,
  );
  await prisma.vectorIndexingJob.deleteMany({ where: { tenantId } });
  await prisma.ingestionJob.deleteMany({ where: { tenantId } });
  await prisma.knowledgeChunk.deleteMany({ where: { tenantId } });
  await prisma.knowledgeDocument.deleteMany({ where: { tenantId } });
  await prisma.$executeRawUnsafe(
    `DELETE FROM "index_generations" WHERE "tenant_id" = $1;`,
    tenantId,
  );
}

async function getDbActivity(
  prisma: PrismaClient,
): Promise<{ active: number; idle: number; total: number }> {
  const rows = await prisma.$queryRawUnsafe<Array<{ state: string | null; cnt: string | number }>>(
    `SELECT state, COUNT(*)::int AS cnt FROM pg_stat_activity WHERE datname = 'kinergy_bench' GROUP BY state;`,
  );
  let active = 0;
  let idle = 0;
  let total = 0;
  for (const r of rows) {
    const c = Number(r.cnt);
    total += c;
    if (r.state === 'active') active += c;
    if (r.state === 'idle') idle += c;
  }
  return { active, idle, total };
}

async function runConcurrentPool<T>(
  totalTasks: number,
  concurrency: number,
  fn: (idx: number) => Promise<T>,
  extractObs: (res: T, idx: number, durationMs: number) => BenchmarkObservation,
) {
  const observations: BenchmarkObservation[] = [];
  let nextIdx = 0;
  const wallStart = performance.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalTasks) return;
      const t0 = performance.now();
      try {
        const res = await fn(idx);
        observations.push(extractObs(res, idx, Number((performance.now() - t0).toFixed(2))));
      } catch (err: unknown) {
        observations.push({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'FAILED',
          startedAtIso: new Date().toISOString(),
          durationMs: Number((performance.now() - t0).toFixed(2)),
          errorCode:
            typeof (err as { code?: unknown })?.code === 'string'
              ? String((err as { code: string }).code)
              : 'EXECUTION_ERROR',
          sanitizedError: err instanceof Error ? err.message.slice(0, 140) : String(err),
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

async function assertSafeGpuHeadroom(gpuAdapter: NvidiaGpuTelemetryAdapter): Promise<void> {
  const snap = await gpuAdapter.collectGpuTelemetry().catch(() => null);
  const freeMb = snap?.gpus?.[0]?.memoryFreeBytes
    ? snap.gpus[0].memoryFreeBytes / (1024 * 1024)
    : null;
  if (freeMb !== null && freeMb < 512) {
    throw new Error(
      `Safety abort: GPU free VRAM dropped below 512 MiB (${freeMb.toFixed(0)} MiB).`,
    );
  }
}

async function main(): Promise<void> {
  process.env.DATABASE_URL = BENCH_DB_URL;

  const tempStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinergy-conc-bench-'));
  const storage = new LocalStorageAdapter({
    provider: 'local',
    localRoot: tempStorageRoot,
    signedUrlExpirationSeconds: 300,
    maxFileSizeBytes: 10 * 1024 * 1024,
    s3Region: 'us-east-1',
    s3Bucket: 'bench',
    s3ForcePathStyle: true,
    tenantQuotaBytes: 100 * 1024 * 1024,
    allowedMimeTypes: DEFAULT_AI_CONFIG.allowedDocumentMimeTypes,
  });

  const aiConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    embeddingProvider: 'ollama',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    chatModel: 'qwen3:4b',
    llmModel: 'qwen3:4b',
    chatContextWindow: 4096,
    chatMaxTokens: 128,
    chatTemperature: 0.2,
    chatMaxConcurrent: 2,
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    embeddingBatchSize: 16,
    embeddingMaxConcurrent: 2,
    ollamaKeepAlive: process.env.AI_OLLAMA_KEEP_ALIVE,
    gpuTelemetryEnabled: true,
    resourceTelemetryEnabled: true,
  };

  const prisma = new PrismaClient({ datasources: { db: { url: BENCH_DB_URL } } });
  await prisma.$connect();

  const prismaSvc = prisma as unknown as PrismaService;
  const resourceAdapter = new LocalResourceTelemetryAdapter(aiConfig);
  const gpuAdapter = new NvidiaGpuTelemetryAdapter(aiConfig);
  const embeddingAdapter = new OllamaEmbeddingAdapter(aiConfig);
  const queryEmbeddingSvc = new QueryEmbeddingService(embeddingAdapter, aiConfig);
  const llmAdapter = new OllamaLLMAdapter(aiConfig);

  const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const jobRepo = new PrismaIngestionJobRepository(prisma);
  const chunkRepo = new PrismaKnowledgeChunkRepository(prisma);
  const vectorStore = new PrismaVectorStoreRepository(prisma);
  const genRepo = new PrismaIndexGenerationRepository(prisma);
  const vecJobRepo = new PrismaVectorIndexingJobRepository(prisma);
  const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);

  const parser = new CompositeDocumentParserAdapter();
  const normalizer = new DeterministicDocumentNormalizerService(
    new DeterministicLanguageDetectorService(),
  );
  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const chunker = new StructureAwareChunkerService(tokenizer);
  const validator = new DocumentContentValidatorService(aiConfig);

  const processingPipeline = new DocumentProcessingPipelineService(
    parser,
    normalizer,
    chunker,
    chunkRepo,
    storage,
  );
  const embeddingPipeline = new EmbeddingGenerationPipelineService(embeddingAdapter, aiConfig);
  const vectorIndexing = new VectorIndexingOrchestratorService(
    genRepo,
    vectorStore,
    vecJobRepo,
    chunkRepo,
    embeddingPipeline,
    aiConfig,
    prismaSvc,
    docRepo,
  );
  const orchestrator = new IngestionOrchestratorService(
    docRepo,
    jobRepo,
    storage,
    vectorIndexing,
    processingPipeline,
    validator,
  );
  const uploadSvc = new SecureDocumentUploadService(storage, docRepo, jobRepo, validator);

  try {
    for (const t of [TENANT_CONC_A, TENANT_CONC_B, TENANT_MIX, TENANT_5K]) {
      await cleanTenant(prisma, t);
    }

    // Warm up both models before steady-state concurrency tests
    await embeddingAdapter.generateEmbedding('warmup query');
    await llmAdapter.generateText('Responde OK en JSON {"ok":true}', {
      maxTokens: 16,
      format: 'json',
    });
    await assertSafeGpuHeadroom(gpuAdapter);

    // =========================================================================
    // Scenario A — Concurrent AI Generation Requests (conc = 1, 2, 3)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario A: Concurrent AI Generation (1, 2, 3)...');
    const streamPrompt =
      'Responde en JSON {"answer":"...","grounded":true}: Resume criterios de progresión estándar en sala.';
    const runStreamGen = async () => {
      const t0 = performance.now();
      let ttftMs = 0;
      let chunks = 0;
      for await (const chunk of llmAdapter.generateStream(streamPrompt, {
        systemPrompt: 'Eres Kinergy Intelligence. Responde brevemente en JSON.',
        maxTokens: 128,
        temperature: 0.2,
        format: 'json',
      })) {
        void chunk;
        if (chunks === 0) ttftMs = Number((performance.now() - t0).toFixed(2));
        chunks++;
      }
      return { ttftMs, chunks };
    };

    const scenarioA: Record<string, unknown> = {};
    for (const conc of [1, 2, 3]) {
      await assertSafeGpuHeadroom(gpuAdapter);
      const snapBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const res = await runConcurrentPool(
        conc === 3 ? 6 : 6,
        conc,
        () => runStreamGen(),
        (r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          stageDurationsMs: { timeToFirstTokenMs: r.ttftMs },
          completionTokens: r.chunks,
        }),
      );
      const snapAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const ttftVals = res.observations
        .filter((o) => o.status === 'SUCCESS' && o.stageDurationsMs?.timeToFirstTokenMs)
        .map((o) => ({ ...o, durationMs: o.stageDurationsMs!.timeToFirstTokenMs! }));
      const ttftSummary = computeBenchmarkStatistics({
        observations: ttftVals,
        elapsedWallMs: res.summary.elapsedWallMs,
      });
      scenarioA[`concurrency_${conc}`] = {
        summary: res.summary,
        ttftSummary,
        failures: res.observations
          .filter((o) => o.status !== 'SUCCESS')
          .map((o) => ({
            code: o.errorCode,
            message: o.sanitizedError,
          })),
        resourceBefore: snapBefore,
        resourceAfter: snapAfter,
      };
    }

    // =========================================================================
    // Scenario B — Concurrent Query Embedding (conc = 1, 2, 4)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario B: Concurrent Query Embedding (1, 2, 4)...');
    const scenarioB: Record<string, unknown> = {};
    for (const conc of [1, 2, 4]) {
      const snapBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const res = await runConcurrentPool(
        16,
        conc,
        () =>
          queryEmbeddingSvc.generateQueryEmbedding({
            query: '¿Cuál es el arancel de evaluación kinésica?',
          }),
        (_r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
        }),
      );
      const snapAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      scenarioB[`concurrency_${conc}`] = {
        summary: res.summary,
        resourceBefore: snapBefore,
        resourceAfter: snapAfter,
      };
    }

    // =========================================================================
    // Scenario C — Concurrent Ingestion (conc = 1 vs 2)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario C: Concurrent Ingestion (1 vs 2)...');
    const ingDocs = [
      EVALUATION_CORPUS.find((d) => d.id === 'eval-08-txt-accents')!,
      EVALUATION_CORPUS.find((d) => d.id === 'eval-02-en-pdf')!,
      EVALUATION_CORPUS.find((d) => d.id === 'eval-03-multipage-pdf')!,
      EVALUATION_CORPUS.find((d) => d.id === 'eval-05-docx-tables')!,
    ];

    const runIngConc = async (tenantId: string, conc: number) => {
      const snapBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const res = await runConcurrentPool(
        ingDocs.length,
        conc,
        async (idx) => {
          const item = ingDocs[idx]!;
          const buf = item.getBuffer();
          const up = await uploadSvc.uploadDocument({
            tenantId,
            uploadedBy: 'bench-user',
            file: {
              originalFileName: `c${conc}_${idx}_${item.name}`,
              mimeType: item.mimeType,
              buffer: buf,
              size: buf.length,
            },
            title: `Conc-${conc}-${idx}`,
            visibilityScope: VisibilityScope.ALL_STAFF,
            category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
            dataClassification: DataClassification.INTERNAL,
          });
          const job = await orchestrator.processJob(up.ingestionJobId, tenantId);
          if (job.status !== 'READY') {
            throw new Error(`Job ended in status ${job.status}`);
          }
          const waitMs =
            job.startedAt && job.createdAt
              ? Math.max(0, job.startedAt.getTime() - job.createdAt.getTime())
              : 0;
          return { waitMs };
        },
        (r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          stageDurationsMs: { retrievalMs: r.waitMs },
        }),
      );
      const snapAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const dbAct = await getDbActivity(prisma);
      return {
        summary: res.summary,
        dbActivity: dbAct,
        resourceBefore: snapBefore,
        resourceAfter: snapAfter,
      };
    };

    const scenarioC = {
      concurrency_1: await runIngConc(TENANT_CONC_A, 1),
      concurrency_2: await runIngConc(TENANT_CONC_B, 2),
    };

    // =========================================================================
    // Scenario D — Embedding & Generation Contention (Simultaneous!)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario D: Simultaneous Embedding + Generation Contention...');
    await assertSafeGpuHeadroom(gpuAdapter);
    const snapDBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
    const dWall0 = performance.now();

    const [dGenRes, dEmbRes] = await Promise.all([
      runConcurrentPool(
        6,
        1,
        () => runStreamGen(),
        (r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          stageDurationsMs: { timeToFirstTokenMs: r.ttftMs },
          completionTokens: r.chunks,
        }),
      ),
      runConcurrentPool(
        20,
        2,
        () =>
          queryEmbeddingSvc.generateQueryEmbedding({
            query: 'Evaluación kinésica funcional y progresión',
          }),
        (_r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
        }),
      ),
    ]);
    const dWallMs = Number((performance.now() - dWall0).toFixed(2));
    const snapDAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);

    const dTtftVals = dGenRes.observations
      .filter((o) => o.status === 'SUCCESS' && o.stageDurationsMs?.timeToFirstTokenMs)
      .map((o) => ({ ...o, durationMs: o.stageDurationsMs!.timeToFirstTokenMs! }));

    const scenarioD = {
      elapsedWallMs: dWallMs,
      generationDuringContention: dGenRes.summary,
      generationTtftDuringContention: computeBenchmarkStatistics({
        observations: dTtftVals,
        elapsedWallMs: dWallMs,
      }),
      embeddingDuringContention: dEmbRes.summary,
      resourceBefore: snapDBefore,
      resourceAfter: snapDAfter,
    };

    // =========================================================================
    // Scenario E — Retrieval & Generation Contention (5k vectors + active LLM)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario E: Retrieval (5k vectors) + Generation Contention...');
    // Seed 2,000 fast vectors for DB retrieval contention
    await prisma.$executeRawUnsafe(
      `INSERT INTO "embedding_profiles" ("id", "profile_id", "provider", "model_name", "model_version", "model_digest", "dimensions", "tokenizer_identity", "normalization_policy", "pooling_strategy", "embedding_type", "created_at")
       VALUES ('prof-conc-1', 'prof_bge-m3_1024_bench', 'ollama', 'bge-m3', 'latest', 'local-bge-m3', 1024, 'BAAI/bge-m3', 'UNIT_L2', 'CLS', 'DENSE', NOW())
       ON CONFLICT ("profile_id") DO NOTHING;`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "index_generations" ("id", "tenant_id", "generation_number", "profile_id", "status", "version", "created_at", "activated_at")
       VALUES ('gen-conc-5k', $1, 1, 'prof_bge-m3_1024_bench', 'ACTIVE'::"IndexGenerationStatus", 1, NOW(), NOW());`,
      TENANT_5K,
    );
    await prisma.knowledgeDocument.create({
      data: {
        id: 'doc-conc-5k',
        tenantId: TENANT_5K,
        title: 'Conc 5k Corpus',
        uploadedBy: 'bench-user',
        visibilityScope: 'ALL_STAFF',
        category: 'BUSINESS_PROCEDURES',
        dataClassification: 'INTERNAL',
        approvalStatus: 'APPROVED_FOR_RAG',
        lifecycleStatus: 'ACTIVE',
        currentVersionId: 'ver-conc-5k',
        activeVersionId: 'ver-conc-5k',
      },
    });
    await prisma.documentVersion.create({
      data: {
        id: 'ver-conc-5k',
        documentId: 'doc-conc-5k',
        versionNumber: 1,
        status: 'ACTIVE',
        originalFileName: 'conc5k.txt',
        mimeType: 'text/plain',
        fileSize: 1024,
        checksum: 'chk-conc-5k',
        storageKey: 'bench/conc5k.txt',
        language: 'es',
        uploadedBy: 'bench-user',
      },
    });
    const baseVec = await embeddingAdapter.generateEmbedding('evaluación kinésica');
    const vecStr = `[${baseVec.join(',')}]`;
    for (let start = 0; start < 2000; start += 500) {
      const chVals: string[] = [];
      const emVals: string[] = [];
      for (let i = start; i < start + 500; i++) {
        chVals.push(
          `('chk-c5k-${i}', '${TENANT_5K}', 'doc-conc-5k', 'ver-conc-5k', ${i}, 'Protocolo kinergy bloque ${i}', 10, 'es', '{"documentTitle":"Conc","documentVersionNumber":1,"originalFileName":"c.txt","mimeType":"text/plain","chunkSequence":${i}}'::jsonb, '{"section":"g"}'::jsonb, 'h-${i}', NOW())`,
        );
        emVals.push(
          `('emb-c5k-${i}', 'chk-c5k-${i}', 'doc-conc-5k', 'ver-conc-5k', 'gen-conc-5k', 'prof_bge-m3_1024_bench', 1024, '${vecStr}'::vector, 'fp-${i}', NOW())`,
        );
      }
      await prisma.$executeRawUnsafe(
        `INSERT INTO "knowledge_chunks" ("id", "tenant_id", "document_id", "document_version_id", "sequence", "content", "token_count", "language", "provenance", "metadata", "checksum", "created_at") VALUES ${chVals.join(',')};`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "document_embeddings" ("id", "chunk_id", "document_id", "document_version_id", "index_generation_id", "profile_id", "dimensions", "embedding", "content_fingerprint", "created_at") VALUES ${emVals.join(',')};`,
      );
    }

    const retQuery = RetrievalQuery.create({
      query: 'evaluación kinésica',
      criteria: RetrievalCriteria.create({
        tenantId: TENANT_5K,
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      }),
      topK: 5,
      minSimilarity: SimilarityScore.create(0.0),
    });

    const [eGenRes, eRetRes, eDbActivity] = await Promise.all([
      runConcurrentPool(
        5,
        1,
        () => runStreamGen(),
        (r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          stageDurationsMs: { timeToFirstTokenMs: r.ttftMs },
        }),
      ),
      runConcurrentPool(
        10,
        2,
        () => semanticRepo.search(baseVec, retQuery),
        (chunks, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          retrievedChunkCount: chunks.length,
        }),
      ),
      getDbActivity(prisma),
    ]);

    const scenarioE = {
      generationDuringRetrieval: eGenRes.summary,
      retrieval2kDuringGeneration: eRetRes.summary,
      dbActivity: eDbActivity,
    };

    // =========================================================================
    // Scenario F — Full Operational Mix (Chat Gen + Query Embed + Ingestion + DB Retrieval)
    // =========================================================================
    console.log('[CONC-BENCH] Scenario F: Full Operational Workload Mix...');
    const snapFBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
    const mixItem = EVALUATION_CORPUS.find((d) => d.id === 'eval-04-docx-headings')!;
    const mixBuf = mixItem.getBuffer();

    const [fGen, fEmb, fRet, fIng] = await Promise.all([
      runConcurrentPool(
        4,
        1,
        () => runStreamGen(),
        (r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          stageDurationsMs: { timeToFirstTokenMs: r.ttftMs },
        }),
      ),
      runConcurrentPool(
        8,
        1,
        () => queryEmbeddingSvc.generateQueryEmbedding({ query: 'política de socios' }),
        (_r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
        }),
      ),
      runConcurrentPool(
        6,
        1,
        () => semanticRepo.search(baseVec, retQuery),
        (chunks, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
          retrievedChunkCount: chunks.length,
        }),
      ),
      runConcurrentPool(
        2,
        1,
        async (idx) => {
          const up = await uploadSvc.uploadDocument({
            tenantId: TENANT_MIX,
            uploadedBy: 'bench-user',
            file: {
              originalFileName: `mix_${idx}_${mixItem.name}`,
              mimeType: mixItem.mimeType,
              buffer: Buffer.concat([mixBuf, Buffer.from(`_${idx}`)]),
              size: mixBuf.length + 2,
            },
            title: `Mix-${idx}`,
            visibilityScope: VisibilityScope.ALL_STAFF,
            category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
            dataClassification: DataClassification.INTERNAL,
          });
          const job = await orchestrator.processJob(up.ingestionJobId, TENANT_MIX);
          if (job.status !== 'READY') throw new Error(`Job status ${job.status}`);
          return {};
        },
        (_r, idx, durationMs) => ({
          iterationIndex: idx,
          isWarmUp: false,
          status: 'SUCCESS',
          startedAtIso: new Date().toISOString(),
          durationMs,
        }),
      ),
    ]);
    const snapFAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
    const fDbActivity = await getDbActivity(prisma);

    const scenarioF = {
      generation: fGen.summary,
      queryEmbedding: fEmb.summary,
      vectorRetrieval2k: fRet.summary,
      ingestion: fIng.summary,
      dbActivity: fDbActivity,
      resourceBefore: snapFBefore,
      resourceAfter: snapFAfter,
    };

    const envMeta = await collectBenchmarkEnvironmentMetadata({
      datasetVersion: 'conc-suite-v1',
      modelConfig: {
        llmProvider: 'ollama',
        llmModel: 'qwen3:4b',
        embeddingProvider: 'ollama',
        embeddingModel: 'bge-m3:latest',
        embeddingDimensions: 1024,
      },
      aiConfig,
    });

    const outPath = path.resolve('docs/ai/performance/artifacts/AI-11.9-CONCURRENCY.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          environment: envMeta,
          scenarioA_concurrentGeneration: scenarioA,
          scenarioB_concurrentEmbedding: scenarioB,
          scenarioC_concurrentIngestion: scenarioC,
          scenarioD_embeddingGenerationContention: scenarioD,
          scenarioE_retrievalGenerationContention: scenarioE,
          scenarioF_fullOperationalMix: scenarioF,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`[CONC-BENCH] Saved artifact: ${outPath}`);
  } finally {
    for (const t of [TENANT_CONC_A, TENANT_CONC_B, TENANT_MIX, TENANT_5K]) {
      await cleanTenant(prisma, t).catch(() => undefined);
    }
    await prisma.$disconnect();
    fs.rmSync(tempStorageRoot, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
