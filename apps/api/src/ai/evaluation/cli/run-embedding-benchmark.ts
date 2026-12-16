import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import { OllamaEmbeddingAdapter } from '../../adapters/embedding/ollama-embedding.adapter';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import {
  NodeBenchmarkEnvironmentProvider,
  NodeResourceMonitorAdapter,
} from '../benchmark/node-resource-monitor.adapter';
import {
  runBatchEmbeddingBenchmark,
  runSingleQueryEmbeddingBenchmark,
} from '../benchmark/embedding-benchmark';

async function main(): Promise<void> {
  const liveConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    embeddingProvider: 'ollama',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    embeddingBatchSize: 16,
    resourceTelemetryEnabled: true,
    gpuTelemetryEnabled: true,
  };

  const embeddingAdapter = new OllamaEmbeddingAdapter(liveConfig);
  const health = await embeddingAdapter.checkHealth();
  if (!health.isHealthy) {
    console.error(
      JSON.stringify({
        status: 'BLOCKED',
        reason: `Ollama embedding model '${liveConfig.embeddingModel}' is unavailable at ${liveConfig.ollamaBaseUrl}.`,
      }),
    );
    process.exitCode = 1;
    return;
  }

  const queryEmbeddingService = new QueryEmbeddingService(embeddingAdapter, liveConfig);
  const envProvider = new NodeBenchmarkEnvironmentProvider(liveConfig);
  const resourceMonitor = new NodeResourceMonitorAdapter(liveConfig);

  const singleQuery = await runSingleQueryEmbeddingBenchmark({
    queryEmbeddingUseCase: queryEmbeddingService,
    environmentProvider: envProvider,
    resourceMonitor,
    warmUpIterations: 2,
    measuredIterations: 20,
    concurrency: 1,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.4-bge-m3-single-v1',
    correlationId: 'corr-ai-12.5.4-single',
  });

  const batch4 = await runBatchEmbeddingBenchmark({
    embeddingProvider: embeddingAdapter,
    environmentProvider: envProvider,
    resourceMonitor,
    batchSize: 4,
    warmUpIterations: 1,
    measuredIterations: 10,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.4-bge-m3-batch4-v1',
    correlationId: 'corr-ai-12.5.4-batch4',
  });

  const batch16 = await runBatchEmbeddingBenchmark({
    embeddingProvider: embeddingAdapter,
    environmentProvider: envProvider,
    resourceMonitor,
    batchSize: 16,
    warmUpIterations: 1,
    measuredIterations: 10,
    resourceSamplingEnabled: true,
    resourceSampleIntervalMs: 250,
    runId: 'ai-12.5.4-bge-m3-batch16-v1',
    correlationId: 'corr-ai-12.5.4-batch16',
  });

  const outPath = path.resolve(
    process.cwd(),
    'apps/api/src/ai/evaluation/results/ai-12.5.4-bge-m3-benchmark.json',
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const payload = {
    generatedAtIso: new Date().toISOString(),
    modelHealth: health,
    workloads: {
      singleQuery,
      batch4,
      batch16,
    },
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');

  console.log(
    JSON.stringify(
      {
        status: 'COMPLETED',
        outputPath: outPath,
        singleQuery: {
          status: singleQuery.benchmarkResult.execution.status,
          coldStartMs: singleQuery.coldStartWarmUpDurationsMs,
          stats: singleQuery.steadyStateStats,
          rps: singleQuery.benchmarkResult.throughput.requestsPerSecond,
          peaks: singleQuery.benchmarkResult.resourceMonitoring.peaks,
        },
        batch4: {
          status: batch4.benchmarkResult.execution.status,
          coldStartMs: batch4.coldStartWarmUpDurationsMs,
          stats: batch4.steadyStateStats,
          effectivePerItemMs: batch4.effectivePerItemLatencyMs,
          itemsPerSec: batch4.itemsPerSecond,
          peaks: batch4.benchmarkResult.resourceMonitoring.peaks,
        },
        batch16: {
          status: batch16.benchmarkResult.execution.status,
          coldStartMs: batch16.coldStartWarmUpDurationsMs,
          stats: batch16.steadyStateStats,
          effectivePerItemMs: batch16.effectivePerItemLatencyMs,
          itemsPerSec: batch16.itemsPerSecond,
          peaks: batch16.benchmarkResult.resourceMonitoring.peaks,
        },
      },
      null,
      2,
    ),
  );
}

void main();
