import { createHash } from 'crypto';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  BENCHMARK_MAX_CONCURRENCY_CEILING,
  BenchmarkModelReference,
  BenchmarkPipelineStage,
  BenchmarkScenarioDefinition,
} from './benchmark.types';

export interface SyntheticBenchmarkQuery {
  readonly id: string;
  readonly queryClass:
    | 'SHORT_FACTUAL'
    | 'MEDIUM_PROTOCOL'
    | 'LONG_MULTI_CLAUSE'
    | 'OUT_OF_DOMAIN_ABSTENTION'
    | 'LEXICAL_TERMINOLOGY'
    | 'SEMANTIC_PARAPHRASE';
  readonly queryText: string;
  readonly expectedCorpusIds: readonly string[];
  readonly expectAbstention: boolean;
}

/**
 * Synthetic, unprivileged, non-PHI benchmark queries aligned with EVALUATION_CORPUS.
 */
export const SYNTHETIC_BENCHMARK_QUERIES: readonly SyntheticBenchmarkQuery[] = [
  {
    id: 'Q-01',
    queryClass: 'SHORT_FACTUAL',
    queryText: '¿Cuál es el arancel de evaluación kinésica funcional?',
    expectedCorpusIds: ['eval-05-docx-tables'],
    expectAbstention: false,
  },
  {
    id: 'Q-02',
    queryClass: 'MEDIUM_PROTOCOL',
    queryText:
      '¿Cuáles son los criterios de progresión y carga recomendados en la guía de ejercicios de rodilla?',
    expectedCorpusIds: ['eval-06-md-nested'],
    expectAbstention: false,
  },
  {
    id: 'Q-03',
    queryClass: 'LONG_MULTI_CLAUSE',
    queryText:
      'Considerando las políticas de socios vigentes y el protocolo de alta de rehabilitación, ¿qué condiciones administrativas y clínicas deben cumplirse antes de finalizar un ciclo de sesiones?',
    expectedCorpusIds: ['eval-03-multipage-pdf', 'eval-04-docx-headings'],
    expectAbstention: false,
  },
  {
    id: 'Q-07',
    queryClass: 'OUT_OF_DOMAIN_ABSTENTION',
    queryText: '¿Cómo configurar un clúster de Kubernetes con Helm en AWS EKS?',
    expectedCorpusIds: [],
    expectAbstention: true,
  },
  {
    id: 'Q-08',
    queryClass: 'LEXICAL_TERMINOLOGY',
    queryText: 'ForcePlateReading calculateRateOfForceDevelopment telemetria sensores fuerza',
    expectedCorpusIds: ['eval-07-md-code'],
    expectAbstention: false,
  },
  {
    id: 'Q-09',
    queryClass: 'SEMANTIC_PARAPHRASE',
    queryText:
      '¿Qué restricciones económicas o reglas de reembolso aplican cuando un afiliado cancela su plan?',
    expectedCorpusIds: ['eval-08-txt-accents', 'eval-04-docx-headings'],
    expectAbstention: false,
  },
];

const DEFAULT_LOCAL_MODEL_REF: BenchmarkModelReference = {
  llmProvider: 'ollama',
  llmModel: DEFAULT_AI_CONFIG.chatModel,
  embeddingProvider: 'ollama',
  embeddingModel: DEFAULT_AI_CONFIG.embeddingModel,
  embeddingDimensions: DEFAULT_AI_CONFIG.embeddingDimensions,
};

export const DEFAULT_BENCHMARK_SCENARIOS: readonly BenchmarkScenarioDefinition[] = [
  {
    scenarioId: 'I-CORPUS-CHUNK',
    description:
      'Deterministic parsing, normalization, and structure-aware chunking across the 11-document EVALUATION_CORPUS.',
    stage: 'CHUNKING',
    inputFixtureRef: 'EVALUATION_CORPUS_V1',
    datasetVersion: 'eval-corpus-v1-11docs',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    concurrency: 1,
    warmUpCount: 1,
    measuredCount: 5,
    timeoutMs: 30_000,
    resourceConstraints: { maxConcurrency: 1 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'C-02-MEDIUM',
    description:
      'Isolated RAGContextBuilderService assembly with 5 medium chunks and 4-turn conversation history.',
    stage: 'CONTEXT_CONSTRUCTION',
    inputFixtureRef: 'SYNTHETIC_CONTEXT_MEDIUM_5CHUNKS',
    datasetVersion: 'synthetic-context-v1',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    contextParams: {
      maxTotalContextTokens: 4096,
      reservedCompletionTokens: 512,
      maxHistoryTurns: 4,
      maxHistoryTokens: 500,
      candidateChunkCount: 5,
    },
    concurrency: 1,
    warmUpCount: 3,
    measuredCount: 30,
    timeoutMs: 10_000,
    resourceConstraints: { maxConcurrency: 1 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'C-03-OVERFLOW',
    description:
      'Isolated RAGContextBuilderService assembly with 12 candidate chunks exceeding evidence budget (whole-chunk drop).',
    stage: 'CONTEXT_CONSTRUCTION',
    inputFixtureRef: 'SYNTHETIC_CONTEXT_LARGE_12CHUNKS',
    datasetVersion: 'synthetic-context-v1',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    contextParams: {
      maxTotalContextTokens: 4096,
      reservedCompletionTokens: 512,
      maxHistoryTurns: 10,
      maxHistoryTokens: 500,
      candidateChunkCount: 12,
    },
    concurrency: 1,
    warmUpCount: 3,
    measuredCount: 30,
    timeoutMs: 10_000,
    resourceConstraints: { maxConcurrency: 1 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'R-02-SEMANTIC',
    description: 'Semantic retrieval at topK=5 with bge-m3 query embedding and pgvector HNSW.',
    stage: 'RETRIEVAL',
    inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-01,Q-02,Q-09',
    datasetVersion: 'eval-corpus-v1-5k-chunks',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    retrievalParams: {
      searchMode: 'SEMANTIC',
      topK: 5,
      minSimilarity: 0.4,
      rerankerEnabled: false,
      corpusChunkCount: 5000,
    },
    concurrency: 1,
    warmUpCount: 3,
    measuredCount: 30,
    timeoutMs: 15_000,
    resourceConstraints: { maxConcurrency: 4, minFreeVramMb: 512 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'R-06-HYBRID',
    description: 'Hybrid semantic + lexical retrieval with RRF fusion (k=60) at topK=5.',
    stage: 'RETRIEVAL',
    inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-01,Q-08,Q-09',
    datasetVersion: 'eval-corpus-v1-20k-chunks',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    retrievalParams: {
      searchMode: 'HYBRID',
      topK: 5,
      minSimilarity: 0.4,
      rerankerEnabled: false,
      corpusChunkCount: 20000,
    },
    concurrency: 1,
    warmUpCount: 3,
    measuredCount: 30,
    timeoutMs: 15_000,
    resourceConstraints: { maxConcurrency: 4, minFreeVramMb: 512 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'G-02-WARM',
    description: 'Warm steady-state grounded generation (qwen3:4b, num_predict=256, JSON format).',
    stage: 'GENERATION',
    inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-02',
    datasetVersion: 'synthetic-context-v1',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    generationParams: {
      temperature: 0.2,
      maxTokens: 256,
      contextWindow: 4096,
      streaming: false,
      executionState: 'WARM',
    },
    concurrency: 1,
    warmUpCount: 3,
    measuredCount: 15,
    timeoutMs: 30_000,
    resourceConstraints: { maxConcurrency: 2, minFreeVramMb: 512 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'G-05-COLD',
    description: 'Cold-start generation with unloaded model prior to each measured iteration.',
    stage: 'GENERATION',
    inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-02',
    datasetVersion: 'synthetic-context-v1',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    generationParams: {
      temperature: 0.2,
      maxTokens: 256,
      contextWindow: 4096,
      streaming: false,
      executionState: 'COLD',
    },
    concurrency: 1,
    warmUpCount: 0,
    measuredCount: 5,
    timeoutMs: 45_000,
    resourceConstraints: { maxConcurrency: 1, minFreeVramMb: 512 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
  {
    scenarioId: 'CON-02-RAG-E2E',
    description:
      'End-to-end non-streaming RAG execution at concurrency=2 (matches AI_CHAT_MAX_CONCURRENT_REQUESTS=2).',
    stage: 'END_TO_END_RAG',
    inputFixtureRef: 'SYNTHETIC_BENCHMARK_QUERIES:Q-01,Q-02,Q-07',
    datasetVersion: 'eval-corpus-v1-11docs',
    modelConfig: DEFAULT_LOCAL_MODEL_REF,
    retrievalParams: {
      searchMode: 'SEMANTIC',
      topK: 5,
      minSimilarity: 0.4,
      rerankerEnabled: false,
    },
    generationParams: {
      temperature: 0.2,
      maxTokens: 512,
      contextWindow: 4096,
      streaming: false,
      executionState: 'WARM',
    },
    concurrency: 2,
    warmUpCount: 2,
    measuredCount: 16,
    timeoutMs: 30_000,
    resourceConstraints: { maxConcurrency: 2, minFreeVramMb: 512 },
    methodologyVersion: 'ai-11.9.2-v1',
  },
];

const VALID_STAGES = new Set<BenchmarkPipelineStage>([
  'CHUNKING',
  'EMBEDDING',
  'RETRIEVAL',
  'CONTEXT_CONSTRUCTION',
  'GENERATION',
  'INGESTION',
  'END_TO_END_RAG',
]);

export function validateBenchmarkScenario(scenario: BenchmarkScenarioDefinition): void {
  if (!scenario.scenarioId || scenario.scenarioId.trim().length === 0) {
    throw new Error('Benchmark scenarioId must be a non-empty string.');
  }
  if (!VALID_STAGES.has(scenario.stage)) {
    throw new Error(`Invalid benchmark stage '${String(scenario.stage)}'.`);
  }
  if (!scenario.inputFixtureRef || scenario.inputFixtureRef.trim().length === 0) {
    throw new Error(`Scenario '${scenario.scenarioId}' requires a non-empty inputFixtureRef.`);
  }
  if (!scenario.datasetVersion || scenario.datasetVersion.trim().length === 0) {
    throw new Error(`Scenario '${scenario.scenarioId}' requires a non-empty datasetVersion.`);
  }
  if (!Number.isInteger(scenario.warmUpCount) || scenario.warmUpCount < 0) {
    throw new Error(`Scenario '${scenario.scenarioId}' warmUpCount must be >= 0.`);
  }
  if (!Number.isInteger(scenario.measuredCount) || scenario.measuredCount < 1) {
    throw new Error(`Scenario '${scenario.scenarioId}' measuredCount must be >= 1.`);
  }
  if (!Number.isFinite(scenario.timeoutMs) || scenario.timeoutMs <= 0) {
    throw new Error(`Scenario '${scenario.scenarioId}' timeoutMs must be > 0.`);
  }

  const maxAllowedConcurrency = Math.min(
    BENCHMARK_MAX_CONCURRENCY_CEILING,
    scenario.resourceConstraints.maxConcurrency,
  );
  if (
    !Number.isInteger(scenario.concurrency) ||
    scenario.concurrency < 1 ||
    scenario.concurrency > maxAllowedConcurrency
  ) {
    throw new Error(
      `Scenario '${scenario.scenarioId}' concurrency (${scenario.concurrency}) must be between 1 and ${maxAllowedConcurrency}.`,
    );
  }
}

export function parseBenchmarkScenario(raw: unknown): BenchmarkScenarioDefinition {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Benchmark scenario payload must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const scenario: BenchmarkScenarioDefinition = {
    scenarioId: String(obj.scenarioId ?? ''),
    description: String(obj.description ?? ''),
    stage: obj.stage as BenchmarkPipelineStage,
    inputFixtureRef: String(obj.inputFixtureRef ?? ''),
    datasetVersion: String(obj.datasetVersion ?? ''),
    modelConfig: obj.modelConfig as BenchmarkModelReference,
    retrievalParams: obj.retrievalParams as BenchmarkScenarioDefinition['retrievalParams'],
    contextParams: obj.contextParams as BenchmarkScenarioDefinition['contextParams'],
    generationParams: obj.generationParams as BenchmarkScenarioDefinition['generationParams'],
    concurrency: Number(obj.concurrency),
    warmUpCount: Number(obj.warmUpCount),
    measuredCount: Number(obj.measuredCount),
    timeoutMs: Number(obj.timeoutMs),
    resourceConstraints:
      (obj.resourceConstraints as BenchmarkScenarioDefinition['resourceConstraints']) ?? {
        maxConcurrency: BENCHMARK_MAX_CONCURRENCY_CEILING,
      },
    methodologyVersion: String(obj.methodologyVersion ?? 'ai-11.9.2-v1'),
  };

  if (!scenario.modelConfig || typeof scenario.modelConfig !== 'object') {
    throw new Error(`Scenario '${scenario.scenarioId}' requires modelConfig.`);
  }

  validateBenchmarkScenario(scenario);
  return scenario;
}

export function computeScenarioFingerprint(scenario: BenchmarkScenarioDefinition): string {
  const canonical = JSON.stringify({
    scenarioId: scenario.scenarioId,
    stage: scenario.stage,
    inputFixtureRef: scenario.inputFixtureRef,
    datasetVersion: scenario.datasetVersion,
    modelConfig: scenario.modelConfig,
    retrievalParams: scenario.retrievalParams ?? null,
    contextParams: scenario.contextParams ?? null,
    generationParams: scenario.generationParams ?? null,
    concurrency: scenario.concurrency,
    warmUpCount: scenario.warmUpCount,
    measuredCount: scenario.measuredCount,
    methodologyVersion: scenario.methodologyVersion,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
