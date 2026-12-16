import * as fs from 'fs';
import * as path from 'path';
import {
  GenerationEvaluationAdapter,
  RetrievalAuthContext,
  VisibilityScope,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { DeterministicBpeTokenizerAdapter } from '../../adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import {
  NodeBenchmarkEnvironmentProvider,
  NodeResourceMonitorAdapter,
} from '../benchmark/node-resource-monitor.adapter';
import {
  runGroundedGenerationBenchmark,
  runStreamingTTFTBenchmark,
} from '../benchmark/generation-benchmark';

async function main(): Promise<void> {
  const liveConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    chatModel: 'qwen3:4b',
    llmModel: 'qwen3:4b',
    resourceTelemetryEnabled: true,
    gpuTelemetryEnabled: true,
  };

  const llmAdapter = new OllamaLLMAdapter(liveConfig);
  const health = await llmAdapter.checkHealth();
  if (!health.isHealthy) {
    console.error(
      JSON.stringify({
        status: 'BLOCKED',
        reason: `Ollama LLM model '${liveConfig.chatModel}' is unavailable at ${liveConfig.ollamaBaseUrl}.`,
      }),
    );
    process.exitCode = 1;
    return;
  }

  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const contextBuilder = new RAGContextBuilderService(tokenizer, liveConfig);
  const groundedGeneration = new GroundedGenerationService(llmAdapter, liveConfig);
  const citationValidator = new CitationValidatorService();
  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-kinergy-main',
    userId: 'benchmark-runner',
    roles: ['ADMIN'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  const generationAdapter = new GenerationEvaluationAdapter(
    contextBuilder,
    groundedGeneration,
    citationValidator,
    'ollama',
    authContext,
  );

  const envProvider = new NodeBenchmarkEnvironmentProvider(liveConfig);
  const resourceMonitor = new NodeResourceMonitorAdapter(liveConfig);

  const grounded = await runGroundedGenerationBenchmark({
    generationAdapter,
    environmentProvider: envProvider,
    resourceMonitor,
    authContext,
    modelName: 'qwen3:4b',
    temperature: 0.2,
    maxTokens: 256,
    warmUpIterations: 1,
    measuredIterations: 8,
    concurrency: 1,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.6-qwen3-grounded-v1',
    correlationId: 'corr-ai-12.5.6-grounded',
  });

  const streamingTtft = await runStreamingTTFTBenchmark({
    llmProvider: llmAdapter,
    environmentProvider: envProvider,
    resourceMonitor,
    modelName: 'qwen3:4b',
    temperature: 0.2,
    maxTokens: 128,
    warmUpIterations: 1,
    measuredIterations: 4,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.6-qwen3-stream-v1',
    correlationId: 'corr-ai-12.5.6-stream',
  });

  const outPath = path.resolve(
    process.cwd(),
    'apps/api/src/ai/evaluation/results/ai-12.5.6-qwen3-generation-benchmark.json',
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        modelHealth: health,
        workloads: {
          grounded,
          streamingTtft,
        },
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
        grounded: {
          status: grounded.benchmarkResult.execution.status,
          coldStartMs: grounded.coldStartWarmUpDurationsMs,
          totalLatencyStats: grounded.totalLatencyStats,
          ttftAvailability: grounded.ttftAvailability,
          tokenSummary: grounded.tokenSummary,
          outcomes: grounded.outcomes,
          peaks: grounded.benchmarkResult.resourceMonitoring.peaks,
        },
        streamingTtft: {
          status: streamingTtft.benchmarkResult.execution.status,
          coldStartTtftMs: streamingTtft.coldStartWarmUpTtftMs,
          ttftStats: streamingTtft.ttftStats,
          totalStreamStats: streamingTtft.totalStreamStats,
          peaks: streamingTtft.benchmarkResult.resourceMonitoring.peaks,
        },
      },
      null,
      2,
    ),
  );
}

void main();
