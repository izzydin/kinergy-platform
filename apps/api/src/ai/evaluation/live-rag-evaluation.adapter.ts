import {
  APPROVED_CATEGORY_DISTRIBUTION,
  ControlledContextChunk,
  ControlledContextFixture,
  EvaluationCaseExecutionResult,
  EvaluationError,
  EvaluationRunReport,
  EvaluationRunStatus,
  GenerationEvaluationAdapter,
  GenerationOnlyEvaluationOrchestrator,
  GenerationOnlyRunResult,
  IEvaluationResultsRepository,
  IRagEvaluator,
  ISemanticSearchUseCase,
  JudgeSemanticDimension,
  LlmJudgeAdapter,
  RetrievalAuthContext,
  RetrievalEvaluationAdapter,
  RetrievalOnlyEvaluationOrchestrator,
  RetrievalOnlyRunResult,
  RetrievalResult,
  VisibilityScope,
} from '@kinergy-platform/core';
import { PrismaClient } from '@prisma/client';
import { OllamaLLMAdapter } from '../adapters/llm/ollama-llm.adapter';
import { CitationValidatorService } from '../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../services/rag/rag-context-builder.service';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
  MarkdownRetrievalQualityReportGenerator,
} from './filesystem-evaluation-store';
import {
  ExperimentWorkloadAdapter,
  ExperimentWorkloadExecutionInput,
} from './reproducible-experiment.runner';
import {
  seedTier2CorpusIdempotently,
  Tier2CorpusSeedingReport,
} from './tier2-corpus-seeder.service';

export const LIVE_RAG_EVAL_EVALUATOR_VERSIONS: Readonly<Record<string, string>> = {
  deterministic_retrieval_metrics: '1.0.0',
  deterministic_context_precision: '1.0.0',
  deterministic_context_relevance: '1.0.0',
  deterministic_citation_presence: '1.0.0',
  deterministic_citation_validity: '1.0.0',
  deterministic_source_attribution: '1.0.0',
  deterministic_citation_completeness: '1.0.0',
  correct_abstention: '1.0.0',
  hallucination_detection: '1.0.0',
  llm_judge_faithfulness: '1.0.0',
  llm_judge_answer_relevance: '1.0.0',
};

export interface OllamaRuntimeMetadata {
  readonly reachable: boolean;
  readonly ollamaVersion?: string;
  readonly chatModelDigest?: string;
  readonly embeddingModelDigest?: string;
  readonly installedModels: readonly string[];
}

export interface LiveRagEvaluationConfig {
  readonly datasetId?: string;
  readonly datasetVersion?: string;
  readonly partition?: 'dev' | 'val' | 'test' | 'all';
  readonly searchMode?: 'HYBRID' | 'SEMANTIC' | 'KEYWORD';
  readonly topK?: number;
  readonly rerankingEnabled?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly enableJudge?: boolean;
  readonly judgeDimensions?: readonly JudgeSemanticDimension[];
  readonly allowDraftCases?: boolean;
  readonly concurrency?: number;
  readonly maxCases?: number;
  readonly expectedTotalCases?: number;
  readonly codeRevision?: string;
  readonly generationModel?: string;
  readonly generationModelDigest?: string;
  readonly embeddingModel?: string;
  readonly embeddingModelDigest?: string;
  readonly authContext?: RetrievalAuthContext;
  readonly ragEvaluators?: readonly IRagEvaluator[];
}

export interface LiveRagEvaluationExecutionResult {
  readonly combinedReport: EvaluationRunReport;
  readonly retrievalResult: RetrievalOnlyRunResult;
  readonly generationResult: GenerationOnlyRunResult;
  readonly seedingReport?: Tier2CorpusSeedingReport;
}

class RecordingSemanticSearchUseCase implements ISemanticSearchUseCase {
  private readonly recordedContexts = new Map<string, ControlledContextFixture>();

  constructor(private readonly delegate: ISemanticSearchUseCase) {}

  public async execute(
    command: Parameters<ISemanticSearchUseCase['execute']>[0],
  ): Promise<RetrievalResult> {
    const result = await this.delegate.execute(command);
    const chunks: ControlledContextChunk[] = result.chunks.map((chunk) => ({
      chunkKey: String(chunk.chunkId),
      documentKey: String(chunk.documentId),
      documentTitle: chunk.provenance.documentTitle,
      revisionNumber: chunk.provenance.documentVersionNumber,
      content: chunk.content,
      similarityScore: Number(chunk.similarity),
    }));
    this.recordedContexts.set(command.query.trim(), { chunks });
    return result;
  }

  public getRecordedFixtureByQuery(query: string): ControlledContextFixture {
    return this.recordedContexts.get(query.trim()) ?? { chunks: [] };
  }
}

export async function queryOllamaRuntimeMetadata(params: {
  readonly ollamaBaseUrl: string;
  readonly chatModel: string;
  readonly embeddingModel: string;
  readonly timeoutMs?: number;
}): Promise<OllamaRuntimeMetadata> {
  const timeoutMs = params.timeoutMs ?? 5000;
  try {
    const tagsRes = await fetch(`${params.ollamaBaseUrl}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!tagsRes.ok) {
      return { reachable: false, installedModels: [] };
    }
    const tagsBody = (await tagsRes.json()) as {
      models?: Array<{ name?: string; model?: string; digest?: string }>;
    };
    const models = tagsBody.models ?? [];
    const findDigest = (target: string): string | undefined => {
      const exact = models.find((m) => m.name === target || m.model === target);
      if (exact?.digest) return exact.digest;
      const prefix = models.find((m) => (m.name ?? m.model ?? '').startsWith(`${target}:`));
      return prefix?.digest;
    };

    let ollamaVersion: string | undefined;
    try {
      const verRes = await fetch(`${params.ollamaBaseUrl}/api/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (verRes.ok) {
        const verBody = (await verRes.json()) as { version?: string };
        ollamaVersion = verBody.version;
      }
    } catch {
      ollamaVersion = undefined;
    }

    return {
      reachable: true,
      ollamaVersion,
      chatModelDigest: findDigest(params.chatModel),
      embeddingModelDigest: findDigest(params.embeddingModel),
      installedModels: models.map((m) => m.name ?? m.model ?? '').filter(Boolean),
    };
  } catch {
    return { reachable: false, installedModels: [] };
  }
}

/**
 * Adapter that connects Kinergy's canonical AI-12 RetrievalOnlyEvaluationOrchestrator
 * and GenerationOnlyEvaluationOrchestrator to real retrieval + Ollama generation
 * without duplicating orchestrators or evaluators.
 */
export class LiveRagEvaluationAdapter {
  constructor(
    private readonly datasetLoader: FilesystemEvaluationDatasetLoader,
    private readonly semanticSearchUseCase: ISemanticSearchUseCase,
    private readonly generationAdapter: GenerationEvaluationAdapter,
    private readonly resultsRepository: IEvaluationResultsRepository,
    private readonly judgeAdapter?: LlmJudgeAdapter,
    private readonly reportGenerator = new MarkdownRetrievalQualityReportGenerator(),
  ) {}

  public async executeLiveRagEvaluation(
    runId: string,
    config: LiveRagEvaluationConfig = {},
    signal?: AbortSignal,
  ): Promise<LiveRagEvaluationExecutionResult> {
    const datasetId = config.datasetId ?? 'kynergy-eval-v1';
    const partition = config.partition ?? 'all';
    const allowDraftCases = config.allowDraftCases ?? true;
    const concurrency = Math.max(1, Math.min(2, config.concurrency ?? 1));
    const generationModel = config.generationModel ?? 'qwen3:4b';
    const embeddingModel = config.embeddingModel ?? 'bge-m3:latest';
    const authContext: RetrievalAuthContext = config.authContext ?? {
      tenantId: 'tenant-kinergy-main',
      userId: 'eval-live-rag-runner',
      roles: ['ADMIN'],
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    };

    const recordingSearch = new RecordingSemanticSearchUseCase(this.semanticSearchUseCase);
    const retrievalAdapter = new RetrievalEvaluationAdapter(recordingSearch);
    const retrievalOrchestrator = new RetrievalOnlyEvaluationOrchestrator(
      this.datasetLoader,
      retrievalAdapter,
      this.resultsRepository,
      this.reportGenerator,
    );

    const retrievalResult = await retrievalOrchestrator.executeRetrievalOnlyRun(
      {
        runId: `${runId}-retrieval`,
        mode: 'RETRIEVAL_ONLY',
        datasetId,
        datasetVersion: config.datasetVersion,
        config: {
          searchMode: config.searchMode ?? 'HYBRID',
          topK: config.topK ?? 5,
          rerankerEnabled: config.rerankingEnabled ?? false,
          allowDraftCases,
        },
      },
      {
        authContext,
        partition,
        concurrency,
        maxCases: config.maxCases,
        codeRevision: config.codeRevision,
        embeddingModel,
        embeddingModelDigest: config.embeddingModelDigest,
        expectedTotalCases: config.expectedTotalCases ?? 100,
        expectedCategoryCounts:
          config.expectedTotalCases === undefined || config.expectedTotalCases === 100
            ? APPROVED_CATEGORY_DISTRIBUTION
            : undefined,
        ragEvaluators: config.ragEvaluators,
      },
      signal,
    );

    const bundle = await this.datasetLoader.loadBundle(datasetId, config.datasetVersion);
    const contextsByCaseId: Record<string, ControlledContextFixture> = {};
    for (const c of bundle.cases.cases) {
      contextsByCaseId[c.caseId] = recordingSearch.getRecordedFixtureByQuery(c.query);
    }

    const generationOrchestrator = new GenerationOnlyEvaluationOrchestrator(
      this.datasetLoader,
      this.generationAdapter,
      this.resultsRepository,
      this.judgeAdapter,
      this.reportGenerator,
    );

    const generationResult = await generationOrchestrator.executeGenerationOnlyRun(
      {
        runId: `${runId}-generation`,
        mode: 'GENERATION_ONLY',
        datasetId,
        datasetVersion: config.datasetVersion,
        config: {
          temperature: config.temperature ?? 0.0,
          maxTokens: config.maxTokens ?? 512,
          allowDraftCases,
          enableJudge: config.enableJudge ?? Boolean(this.judgeAdapter),
        },
      },
      {
        authContext,
        partition,
        controlledContextsByCaseId: contextsByCaseId,
        concurrency,
        maxCases: config.maxCases,
        codeRevision: config.codeRevision,
        generationModel,
        generationModelDigest: config.generationModelDigest,
        judgeDimensions: config.judgeDimensions ?? ['faithfulness', 'answer_relevance'],
        expectedTotalCases: config.expectedTotalCases ?? 100,
        expectedCategoryCounts:
          config.expectedTotalCases === undefined || config.expectedTotalCases === 100
            ? APPROVED_CATEGORY_DISTRIBUTION
            : undefined,
        ragEvaluators: config.ragEvaluators,
      },
      signal,
    );

    const combinedReport = this.combineReports(
      runId,
      retrievalResult.report,
      generationResult.report,
      config,
    );
    await this.resultsRepository.saveRunReport(combinedReport);

    return {
      combinedReport,
      retrievalResult,
      generationResult,
    };
  }

  public toExperimentWorkloadAdapter(
    baseConfig: LiveRagEvaluationConfig = {},
  ): ExperimentWorkloadAdapter {
    return {
      resolveDatasetFingerprint: async (datasetVersion) => {
        const bundle = await this.datasetLoader.loadBundle(
          baseConfig.datasetId ?? 'kynergy-eval-v1',
          datasetVersion,
        );
        return bundle.manifest.bundleHash;
      },
      executeRag: async (input: ExperimentWorkloadExecutionInput) => {
        const retrievalCfg = input.effectiveConfig.retrievalConfiguration;
        const rerankerCfg = input.effectiveConfig.rerankerConfiguration;
        const appCommit = input.manifest.sourceProvenance.applicationCommit;
        const res = await this.executeLiveRagEvaluation(input.runId, {
          ...baseConfig,
          datasetVersion: input.manifest.datasetVersion,
          codeRevision:
            typeof appCommit === 'string' && appCommit !== 'UNAVAILABLE' ? appCommit : undefined,
          generationModel: input.effectiveConfig.modelName,
          generationModelDigest: input.effectiveConfig.modelDigest,
          embeddingModel: input.effectiveConfig.embeddingModel,
          temperature: input.effectiveConfig.inferenceConfiguration.temperature,
          maxTokens: input.effectiveConfig.inferenceConfiguration.maxTokens,
          topK:
            retrievalCfg && typeof retrievalCfg === 'object' ? retrievalCfg.topK : baseConfig.topK,
          rerankingEnabled:
            rerankerCfg && typeof rerankerCfg === 'object'
              ? rerankerCfg.enabled
              : baseConfig.rerankingEnabled,
        });
        return res.combinedReport;
      },
    };
  }

  private combineReports(
    runId: string,
    retrievalReport: EvaluationRunReport,
    generationReport: EvaluationRunReport,
    config: LiveRagEvaluationConfig,
  ): EvaluationRunReport {
    const retrievalByCase = new Map(retrievalReport.caseResults.map((c) => [c.caseId, c]));
    const generationByCase = new Map(generationReport.caseResults.map((c) => [c.caseId, c]));
    const allCaseIds = Array.from(new Set([...retrievalByCase.keys(), ...generationByCase.keys()]));

    const combinedCases: EvaluationCaseExecutionResult[] = allCaseIds.map((caseId) => {
      const r = retrievalByCase.get(caseId);
      const g = generationByCase.get(caseId);
      const primary = g ?? r!;
      const status =
        r?.status === 'ERROR' || g?.status === 'ERROR'
          ? 'ERROR'
          : r?.status === 'SKIPPED' && g?.status === 'SKIPPED'
            ? 'SKIPPED'
            : r?.status === 'FAILED' || g?.status === 'FAILED'
              ? 'FAILED'
              : 'PASSED';

      return {
        ...primary,
        status,
        durationMs: (r?.durationMs ?? 0) + (g?.durationMs ?? 0),
        metrics: [...(r?.metrics ?? []), ...(g?.metrics ?? [])],
        error: r?.error ?? g?.error,
      };
    });

    const passedCases = combinedCases.filter((c) => c.status === 'PASSED').length;
    const failedCases = combinedCases.filter((c) => c.status === 'FAILED').length;
    const skippedCases = combinedCases.filter((c) => c.status === 'SKIPPED').length;
    const errorCases = combinedCases.filter((c) => c.status === 'ERROR').length;

    const runErrors: EvaluationError[] = [
      ...retrievalReport.runErrors,
      ...generationReport.runErrors,
    ];
    const warnings = [...retrievalReport.warnings, ...generationReport.warnings];

    const status: EvaluationRunStatus =
      retrievalReport.status === 'FAILED' || generationReport.status === 'FAILED'
        ? 'FAILED'
        : retrievalReport.status === 'PARTIAL_COMPLETED' ||
            generationReport.status === 'PARTIAL_COMPLETED' ||
            errorCases > 0
          ? 'PARTIAL_COMPLETED'
          : 'COMPLETED';

    return {
      reportVersion: '1.0.0',
      runId,
      mode: 'END_TO_END',
      status,
      startedAt: retrievalReport.startedAt,
      completedAt: generationReport.completedAt,
      totalDurationMs: retrievalReport.totalDurationMs + generationReport.totalDurationMs,
      reproducibility: {
        datasetId: retrievalReport.reproducibility.datasetId,
        datasetVersion: retrievalReport.reproducibility.datasetVersion,
        datasetContentHash: retrievalReport.reproducibility.datasetContentHash,
        embeddingModel: config.embeddingModel ?? retrievalReport.reproducibility.embeddingModel,
        embeddingModelDigest:
          config.embeddingModelDigest ?? retrievalReport.reproducibility.embeddingModelDigest,
        generationModel: config.generationModel ?? generationReport.reproducibility.generationModel,
        generationModelDigest:
          config.generationModelDigest ?? generationReport.reproducibility.generationModelDigest,
        promptVersion: generationReport.reproducibility.promptVersion,
        runConfig: {
          ...retrievalReport.reproducibility.runConfig,
          ...generationReport.reproducibility.runConfig,
        },
        codeRevision: config.codeRevision ?? generationReport.reproducibility.codeRevision,
      },
      summary: {
        totalCases: combinedCases.length,
        passedCases,
        failedCases,
        skippedCases,
        errorCases,
      },
      metricSummaries: [...retrievalReport.metricSummaries, ...generationReport.metricSummaries],
      caseResults: combinedCases,
      runErrors,
      warnings,
    };
  }
}

export async function createLiveRagEvaluationAdapterFromInfra(params: {
  readonly datasetsRoot: string;
  readonly resultsDir: string;
  readonly semanticSearchUseCase: ISemanticSearchUseCase;
  readonly ollamaBaseUrl: string;
  readonly chatModel?: string;
  readonly embeddingModel?: string;
  readonly prisma?: PrismaClient;
  readonly seedTenantId?: string;
  readonly requestTimeoutMs?: number;
}): Promise<{
  readonly adapter: LiveRagEvaluationAdapter;
  readonly runtimeMetadata: OllamaRuntimeMetadata;
  readonly seedingReport?: Tier2CorpusSeedingReport;
}> {
  const chatModel = params.chatModel ?? 'qwen3:4b';
  const embeddingModel = params.embeddingModel ?? 'bge-m3:latest';
  const timeoutMs = params.requestTimeoutMs ?? 60_000;

  let seedingReport: Tier2CorpusSeedingReport | undefined;
  if (params.prisma && params.seedTenantId) {
    seedingReport = await seedTier2CorpusIdempotently(params.prisma, {
      tenantId: params.seedTenantId,
    });
  }

  const runtimeMetadata = await queryOllamaRuntimeMetadata({
    ollamaBaseUrl: params.ollamaBaseUrl,
    chatModel,
    embeddingModel,
  });

  const ollamaLlm = new OllamaLLMAdapter({
    enabled: true,
    llmProvider: 'ollama',
    ollamaBaseUrl: params.ollamaBaseUrl,
    llmModel: chatModel,
    timeoutMs,
  });

  const generationAdapter = new GenerationEvaluationAdapter(
    new RAGContextBuilderService(),
    new GroundedGenerationService(ollamaLlm),
    new CitationValidatorService(),
    'ollama',
  );
  const judgeAdapter = new LlmJudgeAdapter(ollamaLlm, {
    judgeProvider: 'ollama',
    judgeModel: chatModel,
    temperature: 0.0,
    maxTokens: 512,
    timeoutMs,
    maxRetries: 1,
  });

  const adapter = new LiveRagEvaluationAdapter(
    new FilesystemEvaluationDatasetLoader(params.datasetsRoot),
    params.semanticSearchUseCase,
    generationAdapter,
    new FilesystemEvaluationResultsRepository(params.resultsDir),
    judgeAdapter,
  );

  return { adapter, runtimeMetadata, seedingReport };
}
