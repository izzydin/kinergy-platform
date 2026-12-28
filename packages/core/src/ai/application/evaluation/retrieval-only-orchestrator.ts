import {
  APPROVED_CATEGORY_DISTRIBUTION,
  PrimaryBusinessCategory,
  validateEvaluationDatasetBundle,
} from '../../domain/evaluation/dataset-validator';
import {
  aggregateRetrievalMetrics,
  computeRetrievalMetricsAtK,
  GradedJudgmentEntry,
} from '../../domain/evaluation/deterministic-retrieval-metrics';
import {
  AggregatedMetricSummary,
  CaseMetricResult,
  EvaluationCaseCategory,
  EvaluationCaseExecutionResult,
  EvaluationError,
  EvaluationLanguage,
  EvaluationRunReport,
  EvaluationRunRequest,
  EvaluationRunStatus,
  IEvaluationOrchestrator,
  IEvaluationResultsRepository,
  IQualityReportGenerator,
  ReproducibilitySnapshot,
} from '../../domain/evaluation/evaluation-contracts';
import {
  buildRetrievalDiagnosticReport,
  RetrievalCaseDiagnosticInput,
  RetrievalDiagnosticReport,
} from '../../domain/evaluation/retrieval-diagnostics';
import { IRagEvaluator } from '../../domain/evaluation/rag-evaluator.contracts';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';
import { aggregateEvaluatorResults, RagEvaluatorSuiteRunner } from './rag-evaluator-suite';
import {
  RetrievalEvaluationAdapter,
  RetrievalEvaluationInput,
} from './retrieval-evaluation.adapter';

export interface LoadedDatasetBundle {
  readonly cases: {
    readonly metadata: {
      readonly datasetId: string;
      readonly version: string;
    };
    readonly cases: readonly LoadedDraftCase[];
  };
  readonly relevanceJudgments: {
    readonly metadata: {
      readonly datasetId: string;
      readonly datasetVersion: string;
      readonly corpusSnapshot: {
        readonly snapshotId: string;
        readonly tier1RuntimeDb: {
          readonly indexGenerationId: string;
          readonly embeddingModel?: string;
        };
      };
    };
    readonly caseAssessments: readonly LoadedRelevanceAssessment[];
  };
  readonly answerCriteria: unknown;
  readonly manifest: {
    readonly datasetId: string;
    readonly version: string;
    readonly releaseStatus: string;
    readonly corpusSnapshotId: string;
    readonly bundleHash: string;
    readonly categoryDistribution: Readonly<Record<string, number>>;
  };
  readonly artifactHashes: {
    readonly casesSha256: string;
    readonly relevanceJudgmentsSha256: string;
    readonly answerCriteriaSha256: string;
  };
}

export interface LoadedDraftCase {
  readonly caseId: string;
  readonly primaryCategory: PrimaryBusinessCategory;
  readonly category: EvaluationCaseCategory;
  readonly language: EvaluationLanguage;
  readonly query: string;
  readonly questionStructure: string;
  readonly retrievalChallenge: string;
  readonly expectedAnswerability: 'answerable' | 'partially_answerable' | 'unanswerable';
  readonly corpusTier: 'tier1' | 'tier2' | 'controlled';
  readonly proposedEvidenceDocumentKeys: readonly string[];
  readonly partition: 'dev' | 'val' | 'test';
  readonly review: { readonly status: string };
}

export interface LoadedRelevanceAssessment {
  readonly caseId: string;
  readonly evidenceAssessmentStatus: string;
  readonly documentJudgments: readonly {
    readonly documentKey: string;
    readonly documentId: string | null;
    readonly revisionId: string | null;
    readonly grade: 0 | 1 | 2 | 3;
  }[];
  readonly chunkJudgments: readonly {
    readonly chunkId: string;
    readonly documentKey: string;
    readonly documentId: string;
    readonly revisionId: string;
    readonly revisionNumber: number;
    readonly grade: 0 | 1 | 2 | 3;
  }[];
}

export interface IRetrievalDatasetBundleLoader {
  loadBundle(datasetId: string, version?: string): Promise<LoadedDatasetBundle>;
}

export interface RetrievalOnlyOrchestrationContext {
  readonly authContext: RetrievalAuthContext;
  readonly partition?: 'dev' | 'val' | 'test' | 'all';
  readonly kValues?: readonly number[];
  readonly binaryRelevanceThreshold?: 1 | 2 | 3;
  readonly concurrency?: number;
  readonly maxCases?: number;
  readonly codeRevision?: string;
  readonly ragEvaluators?: readonly IRagEvaluator[];
  readonly ragEvaluatorConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly langsmithProvenance?: EvaluationRunReport['langsmithProvenance'];
  readonly embeddingModel?: string;
  readonly embeddingModelDigest?: string;
  readonly expectedTotalCases?: number;
  readonly expectedCategoryCounts?: Readonly<Record<PrimaryBusinessCategory, number>>;
}

export interface RetrievalOnlyRunResult {
  readonly report: EvaluationRunReport;
  readonly diagnostics: RetrievalDiagnosticReport;
  readonly markdownReport?: string;
  readonly persistedLocation?: string;
}

const MAX_BOUNDED_CONCURRENCY = 4;

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<R>,
): Promise<{ results: R[]; cancelled: boolean }> {
  const results: R[] = new Array<R>(items.length);
  let nextIdx = 0;
  let cancelled = false;

  const workerLoop = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) {
        cancelled = true;
        return;
      }
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item);
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
  return { results: results.filter((r) => r !== undefined), cancelled };
}

/**
 * Retrieval-only evaluation orchestrator implementing IEvaluationOrchestrator.
 * Strictly isolated from LLM generation, LLM-as-a-Judge, HTTP controllers,
 * and production conversation/document persistence.
 */
export class RetrievalOnlyEvaluationOrchestrator implements IEvaluationOrchestrator {
  constructor(
    private readonly datasetLoader: IRetrievalDatasetBundleLoader,
    private readonly retrievalAdapter: RetrievalEvaluationAdapter,
    private readonly resultsRepository: IEvaluationResultsRepository,
    private readonly reportGenerator?: IQualityReportGenerator,
    private readonly defaultContext?: RetrievalOnlyOrchestrationContext,
  ) {}

  public async executeRun(
    request: EvaluationRunRequest,
    signal?: AbortSignal,
  ): Promise<EvaluationRunReport> {
    if (!this.defaultContext) {
      throw new Error(
        'RetrievalOnlyEvaluationOrchestrator requires defaultContext for executeRun().',
      );
    }
    const full = await this.executeRetrievalOnlyRun(request, this.defaultContext, signal);
    return full.report;
  }

  public async executeRetrievalOnlyRun(
    request: EvaluationRunRequest,
    context: RetrievalOnlyOrchestrationContext,
    signal?: AbortSignal,
  ): Promise<RetrievalOnlyRunResult> {
    const startedAt = new Date().toISOString();
    const runStart = performance.now();
    const runErrors: EvaluationError[] = [];
    const warnings: string[] = [];

    const emptySnapshot = (
      version = request.datasetVersion ?? 'unknown',
      hash = 'unknown',
    ): ReproducibilitySnapshot => ({
      datasetId: request.datasetId,
      datasetVersion: version,
      datasetContentHash: hash,
      embeddingModel: context.embeddingModel ?? 'bge-m3:latest',
      embeddingModelDigest: context.embeddingModelDigest,
      generationModel: 'NONE_RETRIEVAL_ONLY',
      promptVersion: 'NONE_RETRIEVAL_ONLY',
      runConfig: request.config,
      codeRevision: context.codeRevision,
    });

    const buildFailedRun = (
      status: EvaluationRunStatus,
      snapshot: ReproducibilitySnapshot,
      diagnostics?: RetrievalDiagnosticReport,
    ): RetrievalOnlyRunResult => {
      const completedAt = new Date().toISOString();
      const report: EvaluationRunReport = {
        reportVersion: '1.0.0',
        runId: request.runId,
        mode: request.mode,
        status,
        startedAt,
        completedAt,
        totalDurationMs: performance.now() - runStart,
        reproducibility: snapshot,
        summary: { totalCases: 0, passedCases: 0, failedCases: 0, skippedCases: 0, errorCases: 0 },
        metricSummaries: [],
        caseResults: [],
        runErrors,
        warnings,
      };
      return {
        report,
        diagnostics:
          diagnostics ??
          buildRetrievalDiagnosticReport({
            runId: request.runId,
            datasetId: request.datasetId,
            datasetVersion: snapshot.datasetVersion,
            datasetContentHash: snapshot.datasetContentHash,
            corpusSnapshotId: 'unknown',
            retrievalConfig: request.config,
            evaluatedAt: completedAt,
            thresholds: { cutoffK: request.config.topK ?? 5 },
            cases: [],
          }),
      };
    };

    if (request.mode !== 'RETRIEVAL_ONLY') {
      runErrors.push({
        code: 'CONFIGURATION_FAILURE',
        scope: 'RUN_FATAL',
        message: `RetrievalOnlyEvaluationOrchestrator supports only RETRIEVAL_ONLY mode, received '${request.mode}'.`,
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', emptySnapshot());
    }

    if (
      !context.authContext.tenantId.trim() ||
      !context.authContext.userId.trim() ||
      context.authContext.allowedVisibilityScopes.length === 0
    ) {
      runErrors.push({
        code: 'AUTHORIZATION_FAILURE',
        scope: 'RUN_FATAL',
        message: 'Valid server-resolved authContext is required.',
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', emptySnapshot());
    }

    let bundle: LoadedDatasetBundle;
    try {
      bundle = await this.datasetLoader.loadBundle(request.datasetId, request.datasetVersion);
    } catch (err: unknown) {
      runErrors.push({
        code: 'INVALID_DATASET',
        scope: 'RUN_FATAL',
        message: err instanceof Error ? err.message : 'Failed to load evaluation dataset bundle.',
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', emptySnapshot());
    }

    const validation = validateEvaluationDatasetBundle(
      {
        cases: bundle.cases,
        relevanceJudgments: bundle.relevanceJudgments,
        answerCriteria: bundle.answerCriteria,
        manifest: bundle.manifest,
      },
      {
        expectedTotalCases: context.expectedTotalCases ?? bundle.cases.cases.length,
        expectedCategoryCounts:
          context.expectedCategoryCounts ??
          (bundle.cases.cases.length === 100
            ? APPROVED_CATEGORY_DISTRIBUTION
            : (bundle.manifest.categoryDistribution as Readonly<
                Record<PrimaryBusinessCategory, number>
              >)),
        artifactHashes: bundle.artifactHashes,
      },
    );

    const snapshot: ReproducibilitySnapshot = {
      datasetId: bundle.manifest.datasetId,
      datasetVersion: bundle.manifest.version,
      datasetContentHash: bundle.manifest.bundleHash,
      activeGenerationId:
        bundle.relevanceJudgments.metadata.corpusSnapshot.tier1RuntimeDb.indexGenerationId,
      embeddingModel:
        context.embeddingModel ??
        bundle.relevanceJudgments.metadata.corpusSnapshot.tier1RuntimeDb.embeddingModel ??
        'bge-m3:latest',
      embeddingModelDigest: context.embeddingModelDigest,
      generationModel: 'NONE_RETRIEVAL_ONLY',
      promptVersion: 'NONE_RETRIEVAL_ONLY',
      runConfig: request.config,
      codeRevision: context.codeRevision,
    };

    if (!validation.valid) {
      for (const issue of validation.errors) {
        runErrors.push({
          code: 'INVALID_DATASET',
          scope: 'RUN_FATAL',
          message: `${issue.code}: ${issue.message}`,
          component: 'DatasetValidator',
          caseId: issue.caseId,
          retryable: false,
          occurredAt: new Date().toISOString(),
        });
      }
      return buildFailedRun('FAILED', snapshot);
    }

    const hasDraftCases =
      bundle.manifest.releaseStatus !== 'approved' ||
      bundle.cases.cases.some((c) => c.review.status !== 'approved');
    if (hasDraftCases && request.config.allowDraftCases !== true) {
      runErrors.push({
        code: 'INVALID_DATASET',
        scope: 'RUN_FATAL',
        message: 'Dataset contains unapproved draft cases and allowDraftCases is not enabled.',
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', snapshot);
    }
    if (hasDraftCases) {
      warnings.push('DIAGNOSTIC_DRAFT_RUN: Dataset contains unapproved draft cases.');
    }

    const partition = context.partition ?? 'all';
    if (!['dev', 'val', 'test', 'all'].includes(partition)) {
      runErrors.push({
        code: 'CONFIGURATION_FAILURE',
        scope: 'RUN_FATAL',
        message: `Invalid partition '${partition}'.`,
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', snapshot);
    }

    let selectedCases = bundle.cases.cases.filter(
      (c) => partition === 'all' || c.partition === partition,
    );
    if (request.selectedCaseIds && request.selectedCaseIds.length > 0) {
      const wanted = new Set(request.selectedCaseIds);
      selectedCases = selectedCases.filter((c) => wanted.has(c.caseId));
    }
    if (context.maxCases !== undefined && context.maxCases > 0) {
      selectedCases = selectedCases.slice(0, context.maxCases);
    }

    if (selectedCases.length === 0) {
      runErrors.push({
        code: 'INVALID_EVALUATION_CASE',
        scope: 'RUN_FATAL',
        message: 'No evaluation cases matched partition/selection filters.',
        component: 'RetrievalOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return buildFailedRun('FAILED', snapshot);
    }

    const kValues =
      context.kValues && context.kValues.length > 0 ? context.kValues : [request.config.topK ?? 5];
    const cutoffK = Math.max(...kValues);
    const binaryThreshold = context.binaryRelevanceThreshold ?? 2;
    const boundedConcurrency = Math.max(
      1,
      Math.min(MAX_BOUNDED_CONCURRENCY, context.concurrency ?? 1),
    );
    const relByCaseId = new Map(
      bundle.relevanceJudgments.caseAssessments.map((a) => [a.caseId, a]),
    );

    const { results: perCaseArtifacts, cancelled } = await runWithBoundedConcurrency(
      selectedCases,
      boundedConcurrency,
      signal,
      async (c) => {
        const rel = relByCaseId.get(c.caseId);
        const docJudgments: GradedJudgmentEntry[] = (rel?.documentJudgments ?? []).map((dj) => ({
          id: dj.documentId ?? dj.documentKey,
          grade: dj.grade,
        }));
        const chunkJudgments: GradedJudgmentEntry[] = (rel?.chunkJudgments ?? []).map((cj) => ({
          id: cj.chunkId,
          grade: cj.grade,
        }));

        const evalInput: RetrievalEvaluationInput = {
          caseId: c.caseId,
          query: c.query,
          language: c.language,
          category: c.category,
          datasetVersion: bundle.manifest.version,
          corpusSnapshotId: bundle.manifest.corpusSnapshotId,
          expectedDocumentIds: c.proposedEvidenceDocumentKeys,
          documentJudgments: (rel?.documentJudgments ?? []).map((dj) => ({
            documentId: dj.documentId ?? dj.documentKey,
            revisionId: dj.revisionId,
            grade: dj.grade,
          })),
          chunkJudgments: (rel?.chunkJudgments ?? []).map((cj) => ({
            chunkKey: cj.chunkId,
            documentKey: cj.documentKey,
            revisionNumber: cj.revisionNumber,
            grade: cj.grade,
          })),
          kValues,
          config: { ...request.config, topK: cutoffK },
          authContext: context.authContext,
          executionMetadata: {
            runId: request.runId,
            correlationId: `${request.runId}:${c.caseId}`,
            requestId: `${request.runId}:${c.caseId}`,
          },
          signal,
        };

        const outcome = await this.retrievalAdapter.executeEvaluationRetrieval(evalInput);

        if (!outcome.ok) {
          const caseResult: EvaluationCaseExecutionResult = {
            caseId: c.caseId,
            evaluationType: 'retrieval',
            status: 'ERROR',
            metrics: [],
            error: outcome.error,
            durationMs: outcome.adapterDurationMs,
          };
          const diagInput: RetrievalCaseDiagnosticInput = {
            caseId: c.caseId,
            category: c.primaryCategory,
            language: c.language,
            partition: c.partition,
            questionStructure: c.questionStructure,
            retrievalChallenge: c.retrievalChallenge,
            answerability: c.expectedAnswerability,
            retrievalConfig: request.config,
            retrievalDurationMs: outcome.adapterDurationMs,
            rawChunkIds: [],
            rawDocumentIds: [],
            relevantDocumentIds: docJudgments
              .filter((d) => d.grade >= binaryThreshold)
              .map((d) => d.id),
            relevantChunkIds: chunkJudgments
              .filter((ch) => ch.grade >= binaryThreshold)
              .map((ch) => ch.id),
            documentMetrics: [],
            chunkMetrics: [],
            executionFailureReason: `${outcome.status}: ${outcome.error.message}`,
          };
          return { caseResult, diagInput };
        }

        const rawChunkIds = outcome.result.chunks.map((ch) => ch.chunkId);
        const rawDocIds = outcome.documentView.map((d) => d.documentId);
        const isTier2PendingChunks =
          rel?.evidenceAssessmentStatus === 'assessed_doc_pending_chunk_seeding';

        const docMetrics: CaseMetricResult[] = [];
        const chunkMetrics: CaseMetricResult[] = [];
        for (const k of kValues) {
          docMetrics.push(
            ...computeRetrievalMetricsAtK({
              level: 'document',
              k,
              retrievedIds: rawDocIds,
              judgments: docJudgments,
              binaryRelevanceThreshold: binaryThreshold,
            }),
          );
          chunkMetrics.push(
            ...computeRetrievalMetricsAtK({
              level: 'chunk',
              k,
              retrievedIds: rawChunkIds,
              judgments: chunkJudgments,
              binaryRelevanceThreshold: binaryThreshold,
              incompleteGroundTruth: isTier2PendingChunks,
              incompleteReason: isTier2PendingChunks ? 'TIER2_CHUNKS_PENDING_SEEDING' : undefined,
            }),
          );
        }

        const baseMetrics = [...docMetrics, ...chunkMetrics];
        let evaluatorResults: EvaluationCaseExecutionResult['evaluatorResults'];
        const allMetrics = [...baseMetrics];

        if (context.ragEvaluators && context.ragEvaluators.length > 0) {
          const suiteRunner = new RagEvaluatorSuiteRunner();
          evaluatorResults = await suiteRunner.runCaseEvaluators(
            context.ragEvaluators,
            {
              caseId: c.caseId,
              datasetId: bundle.manifest.datasetId,
              datasetVersion: bundle.manifest.version,
              query: c.query,
              language: c.language,
              retrieval: outcome.result,
              retrievalJudgments: chunkJudgments,
              documentJudgments: docJudgments,
            },
            { configByEvaluatorId: context.ragEvaluatorConfigs, signal },
          );
          const existingIds = new Set(allMetrics.map((m) => m.metricId));
          for (const er of evaluatorResults) {
            for (const m of er.metrics) {
              if (!existingIds.has(m.metricId)) {
                existingIds.add(m.metricId);
                allMetrics.push(m);
              }
            }
          }
        }

        const caseResult: EvaluationCaseExecutionResult = {
          caseId: c.caseId,
          evaluationType: 'retrieval',
          status: 'PASSED',
          retrieval: outcome.result,
          evaluatorResults,
          metrics: allMetrics,
          durationMs: outcome.adapterDurationMs,
        };
        const diagInput: RetrievalCaseDiagnosticInput = {
          caseId: c.caseId,
          category: c.primaryCategory,
          language: c.language,
          partition: c.partition,
          questionStructure: c.questionStructure,
          retrievalChallenge: c.retrievalChallenge,
          answerability: c.expectedAnswerability,
          retrievalConfig: outcome.configSnapshot,
          retrievalDurationMs: outcome.retrievalDurationMs,
          rawChunkIds,
          rawDocumentIds: rawDocIds,
          relevantDocumentIds: docJudgments
            .filter((d) => d.grade >= binaryThreshold)
            .map((d) => d.id),
          relevantChunkIds: chunkJudgments
            .filter((ch) => ch.grade >= binaryThreshold)
            .map((ch) => ch.id),
          documentMetrics: docMetrics,
          chunkMetrics,
          incompleteGroundTruthReason: isTier2PendingChunks
            ? 'TIER2_CHUNKS_PENDING_SEEDING'
            : undefined,
        };
        return { caseResult, diagInput };
      },
    );

    const caseResults = perCaseArtifacts.map((a) => a.caseResult);
    const diagInputs = perCaseArtifacts.map((a) => a.diagInput);
    const completedAt = new Date().toISOString();

    const metricSummaries: readonly AggregatedMetricSummary[] = aggregateRetrievalMetrics(
      caseResults.flatMap((r) => r.metrics),
    );

    const diagnostics = buildRetrievalDiagnosticReport({
      runId: request.runId,
      datasetId: bundle.manifest.datasetId,
      datasetVersion: bundle.manifest.version,
      datasetContentHash: bundle.manifest.bundleHash,
      corpusSnapshotId: bundle.manifest.corpusSnapshotId,
      retrievalConfig: request.config,
      evaluatedAt: completedAt,
      thresholds: { cutoffK, binaryRelevanceThreshold: binaryThreshold },
      cases: diagInputs,
      limitations: warnings,
    });

    const passedCases = caseResults.filter((r) => r.status === 'PASSED').length;
    const errorCases = caseResults.filter((r) => r.status === 'ERROR').length;
    let status: EvaluationRunStatus = 'COMPLETED';
    if (cancelled) {
      status = 'CANCELLED';
    } else if (errorCases > 0 && passedCases > 0) {
      status = 'PARTIAL_COMPLETED';
    } else if (errorCases > 0 && passedCases === 0) {
      status = 'FAILED';
    }

    const allEvaluatorResults = caseResults.flatMap((r) => r.evaluatorResults ?? []);
    const evaluatorSummaries =
      allEvaluatorResults.length > 0 ? aggregateEvaluatorResults(allEvaluatorResults) : undefined;

    const report: EvaluationRunReport = {
      reportVersion: '1.0.0',
      runId: request.runId,
      mode: 'RETRIEVAL_ONLY',
      status,
      startedAt,
      completedAt,
      totalDurationMs: performance.now() - runStart,
      reproducibility: snapshot,
      summary: {
        totalCases: caseResults.length,
        passedCases,
        failedCases: 0,
        skippedCases: 0,
        errorCases,
      },
      metricSummaries,
      evaluatorSummaries,
      langsmithProvenance: context.langsmithProvenance,
      caseResults,
      runErrors,
      warnings,
    };

    let persistedLocation: string | undefined;
    try {
      persistedLocation = await this.resultsRepository.saveRunReport(report);
    } catch (persistErr: unknown) {
      runErrors.push({
        code: 'PERSISTENCE_FAILURE',
        scope: 'RUN_FATAL',
        message:
          persistErr instanceof Error ? persistErr.message : 'Failed to persist evaluation run.',
        component: 'EvaluationResultsRepository',
        retryable: true,
        occurredAt: new Date().toISOString(),
      });
      return {
        report: { ...report, status: 'FAILED', runErrors },
        diagnostics,
      };
    }

    const markdownReport = this.reportGenerator?.generateMarkdownReport(report);
    return { report, diagnostics, markdownReport, persistedLocation };
  }
}
