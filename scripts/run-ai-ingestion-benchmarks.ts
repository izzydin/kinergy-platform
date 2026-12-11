/* eslint-disable no-console */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import { PrismaClient } from '@prisma/client';
import {
  DataClassification,
  IEmbeddingProviderPort,
  InitialKnowledgeCategory,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaIndexGenerationRepository,
  PrismaIngestionJobRepository,
  PrismaKnowledgeChunkRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaVectorIndexingJobRepository,
  PrismaVectorStoreRepository,
} from '../packages/core/src/ai/infrastructure/persistence/prisma/repositories';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../apps/api/src/ai/config/ai.config';
import { LocalStorageAdapter } from '../apps/api/src/platform/storage/adapters/local-storage.adapter';
import { PrismaService } from '../apps/api/src/platform/persistence/prisma/prisma.service';
import { OllamaEmbeddingAdapter } from '../apps/api/src/ai/adapters/embedding/ollama-embedding.adapter';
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
import { AiMetricsService } from '../apps/api/src/ai/observability/ai-metrics.service';
import { LocalResourceTelemetryAdapter } from '../apps/api/src/ai/adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../apps/api/src/ai/adapters/health/nvidia-gpu-telemetry.adapter';
import { EVALUATION_CORPUS } from '../apps/api/src/ai/evaluation/corpus/evaluation-corpus';
import {
  captureResourceSnapshot,
  collectBenchmarkEnvironmentMetadata,
} from '../apps/api/src/ai/evaluation/benchmark';

const execFileAsync = promisify(execFile);

const BENCH_DB_URL =
  process.env.BENCH_DATABASE_URL ??
  'postgresql://kinergy_staging_admin:kinergy_staging_admin_password@127.0.0.1:5434/kinergy_bench?schema=public';

const TENANT_INGEST = 'bench-ingest-01';
const TENANT_CONC1 = 'bench-ingest-conc1';
const TENANT_CONC2 = 'bench-ingest-conc2';
const TENANT_FAIL = 'bench-ingest-fail';

function buildExtraLargeMarkdown(repeatSections = 36): Buffer {
  const sections: string[] = ['# Manual Extendido de Operaciones Kinergy\n'];
  for (let i = 1; i <= repeatSections; i++) {
    sections.push(
      `## Sección ${i}: Protocolo de Evaluación y Carga ${i}\n` +
        `En la fase ${i} de rehabilitación funcional, el kinesiólogo verifica rango articular, estabilidad dinámica y tolerancia a la carga progresiva. ` +
        `El arancel de referencia para la sesión estándar es de $28.000 CLP y requiere registro de parámetros objetivos antes de avanzar de nivel. ` +
        `No realizar sobrecarga excéntrica máxima si el paciente presenta dolor > 3/10 en escala visual análoga.\n`,
    );
  }
  return Buffer.from(sections.join('\n'), 'utf8');
}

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

interface PipelineContext {
  uploadSvc: SecureDocumentUploadService;
  orchestrator: IngestionOrchestratorService;
  metricsSvc: AiMetricsService;
  processingPipeline: DocumentProcessingPipelineService;
  embeddingPipeline: EmbeddingGenerationPipelineService;
  vectorIndexing: VectorIndexingOrchestratorService;
}

function buildIngestionStack(params: {
  prisma: PrismaClient;
  storage: LocalStorageAdapter;
  aiConfig: AiConfiguration;
  embeddingOverride?: IEmbeddingProviderPort;
}): PipelineContext {
  const prismaSvc = params.prisma as unknown as PrismaService;
  const metricsSvc = new AiMetricsService();
  const docRepo = new PrismaKnowledgeDocumentRepository(params.prisma);
  const jobRepo = new PrismaIngestionJobRepository(params.prisma);
  const chunkRepo = new PrismaKnowledgeChunkRepository(params.prisma);
  const vectorStore = new PrismaVectorStoreRepository(params.prisma);
  const genRepo = new PrismaIndexGenerationRepository(params.prisma);
  const vecJobRepo = new PrismaVectorIndexingJobRepository(params.prisma);

  const parser = new CompositeDocumentParserAdapter();
  const normalizer = new DeterministicDocumentNormalizerService(
    new DeterministicLanguageDetectorService(),
  );
  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const chunker = new StructureAwareChunkerService(tokenizer);
  const validator = new DocumentContentValidatorService(params.aiConfig);
  const embeddingProvider = params.embeddingOverride ?? new OllamaEmbeddingAdapter(params.aiConfig);

  const processingPipeline = new DocumentProcessingPipelineService(
    parser,
    normalizer,
    chunker,
    chunkRepo,
    params.storage,
    undefined,
    undefined,
    metricsSvc,
  );

  const embeddingPipeline = new EmbeddingGenerationPipelineService(
    embeddingProvider,
    params.aiConfig,
    undefined,
    metricsSvc,
  );

  const vectorIndexing = new VectorIndexingOrchestratorService(
    genRepo,
    vectorStore,
    vecJobRepo,
    chunkRepo,
    embeddingPipeline,
    params.aiConfig,
    prismaSvc,
    docRepo,
    undefined,
    undefined,
    metricsSvc,
  );

  const orchestrator = new IngestionOrchestratorService(
    docRepo,
    jobRepo,
    params.storage,
    vectorIndexing,
    processingPipeline,
    validator,
    undefined,
    undefined,
    undefined,
    undefined,
    metricsSvc,
  );

  // Pass undefined for orchestrator so we can time upload+validation+jobCreation independently of orchestrator.processJob
  const uploadSvc = new SecureDocumentUploadService(
    params.storage,
    docRepo,
    jobRepo,
    validator,
    undefined,
    undefined,
    undefined,
    metricsSvc,
  );

  return {
    uploadSvc,
    orchestrator,
    metricsSvc,
    processingPipeline,
    embeddingPipeline,
    vectorIndexing,
  };
}

async function main(): Promise<void> {
  process.env.DATABASE_URL = BENCH_DB_URL;

  const tempStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinergy-ingest-bench-'));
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
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    embeddingBatchSize: 16,
    embeddingMaxConcurrent: 2,
    gpuTelemetryEnabled: true,
    resourceTelemetryEnabled: true,
  };

  const prisma = new PrismaClient({ datasources: { db: { url: BENCH_DB_URL } } });
  await prisma.$connect();

  const resourceAdapter = new LocalResourceTelemetryAdapter(aiConfig);
  const gpuAdapter = new NvidiaGpuTelemetryAdapter(aiConfig);

  try {
    for (const t of [TENANT_INGEST, TENANT_CONC1, TENANT_CONC2, TENANT_FAIL]) {
      await cleanTenant(prisma, t);
    }

    const stack = buildIngestionStack({ prisma, storage, aiConfig });

    // Dataset definitions
    const smallTxt = EVALUATION_CORPUS.find((d) => d.id === 'eval-08-txt-accents')!;
    const smallPdfEs = EVALUATION_CORPUS.find((d) => d.id === 'eval-01-es-pdf')!;
    const smallPdf = EVALUATION_CORPUS.find((d) => d.id === 'eval-02-en-pdf')!;
    const multiPdf = EVALUATION_CORPUS.find((d) => d.id === 'eval-03-multipage-pdf')!;
    const medDocx = EVALUATION_CORPUS.find((d) => d.id === 'eval-05-docx-tables')!;
    const largeMd = EVALUATION_CORPUS.find((d) => d.id === 'eval-10-long-doc')!;
    const xlMdBuf = buildExtraLargeMarkdown(36);

    const datasetDefs = [
      {
        id: 'I-01-SMALL-TXT',
        name: smallTxt.name,
        mime: smallTxt.mimeType,
        buf: smallTxt.getBuffer(),
        cold: false,
      },
      {
        id: 'I-02-SMALL-PDF-COLD',
        name: smallPdf.name,
        mime: smallPdf.mimeType,
        buf: smallPdf.getBuffer(),
        cold: true,
      },
      {
        id: 'I-03-SMALL-PDF-WARM',
        name: smallPdfEs.name,
        mime: smallPdfEs.mimeType,
        buf: smallPdfEs.getBuffer(),
        cold: false,
      },
      {
        id: 'I-04-MULTIPAGE-PDF',
        name: multiPdf.name,
        mime: multiPdf.mimeType,
        buf: multiPdf.getBuffer(),
        cold: false,
      },
      {
        id: 'I-05-MEDIUM-DOCX',
        name: medDocx.name,
        mime: medDocx.mimeType,
        buf: medDocx.getBuffer(),
        cold: false,
      },
      {
        id: 'I-06-LARGE-MD',
        name: largeMd.name,
        mime: largeMd.mimeType,
        buf: largeMd.getBuffer(),
        cold: false,
      },
      {
        id: 'I-07-XL-MD',
        name: 'manual_extendido_xl.md',
        mime: 'text/markdown',
        buf: xlMdBuf,
        cold: false,
      },
    ];

    console.log('[INGEST-BENCH] 1. Running stage-level ingestion benchmarks...');
    const stageResults: Array<Record<string, unknown>> = [];

    for (let i = 0; i < datasetDefs.length; i++) {
      const def = datasetDefs[i]!;
      if (def.cold) {
        try {
          await execFileAsync('ollama', ['stop', 'bge-m3:latest'], {
            timeout: 5000,
            windowsHide: true,
          });
        } catch {
          // ignore
        }
      }

      const snapBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
      const tUpload0 = performance.now();
      const uploadRes = await stack.uploadSvc.uploadDocument({
        tenantId: TENANT_INGEST,
        uploadedBy: 'bench-user',
        file: {
          originalFileName: `${i}_${def.name}`,
          mimeType: def.mime,
          buffer: def.buf,
          size: def.buf.length,
        },
        title: `${def.id} (${i})`,
        visibilityScope: VisibilityScope.ALL_STAFF,
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
      });
      const uploadAndJobMs = Number((performance.now() - tUpload0).toFixed(2));

      const tProc0 = performance.now();
      const finalJob = await stack.orchestrator.processJob(uploadRes.ingestionJobId, TENANT_INGEST);
      const processingAndIndexMs = Number((performance.now() - tProc0).toFixed(2));
      const totalMs = Number((uploadAndJobMs + processingAndIndexMs).toFixed(2));
      const snapAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);

      // Verify DB correctness (chunks, vectors, tsvector, active revision)
      const chunkCount = await prisma.knowledgeChunk.count({
        where: { tenantId: TENANT_INGEST, documentId: uploadRes.documentId },
      });
      const vecStats = await prisma.$queryRawUnsafe<
        Array<{ cnt: string | number; dims: number | null }>
      >(
        `SELECT COUNT(*)::int AS cnt, MIN("dimensions") AS dims FROM "document_embeddings" WHERE "document_id" = $1;`,
        uploadRes.documentId,
      );
      const tsvStats = await prisma.$queryRawUnsafe<Array<{ cnt: string | number }>>(
        `SELECT COUNT(*)::int AS cnt FROM "knowledge_chunks" WHERE "document_id" = $1 AND "tsv" IS NOT NULL;`,
        uploadRes.documentId,
      );
      const docRow = await prisma.knowledgeDocument.findUnique({
        where: { id: uploadRes.documentId },
      });

      const stageSnap = stack.metricsSvc.getMetricSnapshot('ai_ingestion_stage_duration_ms');
      const queueWaitMs =
        finalJob.startedAt && finalJob.createdAt
          ? Math.max(0, finalJob.startedAt.getTime() - finalJob.createdAt.getTime())
          : 0;

      stageResults.push({
        scenarioId: def.id,
        cold: def.cold,
        bytes: def.buf.length,
        mimeType: def.mime,
        uploadAndJobMs,
        queueWaitMs,
        processingAndIndexMs,
        totalMs,
        jobStatus: finalJob.status,
        chunkCount,
        vectorCount: Number(vecStats[0]?.cnt ?? 0),
        vectorDimensions: vecStats[0]?.dims ?? null,
        tsvIndexedCount: Number(tsvStats[0]?.cnt ?? 0),
        docLifecycleStatus: docRow?.lifecycleStatus ?? null,
        activeVersionMatches: docRow?.activeVersionId === uploadRes.versionId,
        resourceBefore: snapBefore,
        resourceAfter: snapAfter,
        stageHistogramCount: stageSnap?.histogramSeries?.length ?? 0,
      });
    }

    // 2. Batch size sweep on XL doc (batchSize 4 vs 8 vs 16)
    console.log('[INGEST-BENCH] 2. Running embedding batch size sweep (4, 8, 16)...');
    const xlChunksRes = await prisma.knowledgeChunk.findMany({
      where: { tenantId: TENANT_INGEST },
      take: 25,
      orderBy: { createdAt: 'desc' },
    });
    const batchSweep: Array<Record<string, unknown>> = [];
    const embeddingAdapter = new OllamaEmbeddingAdapter(aiConfig);
    const textsForBatch = xlChunksRes.map((c) => c.content);

    for (const bs of [4, 8, 16]) {
      const cfg = { ...aiConfig, embeddingBatchSize: bs };
      const adapter = new OllamaEmbeddingAdapter(cfg);
      const t0 = performance.now();
      let vectorsGenerated = 0;
      for (let off = 0; off < textsForBatch.length; off += bs) {
        const slice = textsForBatch.slice(off, off + bs);
        const vecs = await adapter.generateBatchEmbeddings(slice);
        vectorsGenerated += vecs.length;
      }
      const durationMs = Number((performance.now() - t0).toFixed(2));
      batchSweep.push({
        batchSize: bs,
        chunkCount: textsForBatch.length,
        vectorsGenerated,
        durationMs,
        vectorsPerSec: Number(((vectorsGenerated / Math.max(1, durationMs)) * 1000).toFixed(2)),
      });
    }
    void embeddingAdapter;

    // 3. Concurrency Comparison (1 vs 2 across 5 docs)
    console.log('[INGEST-BENCH] 3. Running ingestion concurrency comparison (1 vs 2)...');
    const concDocs = [smallTxt, smallPdf, multiPdf, medDocx, largeMd];

    const runConcurrentBatch = async (tenantId: string, concurrency: number) => {
      const concStack = buildIngestionStack({ prisma, storage, aiConfig });
      const wall0 = performance.now();
      let idx = 0;
      let succeeded = 0;
      let failed = 0;
      let totalChunks = 0;

      const worker = async () => {
        while (true) {
          const cur = idx++;
          if (cur >= concDocs.length) return;
          const item = concDocs[cur]!;
          try {
            const buf = item.getBuffer();
            const up = await concStack.uploadSvc.uploadDocument({
              tenantId,
              uploadedBy: 'bench-user',
              file: {
                originalFileName: `conc_${cur}_${item.name}`,
                mimeType: item.mimeType,
                buffer: buf,
                size: buf.length,
              },
              title: `Conc ${cur} ${item.name}`,
              visibilityScope: VisibilityScope.ALL_STAFF,
              category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
              dataClassification: DataClassification.INTERNAL,
            });
            const job = await concStack.orchestrator.processJob(up.ingestionJobId, tenantId);
            if (job.status === 'READY') {
              succeeded++;
              totalChunks += await prisma.knowledgeChunk.count({
                where: { tenantId, documentId: up.documentId },
              });
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      const elapsedMs = Number((performance.now() - wall0).toFixed(2));
      return {
        concurrency,
        submittedDocs: concDocs.length,
        succeededDocs: succeeded,
        failedDocs: failed,
        totalChunks,
        elapsedMs,
        docsPerMin: Number(((succeeded / Math.max(1, elapsedMs)) * 60_000).toFixed(2)),
        chunksPerSec: Number(((totalChunks / Math.max(1, elapsedMs)) * 1000).toFixed(2)),
      };
    };

    const conc1Res = await runConcurrentBatch(TENANT_CONC1, 1);
    const conc2Res = await runConcurrentBatch(TENANT_CONC2, 2);

    // 4. Controlled Failure & Retry Overhead
    console.log('[INGEST-BENCH] 4. Running controlled failure & retry overhead tests...');
    let validationRejectedMs = 0;
    let validationErrorCode = 'NONE';
    const tVal0 = performance.now();
    try {
      await stack.uploadSvc.uploadDocument({
        tenantId: TENANT_FAIL,
        uploadedBy: 'bench-user',
        file: {
          originalFileName: 'corrupt.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('NOT_A_VALID_PDF_HEADER', 'utf8'),
          size: 22,
        },
        visibilityScope: VisibilityScope.ALL_STAFF,
      });
    } catch (err: unknown) {
      validationRejectedMs = Number((performance.now() - tVal0).toFixed(2));
      validationErrorCode = err instanceof Error ? err.name : 'ERROR';
    }

    // Transient embedding failure on attempt 1 -> retry recovery on attempt 2
    let embCalls = 0;
    const realEmb = new OllamaEmbeddingAdapter(aiConfig);
    const flakyEmb: IEmbeddingProviderPort = {
      getDimensions: () => 1024,
      getModelIdentifier: () => realEmb.getModelIdentifier(),
      getModelMetadata: () => realEmb.getModelMetadata(),
      resolveProfile: () => realEmb.resolveProfile(),
      generateEmbedding: (t, o) => realEmb.generateEmbedding(t, o),
      generateBatchEmbeddings: async (texts, opts) => {
        embCalls++;
        if (embCalls === 1) {
          throw new Error('Simulated transient Ollama timeout');
        }
        return realEmb.generateBatchEmbeddings(texts, opts);
      },
    };
    const retryStack = buildIngestionStack({
      prisma,
      storage,
      aiConfig,
      embeddingOverride: flakyEmb,
    });
    const retryUp = await retryStack.uploadSvc.uploadDocument({
      tenantId: TENANT_FAIL,
      uploadedBy: 'bench-user',
      file: {
        originalFileName: 'retry_test.txt',
        mimeType: 'text/plain',
        buffer: smallTxt.getBuffer(),
        size: smallTxt.getBuffer().length,
      },
      title: 'Retry Recovery Test',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
    });
    const tRetry0 = performance.now();
    const retryJob = await retryStack.orchestrator.processJob(retryUp.ingestionJobId, TENANT_FAIL);
    const retryDurationMs = Number((performance.now() - tRetry0).toFixed(2));

    // Terminal failure (always failing embedding)
    const deadEmb: IEmbeddingProviderPort = {
      getDimensions: () => 1024,
      getModelIdentifier: () => realEmb.getModelIdentifier(),
      getModelMetadata: () => realEmb.getModelMetadata(),
      resolveProfile: () => realEmb.resolveProfile(),
      generateEmbedding: async () => {
        throw new Error('Simulated permanent embedding failure');
      },
      generateBatchEmbeddings: async () => {
        throw new Error('Simulated permanent embedding failure');
      },
    };
    const deadStack = buildIngestionStack({
      prisma,
      storage,
      aiConfig,
      embeddingOverride: deadEmb,
    });
    const deadBuf = Buffer.concat([
      smallTxt.getBuffer(),
      Buffer.from('\n// terminal-fail-variant', 'utf8'),
    ]);
    const deadUp = await deadStack.uploadSvc.uploadDocument({
      tenantId: TENANT_FAIL,
      uploadedBy: 'bench-user',
      file: {
        originalFileName: 'terminal_fail.txt',
        mimeType: 'text/plain',
        buffer: deadBuf,
        size: deadBuf.length,
      },
      title: 'Terminal Failure Test',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
    });
    const tDead0 = performance.now();
    let deadJobStatus = 'UNKNOWN';
    try {
      const dj = await deadStack.orchestrator.processJob(deadUp.ingestionJobId, TENANT_FAIL);
      deadJobStatus = dj.status;
    } catch {
      const djRow = await prisma.ingestionJob.findUnique({ where: { id: deadUp.ingestionJobId } });
      deadJobStatus = djRow?.status ?? 'THROWN';
    }
    const deadDurationMs = Number((performance.now() - tDead0).toFixed(2));
    const deadVectorsCount = await prisma.$queryRawUnsafe<Array<{ cnt: string | number }>>(
      `SELECT COUNT(*)::int AS cnt FROM "document_embeddings" WHERE "document_id" = $1;`,
      deadUp.documentId,
    );
    const deadDocRow = await prisma.knowledgeDocument.findUnique({
      where: { id: deadUp.documentId },
    });

    const envMeta = await collectBenchmarkEnvironmentMetadata({
      datasetVersion: 'eval-corpus-v1+xl-synthetic',
      modelConfig: {
        llmProvider: 'ollama',
        llmModel: 'qwen3:4b',
        embeddingProvider: 'ollama',
        embeddingModel: 'bge-m3:latest',
        embeddingDimensions: 1024,
      },
      aiConfig,
    });

    const outPath = path.resolve('docs/ai/performance/artifacts/AI-11.9-INGESTION.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          environment: envMeta,
          stageResults,
          batchSweep,
          concurrencyComparison: {
            conc1: conc1Res,
            conc2: conc2Res,
          },
          failureAndRetry: {
            validationRejection: {
              durationMs: validationRejectedMs,
              errorCode: validationErrorCode,
            },
            transientRetryRecovery: {
              durationMs: retryDurationMs,
              embeddingAttempts: embCalls,
              finalJobStatus: retryJob.status,
              attemptCount: retryJob.attemptCount,
            },
            terminalFailure: {
              durationMs: deadDurationMs,
              finalJobStatus: deadJobStatus,
              persistedVectors: Number(deadVectorsCount[0]?.cnt ?? 0),
              docLifecycleStatus: deadDocRow?.lifecycleStatus ?? null,
              docActiveVersionId: deadDocRow?.activeVersionId ?? null,
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`[INGEST-BENCH] Saved artifact: ${outPath}`);
  } finally {
    for (const t of [TENANT_INGEST, TENANT_CONC1, TENANT_CONC2, TENANT_FAIL]) {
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
