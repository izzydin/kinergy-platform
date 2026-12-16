import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { RetrievalAuthContext, VisibilityScope } from '@kinergy-platform/core';
import {
  PrismaIndexGenerationRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '@kinergy-platform/core/server';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { OllamaEmbeddingAdapter } from '../../adapters/embedding/ollama-embedding.adapter';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import {
  NodeBenchmarkEnvironmentProvider,
  NodeResourceMonitorAdapter,
} from '../benchmark/node-resource-monitor.adapter';
import {
  RetrievalBenchmarkRunResult,
  runRetrievalStrategyBenchmark,
} from '../benchmark/retrieval-benchmark';

async function main(): Promise<void> {
  const liveConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    embeddingProvider: 'ollama',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    resourceTelemetryEnabled: true,
    gpuTelemetryEnabled: true,
  };

  const envProvider = new NodeBenchmarkEnvironmentProvider(liveConfig);
  const resourceMonitor = new NodeResourceMonitorAdapter(liveConfig);

  // 1. Isolated RRF_FUSION (no DB or Ollama required)
  const rrfFusion = await runRetrievalStrategyBenchmark({
    strategy: 'RRF_FUSION',
    environmentProvider: envProvider,
    resourceMonitor,
    warmUpIterations: 3,
    measuredIterations: 30,
    topK: 5,
    rrfConstant: 60,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.5-rrf-fusion-v1',
    correlationId: 'corr-ai-12.5.5-rrf',
  });

  // 2. Check HYBRID_RERANKED availability (default disabled/mock)
  const hybridReranked = await runRetrievalStrategyBenchmark({
    strategy: 'HYBRID_RERANKED',
    environmentProvider: envProvider,
    rerankerEnabled: liveConfig.retrievalRerankerEnabled,
    rerankerProvider: liveConfig.retrievalRerankerProvider,
  });

  // 3. Connect to PostgreSQL for SEMANTIC, KEYWORD, HYBRID
  const dbUrl =
    process.env.DATABASE_URL ??
    'postgresql://kinergy_user:kinergy_secure_pass@localhost:5433/kinergy_dev';
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });

  let dbAvailable: boolean;
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }

  let semantic: RetrievalBenchmarkRunResult | null = null;
  let keyword: RetrievalBenchmarkRunResult | null = null;
  let hybrid: RetrievalBenchmarkRunResult | null = null;

  if (dbAvailable) {
    try {
      const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
      const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);
      const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
      const generationRepo = new PrismaIndexGenerationRepository(prisma);
      const embeddingAdapter = new OllamaEmbeddingAdapter(liveConfig);
      const queryEmbeddingUseCase = new QueryEmbeddingService(embeddingAdapter, liveConfig);
      const securityPolicy = new RetrievalSecurityPolicyService(docRepo);

      const searchService = new SecureSemanticSearchService(
        queryEmbeddingUseCase,
        semanticRepo,
        generationRepo,
        securityPolicy,
        liveConfig,
        undefined,
        lexicalRepo,
      );

      const authContext: RetrievalAuthContext = {
        tenantId: 'tenant-kinergy-main',
        userId: 'benchmark-runner',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      };

      keyword = await runRetrievalStrategyBenchmark({
        strategy: 'KEYWORD',
        semanticSearchUseCase: searchService,
        authContext,
        environmentProvider: envProvider,
        resourceMonitor,
        topK: 5,
        warmUpIterations: 2,
        measuredIterations: 20,
        resourceSamplingEnabled: true,
        resourceSampleIntervalMs: 250,
        runId: 'ai-12.5.5-keyword-v1',
        correlationId: 'corr-ai-12.5.5-keyword',
      });

      semantic = await runRetrievalStrategyBenchmark({
        strategy: 'SEMANTIC',
        semanticSearchUseCase: searchService,
        authContext,
        environmentProvider: envProvider,
        resourceMonitor,
        topK: 5,
        minSimilarity: 0.4,
        warmUpIterations: 2,
        measuredIterations: 20,
        resourceSamplingEnabled: true,
        resourceSampleIntervalMs: 250,
        runId: 'ai-12.5.5-semantic-v1',
        correlationId: 'corr-ai-12.5.5-semantic',
      });

      hybrid = await runRetrievalStrategyBenchmark({
        strategy: 'HYBRID',
        semanticSearchUseCase: searchService,
        authContext,
        environmentProvider: envProvider,
        resourceMonitor,
        topK: 5,
        minSimilarity: 0.4,
        warmUpIterations: 2,
        measuredIterations: 20,
        resourceSamplingEnabled: true,
        resourceSampleIntervalMs: 250,
        runId: 'ai-12.5.5-hybrid-v1',
        correlationId: 'corr-ai-12.5.5-hybrid',
      });
    } finally {
      await prisma.$disconnect();
    }
  } else {
    await prisma.$disconnect();
  }

  const outPath = path.resolve(
    process.cwd(),
    'apps/api/src/ai/evaluation/results/ai-12.5.5-retrieval-benchmark.json',
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        dbAvailable,
        strategies: {
          rrfFusion,
          hybridReranked,
          keyword,
          semantic,
          hybrid,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const summarize = (r: RetrievalBenchmarkRunResult | null) =>
    r === null
      ? null
      : !r.executable
        ? { executable: false, reason: r.unavailabilityReason }
        : {
            executable: true,
            status: r.benchmarkResult?.execution.status,
            configFingerprint: r.configFingerprint,
            total: r.stageBreakdown?.total,
            embedding: r.stageBreakdown?.embedding,
            semanticSearch: r.stageBreakdown?.semanticSearch,
            lexicalSearch: r.stageBreakdown?.lexicalSearch,
            resultCountDistribution: r.resultCountDistribution,
          };

  console.log(
    JSON.stringify(
      {
        status: 'COMPLETED',
        dbAvailable,
        outputPath: outPath,
        rrfFusion: summarize(rrfFusion),
        hybridReranked: summarize(hybridReranked),
        keyword: summarize(keyword),
        semantic: summarize(semantic),
        hybrid: summarize(hybrid),
      },
      null,
      2,
    ),
  );
}

void main();
