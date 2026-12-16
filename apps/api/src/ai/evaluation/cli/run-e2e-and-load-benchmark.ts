import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { RetrievalSearchMode } from '@kinergy-platform/core';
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
  NodeBenchmarkEnvironmentProvider,
  NodeResourceMonitorAdapter,
} from '../benchmark/node-resource-monitor.adapter';
import {
  runControlledLoadBenchmark,
  runEndToEndRagBenchmark,
} from '../benchmark/e2e-and-load-benchmark';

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

  const dbUrl =
    process.env.DATABASE_URL ??
    'postgresql://kinergy_user:kinergy_secure_pass@localhost:5433/kinergy_dev';
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });

  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err: unknown) {
    console.error(
      JSON.stringify({
        status: 'BLOCKED',
        reason: 'PostgreSQL unavailable for live E2E benchmark.',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    await prisma.$disconnect();
    process.exitCode = 1;
    return;
  }

  try {
    const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
    const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);
    const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
    const generationRepo = new PrismaIndexGenerationRepository(prisma);
    const embeddingAdapter = new OllamaEmbeddingAdapter(liveConfig);
    const llmAdapter = new OllamaLLMAdapter(liveConfig);

    const [embHealth, llmHealth] = await Promise.all([
      embeddingAdapter.checkHealth(),
      llmAdapter.checkHealth(),
    ]);
    if (!embHealth.isHealthy || !llmHealth.isHealthy) {
      console.error(
        JSON.stringify({
          status: 'BLOCKED',
          reason: 'Ollama models unavailable.',
          embHealth,
          llmHealth,
        }),
      );
      process.exitCode = 1;
      return;
    }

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

    const tokenizer = new DeterministicBpeTokenizerAdapter();
    const contextBuilder = new RAGContextBuilderService(tokenizer, liveConfig);
    const groundedGeneration = new GroundedGenerationService(llmAdapter, liveConfig);
    const citationValidator = new CitationValidatorService();

    const ragOrchestrator = new RAGOrchestratorService(
      searchService,
      contextBuilder,
      groundedGeneration,
      citationValidator,
      undefined,
      undefined,
      liveConfig,
    );

    const envProvider = new NodeBenchmarkEnvironmentProvider(liveConfig);
    const resourceMonitor = new NodeResourceMonitorAdapter(liveConfig);

    const e2eSequential = await runEndToEndRagBenchmark({
      generateGroundedAnswerUseCase: ragOrchestrator,
      environmentProvider: envProvider,
      resourceMonitor,
      searchMode: RetrievalSearchMode.HYBRID,
      topK: 5,
      minSimilarity: 0.4,
      warmUpIterations: 1,
      measuredIterations: 6,
      concurrency: 1,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 250,
      runId: 'ai-12.5.7-e2e-seq-v1',
      correlationId: 'corr-ai-12.5.7-e2e',
    });

    const loadSequential = await runControlledLoadBenchmark({
      pattern: 'SEQUENTIAL',
      generateGroundedAnswerUseCase: ragOrchestrator,
      environmentProvider: envProvider,
      resourceMonitor,
      searchMode: RetrievalSearchMode.HYBRID,
      concurrency: 1,
      maxRequests: 4,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 250,
      runId: 'ai-12.5.7-load-seq-v1',
      correlationId: 'corr-ai-12.5.7-load-seq',
    });

    const loadLowConcurrency = await runControlledLoadBenchmark({
      pattern: 'LOW_CONCURRENCY',
      generateGroundedAnswerUseCase: ragOrchestrator,
      environmentProvider: envProvider,
      resourceMonitor,
      searchMode: RetrievalSearchMode.HYBRID,
      concurrency: 2,
      maxRequests: 6,
      resourceSamplingEnabled: true,
      resourceSampleIntervalMs: 250,
      runId: 'ai-12.5.7-load-c2-v1',
      correlationId: 'corr-ai-12.5.7-load-c2',
    });

    const outPath = path.resolve(
      process.cwd(),
      'apps/api/src/ai/evaluation/results/ai-12.5.7-e2e-load-benchmark.json',
    );
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAtIso: new Date().toISOString(),
          e2eSequential,
          loadSequential,
          loadLowConcurrency,
        },
        null,
        2,
      ),
      'utf8',
    );

    console.log(
      JSON.stringify(
        {
          status: 'COMPLETED',
          outputPath: outPath,
          e2eSequential: {
            status: e2eSequential.benchmarkResult.execution.status,
            coldStartMs: e2eSequential.coldStartWarmUpDurationsMs,
            stats: e2eSequential.endToEndLatencyStats,
            outcomes: e2eSequential.outcomes,
            peaks: e2eSequential.benchmarkResult.resourceMonitoring.peaks,
          },
          loadSequential: {
            status: loadSequential.runStatus,
            counters: loadSequential.counters,
            throughput: loadSequential.throughput,
            latencyStats: loadSequential.latencyStats,
            saturationIndicators: loadSequential.saturationIndicators,
          },
          loadLowConcurrency: {
            status: loadLowConcurrency.runStatus,
            counters: loadLowConcurrency.counters,
            throughput: loadLowConcurrency.throughput,
            latencyStats: loadLowConcurrency.latencyStats,
            saturationIndicators: loadLowConcurrency.saturationIndicators,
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
