/* eslint-disable no-console */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import {
  buildRAGSystemPrompt,
  buildRAGUserPrompt,
  ChatMessage,
  ChunkId,
  RetrievalProvenance,
  RetrievedChunk,
  SimilarityScore,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../apps/api/src/ai/config/ai.config';
import { OllamaLLMAdapter } from '../apps/api/src/ai/adapters/llm/ollama-llm.adapter';
import { DeterministicBpeTokenizerAdapter } from '../apps/api/src/ai/adapters/tokenizers/deterministic-bpe-tokenizer.adapter';
import { LocalResourceTelemetryAdapter } from '../apps/api/src/ai/adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../apps/api/src/ai/adapters/health/nvidia-gpu-telemetry.adapter';
import { AiMetricsService } from '../apps/api/src/ai/observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../apps/api/src/ai/observability/ai-metrics.types';
import { RAGContextBuilderService } from '../apps/api/src/ai/services/rag/rag-context-builder.service';
import { GroundedGenerationService } from '../apps/api/src/ai/services/rag/grounded-generation.service';
import { CitationValidatorService } from '../apps/api/src/ai/services/rag/citation-validator.service';
import {
  BenchmarkObservation,
  captureResourceSnapshot,
  collectBenchmarkEnvironmentMetadata,
  computeBenchmarkStatistics,
} from '../apps/api/src/ai/evaluation/benchmark';

const execFileAsync = promisify(execFile);

function buildSyntheticChunks(count: number, withRichMetadata = false): RetrievedChunk[] {
  const chunks: RetrievedChunk[] = [];
  for (let i = 0; i < count; i++) {
    const score = Math.max(0.55, Number((0.95 - i * 0.03).toFixed(2)));
    const extraText =
      i === 0
        ? 'El arancel de Evaluación Kinésica Funcional es de $35.000 CLP y la Sesión de Fisioterapia es de $28.000 CLP. No realizar carga máxima en fase aguda < 48h.'
        : `Protocolo clínico sintético bloque ${i + 1}: progresión controlada de carga en rehabilitación de rodilla, control de rango articular y registro de parámetros funcionales.`;
    chunks.push(
      RetrievedChunk.create({
        id: `gen-vec-${i + 1}`,
        chunkId: ChunkId.create(`00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`),
        documentId: `11111111-1111-4000-8000-${String((i % 3) + 1).padStart(12, '0')}`,
        documentVersionId: '22222222-2222-4000-8000-000000000001',
        indexGenerationId: '33333333-3333-4000-8000-000000000001',
        content: withRichMetadata
          ? `${extraText} <tag attr="test"> & datos adicionales de referencia técnica.`
          : extraText,
        tokenCount: 160,
        similarity: SimilarityScore.create(score),
        distance: Number((1 - score).toFixed(2)),
        provenance: RetrievalProvenance.create({
          documentTitle: `Manual Kinergy ${withRichMetadata ? '& Tarifas <2026>' : ''} Doc ${(i % 3) + 1}`,
          documentVersionNumber: 1,
          originalFileName: `manual_${(i % 3) + 1}.md`,
          mimeType: 'text/markdown',
          chunkSequence: i,
          pageNumber: (i % 4) + 1,
          headingPath: withRichMetadata ? ['Sección 1', 'Subsección A', 'Tarifas'] : ['General'],
          language: 'es',
        }),
      }),
    );
  }
  return chunks;
}

async function runSeries<T>(
  warmUpCount: number,
  measuredCount: number,
  fn: (idx: number, isWarmUp: boolean) => Promise<T>,
  extractObs: (res: T, idx: number, isWarmUp: boolean, durationMs: number) => BenchmarkObservation,
) {
  const observations: BenchmarkObservation[] = [];
  const extras: T[] = [];

  for (let i = 0; i < warmUpCount; i++) {
    const t0 = performance.now();
    try {
      const res = await fn(i, true);
      observations.push(extractObs(res, i, true, Number((performance.now() - t0).toFixed(2))));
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
  for (let i = 0; i < measuredCount; i++) {
    const t0 = performance.now();
    try {
      const res = await fn(i, false);
      extras.push(res);
      observations.push(extractObs(res, i, false, Number((performance.now() - t0).toFixed(2))));
    } catch (err: unknown) {
      observations.push({
        iterationIndex: i,
        isWarmUp: false,
        status: 'FAILED',
        startedAtIso: new Date().toISOString(),
        durationMs: Number((performance.now() - t0).toFixed(2)),
        sanitizedError: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const elapsedWallMs = performance.now() - wallStart;
  return {
    summary: computeBenchmarkStatistics({ observations, elapsedWallMs }),
    observations,
    extras,
  };
}

async function main(): Promise<void> {
  const baseConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    embeddingProvider: 'ollama',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    chatModel: 'qwen3:4b',
    llmModel: 'qwen3:4b',
    chatContextWindow: 4096,
    chatMaxTokens: 512,
    chatTemperature: 0.2,
    chatMaxConcurrent: 2,
    ollamaKeepAlive: process.env.AI_OLLAMA_KEEP_ALIVE,
    gpuTelemetryEnabled: true,
    resourceTelemetryEnabled: true,
  };

  const metricsService = new AiMetricsService();
  const tokenizer = new DeterministicBpeTokenizerAdapter();
  const contextBuilder = new RAGContextBuilderService(
    tokenizer,
    baseConfig,
    undefined,
    metricsService,
  );
  const citationValidator = new CitationValidatorService();
  const resourceAdapter = new LocalResourceTelemetryAdapter(baseConfig);
  const gpuAdapter = new NvidiaGpuTelemetryAdapter(baseConfig);

  const query =
    '¿Cuál es el arancel de la Evaluación Kinésica Funcional y qué precaución aplica en fase aguda?';
  const expectedChunkId = '00000000-0000-4000-8000-000000000001';

  // 1. Context Construction Benchmarks
  console.log('[GEN-BENCH] 1. Benchmarking Context Construction...');
  const chunksSmall = buildSyntheticChunks(2);
  const chunksMedium = buildSyntheticChunks(5);
  const chunksLarge = buildSyntheticChunks(12);
  const chunksMeta = buildSyntheticChunks(5, true);
  const history4 = Array.from({ length: 4 }, (_, i) =>
    ChatMessage.create({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turno ${i + 1} consulta estándar.`,
    }),
  );

  const benchContext = async (chunks: RetrievedChunk[], hist: ChatMessage[]) => {
    const heapBefore = process.memoryUsage().heapUsed;
    const res = await runSeries(
      3,
      30,
      async () => {
        const ctx = await contextBuilder.buildContext({
          query,
          evidenceChunks: chunks,
          conversationHistory: hist,
        });
        return ctx;
      },
      (ctx, idx, isWarmUp, durationMs) => ({
        iterationIndex: idx,
        isWarmUp,
        status: 'SUCCESS',
        startedAtIso: new Date().toISOString(),
        durationMs,
        promptTokens: ctx.totalContextTokens,
        retrievedChunkCount: chunks.length,
        includedChunkCount: ctx.includedChunks.length,
      }),
    );
    const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
    const sample = res.extras[0]!;
    return {
      summary: res.summary,
      totalContextTokens: sample.totalContextTokens,
      formattedChars: sample.formattedContext.length,
      includedChunks: sample.includedChunks.length,
      omittedChunks: sample.omittedChunkCount,
      heapDeltaBytes,
    };
  };

  const ctxSmallRes = await benchContext(chunksSmall, []);
  const ctxMediumRes = await benchContext(chunksMedium, history4);
  const ctxLargeRes = await benchContext(chunksLarge, history4);
  const ctxMetaRes = await benchContext(chunksMeta, history4);

  // Build constructed contexts for downstream LLM experiments
  const builtSmall = await contextBuilder.buildContext({ query, evidenceChunks: chunksSmall });
  const builtMedium = await contextBuilder.buildContext({
    query,
    evidenceChunks: chunksMedium,
    conversationHistory: history4,
  });
  const builtLarge = await contextBuilder.buildContext({
    query,
    evidenceChunks: chunksLarge,
    conversationHistory: history4,
  });

  // 2. Non-Streaming Grounded Generation + Citation Integrity
  console.log('[GEN-BENCH] 2. Benchmarking Grounded Generation (Context Size & Model Config)...');
  const runGroundedGen = async (params: {
    ctx: typeof builtMedium;
    maxTokens: number;
    temperature: number;
    contextWindow: number;
    cold?: boolean;
    warmUp?: number;
    measured?: number;
  }) => {
    const cfg: AiConfiguration = {
      ...baseConfig,
      chatMaxTokens: params.maxTokens,
      chatTemperature: params.temperature,
      chatContextWindow: params.contextWindow,
    };
    const adapter = new OllamaLLMAdapter(cfg, undefined, metricsService);
    const genSvc = new GroundedGenerationService(adapter, cfg);

    const snapBefore = await captureResourceSnapshot(resourceAdapter, gpuAdapter);
    const res = await runSeries(
      params.warmUp ?? 2,
      params.measured ?? 5,
      async () => {
        if (params.cold) {
          try {
            await execFileAsync('ollama', ['stop', 'qwen3:4b'], {
              timeout: 5000,
              windowsHide: true,
            });
          } catch {
            // ignore
          }
        }
        const genRes = await genSvc.generateGroundedAnswer({
          query,
          constructedContext: params.ctx,
          temperature: params.temperature,
          maxTokens: params.maxTokens,
        });
        const citVal = citationValidator.validateResponse({
          query,
          constructedContext: params.ctx,
          generationResult: genRes,
        });
        return { genRes, citVal };
      },
      ({ genRes, citVal }, idx, isWarmUp, durationMs) => ({
        iterationIndex: idx,
        isWarmUp,
        status: 'SUCCESS',
        startedAtIso: new Date().toISOString(),
        durationMs,
        promptTokens: genRes.promptTokens,
        completionTokens: genRes.completionTokens,
        grounded: citVal.isGrounded,
        includedChunkCount: citVal.verifiedCitations.length,
      }),
    );
    const snapAfter = await captureResourceSnapshot(resourceAdapter, gpuAdapter);

    const measuredExtras = res.extras;
    const avgPromptTokens =
      measuredExtras.reduce((a, b) => a + (b.genRes.promptTokens ?? 0), 0) /
      Math.max(1, measuredExtras.length);
    const avgCompletionTokens =
      measuredExtras.reduce((a, b) => a + (b.genRes.completionTokens ?? 0), 0) /
      Math.max(1, measuredExtras.length);
    const groundedCount = measuredExtras.filter((e) => e.citVal.isGrounded).length;
    const expectedCitedCount = measuredExtras.filter((e) =>
      e.citVal.verifiedCitations.some((c) => c.chunkId === expectedChunkId),
    ).length;
    const avgMeanSec = (res.summary.meanMs ?? 1000) / 1000;
    const tokensPerSec =
      avgCompletionTokens > 0 && avgMeanSec > 0
        ? Number((avgCompletionTokens / avgMeanSec).toFixed(2))
        : 0;

    return {
      summary: res.summary,
      avgPromptTokens: Number(avgPromptTokens.toFixed(1)),
      avgCompletionTokens: Number(avgCompletionTokens.toFixed(1)),
      tokensPerSec,
      groundedRate: Number((groundedCount / Math.max(1, measuredExtras.length)).toFixed(4)),
      expectedCitationRate: Number(
        (expectedCitedCount / Math.max(1, measuredExtras.length)).toFixed(4),
      ),
      resourceBefore: snapBefore,
      resourceAfter: snapAfter,
    };
  };

  // Context-size trade-offs (holding temp=0.2, maxTokens=256, num_ctx=4096)
  const genCtxSmall = await runGroundedGen({
    ctx: builtSmall,
    maxTokens: 256,
    temperature: 0.2,
    contextWindow: 4096,
  });
  const genCtxMedium = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 256,
    temperature: 0.2,
    contextWindow: 4096,
  });
  const genCtxLarge = await runGroundedGen({
    ctx: builtLarge,
    maxTokens: 256,
    temperature: 0.2,
    contextWindow: 4096,
  });

  // Controlled parameter sweeps (holding Medium context)
  const genMax128 = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 128,
    temperature: 0.2,
    contextWindow: 4096,
  });
  const genMax512 = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 512,
    temperature: 0.2,
    contextWindow: 4096,
  });
  const genTemp0 = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 256,
    temperature: 0.0,
    contextWindow: 4096,
  });
  const genCtxWin2048 = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 256,
    temperature: 0.2,
    contextWindow: 2048,
  });
  const genCold = await runGroundedGen({
    ctx: builtMedium,
    maxTokens: 256,
    temperature: 0.2,
    contextWindow: 4096,
    cold: true,
    warmUp: 0,
    measured: 3,
  });

  // 3. Streaming & TTFT Benchmarks (OllamaLLMAdapter.generateStream)
  console.log('[GEN-BENCH] 3. Benchmarking Streaming & TTFT...');
  const streamAdapter = new OllamaLLMAdapter(baseConfig, undefined, metricsService);
  const systemPrompt = buildRAGSystemPrompt({ language: 'es' });

  const benchStream = async (ctx: typeof builtMedium, label: string) => {
    const userPrompt = buildRAGUserPrompt({
      query,
      formattedEvidence: ctx.formattedContext,
    });
    const res = await runSeries(
      1,
      5,
      async () => {
        const tStart = performance.now();
        let ttftMs: number | null = null;
        let chunkCount = 0;
        let totalChars = 0;

        for await (const token of streamAdapter.generateStream(userPrompt, {
          systemPrompt,
          temperature: 0.2,
          maxTokens: 256,
          format: 'json',
        })) {
          if (ttftMs === null) {
            ttftMs = Number((performance.now() - tStart).toFixed(2));
          }
          chunkCount++;
          totalChars += token.length;
        }
        const totalMs = Number((performance.now() - tStart).toFixed(2));
        return { ttftMs: ttftMs ?? totalMs, totalMs, chunkCount, totalChars };
      },
      (r, idx, isWarmUp, durationMs) => ({
        iterationIndex: idx,
        isWarmUp,
        status: 'SUCCESS',
        startedAtIso: new Date().toISOString(),
        durationMs,
        stageDurationsMs: {
          timeToFirstTokenMs: r.ttftMs,
          completionMs: r.totalMs,
        },
        completionTokens: r.chunkCount,
      }),
    );

    const ttftObs = res.observations
      .filter((o) => !o.isWarmUp)
      .map((o) => ({
        ...o,
        durationMs: o.stageDurationsMs?.timeToFirstTokenMs ?? o.durationMs,
      }));
    const ttftSummary = computeBenchmarkStatistics({
      observations: ttftObs,
      elapsedWallMs: res.summary.elapsedWallMs,
    });

    return {
      label,
      ttftSummary,
      totalStreamSummary: res.summary,
      avgContentChunks: Number(
        (res.extras.reduce((a, b) => a + b.chunkCount, 0) / Math.max(1, res.extras.length)).toFixed(
          1,
        ),
      ),
    };
  };

  const streamSmall = await benchStream(builtSmall, 'small-context');
  const streamMedium = await benchStream(builtMedium, 'medium-context');
  const streamLarge = await benchStream(builtLarge, 'large-context');

  // Stream cancellation test
  console.log('[GEN-BENCH] 4. Benchmarking Mid-Stream Cancellation...');
  const cancelController = new AbortController();
  const cancelPrompt = buildRAGUserPrompt({
    query,
    formattedEvidence: builtMedium.formattedContext,
  });
  const tCancelStart = performance.now();
  let chunksBeforeCancel = 0;
  let cancelOutcome = 'NOT_CANCELLED';
  try {
    for await (const _tok of streamAdapter.generateStream(cancelPrompt, {
      systemPrompt,
      temperature: 0.2,
      maxTokens: 256,
      signal: cancelController.signal,
    })) {
      chunksBeforeCancel++;
      if (chunksBeforeCancel >= 3) {
        cancelController.abort();
      }
    }
  } catch (err: unknown) {
    cancelOutcome = err instanceof Error ? err.name : 'ABORTED';
  }
  const cancelDurationMs = Number((performance.now() - tCancelStart).toFixed(2));

  const envMeta = await collectBenchmarkEnvironmentMetadata({
    datasetVersion: 'synthetic-context-v1',
    modelConfig: {
      llmProvider: 'ollama',
      llmModel: 'qwen3:4b',
      embeddingProvider: 'ollama',
      embeddingModel: 'bge-m3:latest',
      embeddingDimensions: 1024,
    },
    aiConfig: baseConfig,
  });

  const ttftMetricSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS);

  const outPath = path.resolve('docs/ai/performance/artifacts/AI-11.9-GENERATION-CONTEXT.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        environment: envMeta,
        contextConstruction: {
          small: ctxSmallRes,
          medium: ctxMediumRes,
          largeOverflow: ctxLargeRes,
          richMetadata: ctxMetaRes,
        },
        generationContextTradeoffs: {
          small: genCtxSmall,
          medium: genCtxMedium,
          large: genCtxLarge,
        },
        generationParameterSweeps: {
          maxTokens128: genMax128,
          maxTokens256: genCtxMedium,
          maxTokens512: genMax512,
          temperature0: genTemp0,
          contextWindow2048: genCtxWin2048,
          coldStart: genCold,
        },
        streaming: {
          small: streamSmall,
          medium: streamMedium,
          large: streamLarge,
          cancellationTest: {
            chunksBeforeCancel,
            cancelDurationMs,
            cancelOutcome,
          },
          ai11_2TtftHistogramSnapshot: ttftMetricSnap?.histogramSeries ?? [],
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(`[GEN-BENCH] Saved artifact: ${outPath}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
