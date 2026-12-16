import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import {
  GenerationEvaluationAdapter,
  RetrievalAuthContext,
  RetrievalSearchMode,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaIndexGenerationRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '@kinergy-platform/core/server';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { OllamaEmbeddingAdapter } from '../../adapters/embedding/ollama-embedding.adapter';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { DeterministicBpeTokenizerAdapter } from '../../adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import {
  BenchmarkSuiteOrchestrator,
  FilesystemBenchmarkSuiteStore,
  PrerequisiteBlockedError,
} from '../benchmark/benchmark-suite-orchestrator';
import {
  runBatchEmbeddingBenchmark,
  runSingleQueryEmbeddingBenchmark,
} from '../benchmark/embedding-benchmark';
import {
  runControlledLoadBenchmark,
  runEndToEndRagBenchmark,
} from '../benchmark/e2e-and-load-benchmark';
import {
  runGroundedGenerationBenchmark,
  runStreamingTTFTBenchmark,
} from '../benchmark/generation-benchmark';
import {
  NodeBenchmarkEnvironmentProvider,
  NodeResourceMonitorAdapter,
} from '../benchmark/node-resource-monitor.adapter';
import { runRetrievalStrategyBenchmark } from '../benchmark/retrieval-benchmark';

async function main(): Promise<void> {
  const liveConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    embeddingProvider: 'ollama',
    chatModel: 'qwen3:4b',
    llmModel: 'qwen3:4b',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    resourceTelemetryEnabled: true,
    gpuTelemetryEnabled: true,
  };

  const resultsDir = path.resolve(process.cwd(), 'apps/api/src/ai/evaluation/results');
  const store = new FilesystemBenchmarkSuiteStore(resultsDir);
  const envProvider = new NodeBenchmarkEnvironmentProvider(liveConfig);
  const resourceMonitor = new NodeResourceMonitorAdapter(liveConfig);
  const orchestrator = new BenchmarkSuiteOrchestrator(envProvider, store);

  const embeddingAdapter = new OllamaEmbeddingAdapter(liveConfig);
  const llmAdapter = new OllamaLLMAdapter(liveConfig);
  const queryEmbeddingService = new QueryEmbeddingService(embeddingAdapter, liveConfig);

  const dbUrl =
    process.env.DATABASE_URL ??
    'postgresql://kinergy_user:kinergy_secure_pass@localhost:5433/kinergy_dev';
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });

  let dbAvailable = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }

  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-kinergy-main',
    userId: 'benchmark-runner',
    roles: ['ADMIN'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);
  const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
  const generationRepo = new PrismaIndexGenerationRepository(prisma);
  const securityPolicy = new RetrievalSecurityPolicyService(docRepo);
  const searchService = new SecureSemanticSearchService(
    queryEmbeddingService,
    semanticRepo,
    generationRepo,
    securityPolicy,
    liveConfig,
    undefined,
    lexicalRepo,
  );

  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const contextBuilder = new RAGContextBuilderService(tokenizer, liveConfig);
  const groundedGeneration = new GroundedGenerationService(llmAdapter, liveConfig);
  const citationValidator = new CitationValidatorService();
  const generationAdapter = new GenerationEvaluationAdapter(
    contextBuilder,
    groundedGeneration,
    citationValidator,
    'ollama',
    authContext,
  );
  const ragOrchestrator = new RAGOrchestratorService(
    searchService,
    contextBuilder,
    groundedGeneration,
    citationValidator,
    undefined,
    undefined,
    liveConfig,
  );

  try {
    const suiteRunId = `ai-12.5.8-baseline-suite-${Date.now()}`;
    const report = await orchestrator.executeSuite({
      suiteRunId,
      categories: ['EMBEDDING', 'RETRIEVAL', 'GENERATION', 'END_TO_END', 'LOAD'],
      datasetVersion: '1.0.0',
      datasetPartition: 'synthetic-benchmark-v1',
      cacheStateNote: 'Warm-up iterations executed and excluded from steady-state percentiles.',
      runners: {
        runEmbedding: async () => {
          const health = await embeddingAdapter.checkHealth();
          if (!health.isHealthy) {
            throw new PrerequisiteBlockedError(['Ollama:bge-m3:latest'], 'BGE-M3 unavailable');
          }
          const singleQuery = await runSingleQueryEmbeddingBenchmark({
            queryEmbeddingUseCase: queryEmbeddingService,
            environmentProvider: envProvider,
            resourceMonitor,
            warmUpIterations: 2,
            measuredIterations: 20,
          });
          const batch = await runBatchEmbeddingBenchmark({
            embeddingProvider: embeddingAdapter,
            environmentProvider: envProvider,
            resourceMonitor,
            batchSize: 4,
            warmUpIterations: 1,
            measuredIterations: 10,
          });
          return { singleQuery, batch };
        },
        runRetrieval: async () => {
          const rrfFusion = await runRetrievalStrategyBenchmark({
            strategy: 'RRF_FUSION',
            environmentProvider: envProvider,
            resourceMonitor,
            warmUpIterations: 2,
            measuredIterations: 20,
          });
          const hybridReranked = await runRetrievalStrategyBenchmark({
            strategy: 'HYBRID_RERANKED',
            environmentProvider: envProvider,
            rerankerEnabled: liveConfig.retrievalRerankerEnabled,
            rerankerProvider: liveConfig.retrievalRerankerProvider,
          });
          if (!dbAvailable) {
            throw new PrerequisiteBlockedError(['PostgreSQL+pgvector'], 'Database unreachable');
          }
          const keyword = await runRetrievalStrategyBenchmark({
            strategy: 'KEYWORD',
            semanticSearchUseCase: searchService,
            authContext,
            environmentProvider: envProvider,
            resourceMonitor,
            warmUpIterations: 2,
            measuredIterations: 20,
          });
          const semantic = await runRetrievalStrategyBenchmark({
            strategy: 'SEMANTIC',
            semanticSearchUseCase: searchService,
            authContext,
            environmentProvider: envProvider,
            resourceMonitor,
            minSimilarity: 0.4,
            warmUpIterations: 2,
            measuredIterations: 20,
          });
          const hybrid = await runRetrievalStrategyBenchmark({
            strategy: 'HYBRID',
            semanticSearchUseCase: searchService,
            authContext,
            environmentProvider: envProvider,
            resourceMonitor,
            minSimilarity: 0.4,
            warmUpIterations: 2,
            measuredIterations: 20,
          });
          return { rrfFusion, keyword, semantic, hybrid, hybridReranked };
        },
        runGeneration: async () => {
          const health = await llmAdapter.checkHealth();
          if (!health.isHealthy) {
            throw new PrerequisiteBlockedError(['Ollama:qwen3:4b'], 'Qwen3 unavailable');
          }
          const grounded = await runGroundedGenerationBenchmark({
            generationAdapter,
            environmentProvider: envProvider,
            resourceMonitor,
            authContext,
            warmUpIterations: 1,
            measuredIterations: 6,
            maxTokens: 256,
          });
          const streamingTtft = await runStreamingTTFTBenchmark({
            llmProvider: llmAdapter,
            environmentProvider: envProvider,
            resourceMonitor,
            warmUpIterations: 1,
            measuredIterations: 4,
            maxTokens: 128,
          });
          return { grounded, streamingTtft };
        },
        runEndToEnd: async () => {
          if (!dbAvailable) {
            throw new PrerequisiteBlockedError(['PostgreSQL+pgvector'], 'Database unreachable');
          }
          return runEndToEndRagBenchmark({
            generateGroundedAnswerUseCase: ragOrchestrator,
            environmentProvider: envProvider,
            resourceMonitor,
            authContext,
            searchMode: RetrievalSearchMode.HYBRID,
            minSimilarity: 0.4,
            warmUpIterations: 1,
            measuredIterations: 6,
          });
        },
        runLoad: async () => {
          if (!dbAvailable) {
            throw new PrerequisiteBlockedError(['PostgreSQL+pgvector'], 'Database unreachable');
          }
          const sequential = await runControlledLoadBenchmark({
            pattern: 'SEQUENTIAL',
            generateGroundedAnswerUseCase: ragOrchestrator,
            environmentProvider: envProvider,
            resourceMonitor,
            authContext,
            searchMode: RetrievalSearchMode.HYBRID,
            concurrency: 1,
            maxRequests: 4,
          });
          const lowConcurrency = await runControlledLoadBenchmark({
            pattern: 'LOW_CONCURRENCY',
            generateGroundedAnswerUseCase: ragOrchestrator,
            environmentProvider: envProvider,
            resourceMonitor,
            authContext,
            searchMode: RetrievalSearchMode.HYBRID,
            concurrency: 2,
            maxRequests: 6,
          });
          return { sequential, lowConcurrency };
        },
      },
    });

    console.log(
      JSON.stringify(
        {
          suiteRunId: report.suiteRunId,
          overallStatus: report.overallStatus,
          fingerprintHash: report.reproducibility.fingerprintHash,
          categories: {
            embedding: report.embedding?.status,
            retrieval: report.retrieval?.status,
            generation: report.generation?.status,
            endToEnd: report.endToEnd?.status,
            load: report.load?.status,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main();
