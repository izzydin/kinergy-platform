import {
  APPROVED_CATEGORY_DISTRIBUTION,
  PrimaryBusinessCategory,
  validateEvaluationDatasetBundle,
} from '../../domain/evaluation/dataset-validator';
import {
  evaluateDeterministicGenerationAssertions,
  DeterministicGenerationAssertionReport,
} from '../../domain/evaluation/deterministic-generation-assertions';
import {
  evaluateAbstention,
  evaluateCitationCorrectness,
  AbstentionEvaluationResult,
  CitationCorrectnessResult,
} from '../../domain/evaluation/citation-and-abstention-evaluators';
import {
  AnswerabilityExpectation,
  CaseMetricResult,
  ControlledContextChunk,
  ControlledContextFixture,
  EvaluationCaseExecutionResult,
  EvaluationError,
  EvaluationRunReport,
  EvaluationRunRequest,
  EvaluationRunStatus,
  ExpectedCitationSource,
  IEvaluationOrchestrator,
  IEvaluationResultsRepository,
  IQualityReportGenerator,
  ReproducibilitySnapshot,
} from '../../domain/evaluation/evaluation-contracts';
import { IRagEvaluator } from '../../domain/evaluation/rag-evaluator.contracts';
import { aggregateRetrievalMetrics } from '../../domain/evaluation/deterministic-retrieval-metrics';
import { RetrievalAuthContext } from '../../ports/inbound/semantic-search.use-case';
import { GenerationEvaluationAdapter } from './generation-evaluation.adapter';
import {
  JUDGE_PROMPT_VERSION,
  JudgeSemanticDimension,
  LlmJudgeAdapter,
  StructuredJudgeAssessment,
} from './llm-judge.adapter';
import { aggregateEvaluatorResults, RagEvaluatorSuiteRunner } from './rag-evaluator-suite';
import { IRetrievalDatasetBundleLoader } from './retrieval-only-orchestrator';

export interface GenerationOnlyOrchestrationContext {
  readonly authContext: RetrievalAuthContext;
  readonly partition?: 'dev' | 'val' | 'test' | 'all';
  readonly controlledContextsByCaseId: Readonly<Record<string, ControlledContextFixture>>;
  readonly concurrency?: number;
  readonly maxCases?: number;
  readonly codeRevision?: string;
  readonly generationModel?: string;
  readonly generationModelDigest?: string;
  readonly judgeDimensions?: readonly JudgeSemanticDimension[];
  readonly expectedTotalCases?: number;
  readonly expectedCategoryCounts?: Readonly<Record<PrimaryBusinessCategory, number>>;
  readonly ragEvaluators?: readonly IRagEvaluator[];
  readonly ragEvaluatorConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly langsmithProvenance?: EvaluationRunReport['langsmithProvenance'];
}

export interface GenerationCaseAuditDetail {
  readonly caseId: string;
  readonly deterministicAssertions?: DeterministicGenerationAssertionReport;
  readonly citationCorrectness?: CitationCorrectnessResult;
  readonly abstentionEvaluation?: AbstentionEvaluationResult;
  readonly judgeAssessments: readonly StructuredJudgeAssessment[];
}

export interface GenerationOnlyRunResult {
  readonly report: EvaluationRunReport;
  readonly caseDetails: readonly GenerationCaseAuditDetail[];
  readonly markdownReport?: string;
  readonly persistedLocation?: string;
}

interface AnswerCriteriaRecord {
  readonly caseId: string;
  readonly answerability: AnswerabilityExpectation;
  readonly generationGroundTruth: {
    readonly expectedFacts: readonly string[];
    readonly requiredClaims: readonly string[];
    readonly prohibitedClaims: readonly string[];
    readonly evaluationCriteria: readonly string[];
  };
  readonly citationGroundTruth: {
    readonly expectedSources: readonly ExpectedCitationSource[];
  };
}

/**
 * Orchestrates GENERATION_ONLY evaluation with controlled context, deterministic assertions,
 * citation/abstention evaluators, and optional bounded LLM-as-a-Judge evaluation.
 * Preserves all deterministic results even when judge execution fails.
 */
export class GenerationOnlyEvaluationOrchestrator implements IEvaluationOrchestrator {
  constructor(
    private readonly datasetLoader: IRetrievalDatasetBundleLoader,
    private readonly generationAdapter: GenerationEvaluationAdapter,
    private readonly resultsRepository: IEvaluationResultsRepository,
    private readonly judgeAdapter?: LlmJudgeAdapter,
    private readonly reportGenerator?: IQualityReportGenerator,
    private readonly defaultContext?: GenerationOnlyOrchestrationContext,
  ) {}

  public async executeRun(
    request: EvaluationRunRequest,
    signal?: AbortSignal,
  ): Promise<EvaluationRunReport> {
    if (!this.defaultContext) {
      throw new Error(
        'GenerationOnlyEvaluationOrchestrator requires defaultContext for executeRun().',
      );
    }
    const res = await this.executeGenerationOnlyRun(request, this.defaultContext, signal);
    return res.report;
  }

  public async executeGenerationOnlyRun(
    request: EvaluationRunRequest,
    context: GenerationOnlyOrchestrationContext,
    signal?: AbortSignal,
  ): Promise<GenerationOnlyRunResult> {
    const startedAt = new Date().toISOString();
    const runStart = performance.now();
    const runErrors: EvaluationError[] = [];
    const warnings: string[] = [];

    const makeEmptyReport = (
      status: EvaluationRunStatus,
      snapshot: ReproducibilitySnapshot,
    ): GenerationOnlyRunResult => ({
      report: {
        reportVersion: '1.0.0',
        runId: request.runId,
        mode: request.mode,
        status,
        startedAt,
        completedAt: new Date().toISOString(),
        totalDurationMs: performance.now() - runStart,
        reproducibility: snapshot,
        summary: { totalCases: 0, passedCases: 0, failedCases: 0, skippedCases: 0, errorCases: 0 },
        metricSummaries: [],
        caseResults: [],
        runErrors,
        warnings,
      },
      caseDetails: [],
    });

    const baseSnapshot: ReproducibilitySnapshot = {
      datasetId: request.datasetId,
      datasetVersion: request.datasetVersion ?? 'unknown',
      datasetContentHash: 'unknown',
      embeddingModel: 'NONE_GENERATION_ONLY',
      generationModel: context.generationModel ?? 'qwen3:4b',
      generationModelDigest: context.generationModelDigest,
      promptVersion: 'kinergy-rag-v1.0.0',
      runConfig: request.config,
      codeRevision: context.codeRevision,
    };

    if (request.mode !== 'GENERATION_ONLY') {
      runErrors.push({
        code: 'CONFIGURATION_FAILURE',
        scope: 'RUN_FATAL',
        message: `GenerationOnlyEvaluationOrchestrator supports only GENERATION_ONLY mode, received '${request.mode}'.`,
        component: 'GenerationOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return makeEmptyReport('FAILED', baseSnapshot);
    }

    const bundle = await this.datasetLoader.loadBundle(request.datasetId, request.datasetVersion);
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
      ...baseSnapshot,
      datasetVersion: bundle.manifest.version,
      datasetContentHash: bundle.manifest.bundleHash,
      promptVersion: request.config.enableJudge
        ? `kinergy-rag-v1.0.0|judge:${JUDGE_PROMPT_VERSION}`
        : 'kinergy-rag-v1.0.0',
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
      return makeEmptyReport('FAILED', snapshot);
    }

    const hasDraft =
      bundle.manifest.releaseStatus !== 'approved' ||
      bundle.cases.cases.some((c) => c.review.status !== 'approved');
    if (hasDraft && request.config.allowDraftCases !== true) {
      runErrors.push({
        code: 'INVALID_DATASET',
        scope: 'RUN_FATAL',
        message: 'Dataset contains unapproved draft cases and allowDraftCases is not enabled.',
        component: 'GenerationOnlyEvaluationOrchestrator',
        retryable: false,
        occurredAt: new Date().toISOString(),
      });
      return makeEmptyReport('FAILED', snapshot);
    }
    if (hasDraft) {
      warnings.push('DIAGNOSTIC_DRAFT_RUN: Dataset contains unapproved draft cases.');
    }

    const partition = context.partition ?? 'all';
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

    const ansParsed = bundle.answerCriteria as { answerCases: readonly AnswerCriteriaRecord[] };
    const ansMap = new Map(ansParsed.answerCases.map((a) => [a.caseId, a]));

    const caseResults: EvaluationCaseExecutionResult[] = [];
    const caseDetails: GenerationCaseAuditDetail[] = [];
    let cancelled = false;

    // Sequential default for local GPU / Ollama memory safety
    for (const c of selectedCases) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      const ansRec = ansMap.get(c.caseId);
      const controlledContext: ControlledContextFixture = context.controlledContextsByCaseId[
        c.caseId
      ] ?? { chunks: [] };

      const genOutcome = await this.generationAdapter.executeEvaluationGeneration({
        caseId: c.caseId,
        query: c.query,
        language: c.language,
        category: c.category,
        expectedFacts: ansRec?.generationGroundTruth.expectedFacts ?? [],
        requiredClaims: ansRec?.generationGroundTruth.requiredClaims ?? [],
        prohibitedClaims: ansRec?.generationGroundTruth.prohibitedClaims ?? [],
        expectedSources: ansRec?.citationGroundTruth.expectedSources ?? [],
        answerability: ansRec?.answerability ?? { status: 'answerable', abstentionExpected: false },
        controlledContext,
        config: request.config,
        authContext: context.authContext,
        executionMetadata: {
          runId: request.runId,
          correlationId: `${request.runId}:${c.caseId}`,
          requestId: `${request.runId}:${c.caseId}`,
        },
        signal,
      });

      if (!genOutcome.ok) {
        caseResults.push({
          caseId: c.caseId,
          evaluationType: 'generation',
          status: 'ERROR',
          metrics: [],
          error: genOutcome.error,
          durationMs: genOutcome.adapterDurationMs,
        });
        caseDetails.push({ caseId: c.caseId, judgeAssessments: [] });
        continue;
      }

      const contextChunks: readonly ControlledContextChunk[] = controlledContext.chunks;
      const answerability = ansRec?.answerability ?? {
        status: 'answerable',
        abstentionExpected: false,
      };
      const expectedSources = ansRec?.citationGroundTruth.expectedSources ?? [];

      const detReport = evaluateDeterministicGenerationAssertions({
        caseId: c.caseId,
        generation: genOutcome.result,
        answerability,
        contextChunks,
        expectedSources,
        requiredFacts: [],
        prohibitedClaims: [],
      });

      const citReport = evaluateCitationCorrectness({
        caseId: c.caseId,
        generation: genOutcome.result,
        answerability,
        contextChunks,
        expectedSources,
        evaluatedClaims: [],
      });

      const abstReport = evaluateAbstention({
        caseId: c.caseId,
        datasetAnswerability: answerability,
        executionContextSufficient: contextChunks.length > 0 || answerability.abstentionExpected,
        generation: genOutcome.result,
      });

      const metrics: CaseMetricResult[] = [
        {
          metricId: 'abstention_accuracy',
          name: 'Abstention Accuracy',
          category: 'GENERATION',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value:
            abstReport.outcome === 'NON_EVALUABLE_PROVIDER_FAILURE'
              ? { status: 'NOT_APPLICABLE', reason: abstReport.reason }
              : {
                  status: 'COMPUTED',
                  score:
                    abstReport.outcome === 'APPROPRIATE_ABSTENTION' ||
                    abstReport.outcome === 'APPROPRIATE_ANSWER' ||
                    abstReport.outcome === 'PARTIAL_QUALIFIED_RESPONSE'
                      ? 1
                      : 0,
                },
          evidenceRefs: genOutcome.result.citedChunkIds,
        },
        {
          metricId: 'citation_provenance_validity',
          name: 'Citation Provenance Validity',
          category: 'CITATION',
          version: '1.0.0',
          scale: { min: 0, max: 1 },
          directionality: 'HIGHER_IS_BETTER',
          value: {
            status: 'COMPUTED',
            score:
              citReport.referenceValidityPassed &&
              citReport.ownershipValidityPassed &&
              citReport.metadataValidityPassed
                ? 1
                : 0,
          },
          evidenceRefs: genOutcome.result.citedChunkIds,
        },
      ];

      // Invoke LLM-as-a-Judge only if enabled and only for semantic dimensions
      const judgeAssessments: StructuredJudgeAssessment[] = [];
      if (request.config.enableJudge && this.judgeAdapter) {
        const dims: readonly JudgeSemanticDimension[] = context.judgeDimensions ?? [
          'faithfulness',
          'answer_relevance',
        ];
        for (const dim of dims) {
          const jRes = await this.judgeAdapter.evaluateDimension(
            {
              caseId: c.caseId,
              dimension: dim,
              query: c.query,
              language: c.language,
              contextChunks,
              answer: genOutcome.result.answer,
              expectedCriteria: ansRec?.generationGroundTruth.evaluationCriteria ?? [],
              requiredClaims: ansRec?.generationGroundTruth.requiredClaims ?? [],
              prohibitedClaims: ansRec?.generationGroundTruth.prohibitedClaims ?? [],
              actualCitedChunkIds: genOutcome.result.citedChunkIds,
            },
            signal,
          );
          judgeAssessments.push(jRes);

          metrics.push({
            metricId: `judge_${dim}`,
            name: `Judge ${dim}`,
            category: 'GENERATION',
            version: jRes.rubricVersion,
            scale: { min: 0, max: 3 },
            directionality: 'HIGHER_IS_BETTER',
            value:
              jRes.validationStatus === 'VALID' && jRes.score !== 'NOT_APPLICABLE'
                ? { status: 'COMPUTED', score: jRes.score }
                : jRes.validationStatus === 'VALID'
                  ? { status: 'NOT_APPLICABLE', reason: 'JUDGE_NOT_APPLICABLE' }
                  : {
                      status: 'FAILED',
                      error: {
                        code: 'JUDGE_FAILURE',
                        scope: 'CASE_RECOVERABLE',
                        message: `${jRes.validationStatus}: ${jRes.validationError ?? ''}`,
                        component: 'LlmJudgeAdapter',
                        caseId: c.caseId,
                        retryable: jRes.validationStatus === 'TIMEOUT',
                        occurredAt: new Date().toISOString(),
                      },
                    },
            explanation: jRes.explanation,
            evidenceRefs: jRes.supportingContextRefs,
          });
        }
      }

      let evaluatorResults: EvaluationCaseExecutionResult['evaluatorResults'];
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
            contextSnapshot: genOutcome.contextSnapshot,
            contextChunks,
            generation: genOutcome.result,
            answerability,
            expectedSources,
            evaluationCriteria: ansRec?.generationGroundTruth.evaluationCriteria,
            requiredClaims: ansRec?.generationGroundTruth.requiredClaims,
          },
          { configByEvaluatorId: context.ragEvaluatorConfigs, signal },
        );
        const existingIds = new Set(metrics.map((m) => m.metricId));
        for (const er of evaluatorResults) {
          for (const m of er.metrics) {
            if (!existingIds.has(m.metricId)) {
              existingIds.add(m.metricId);
              metrics.push(m);
            }
          }
        }
      }

      caseResults.push({
        caseId: c.caseId,
        evaluationType: 'generation',
        status: detReport.anyFailed ? 'FAILED' : 'PASSED',
        context: genOutcome.contextSnapshot,
        generation: genOutcome.result,
        evaluatorResults,
        metrics,
        durationMs: genOutcome.adapterDurationMs,
      });

      caseDetails.push({
        caseId: c.caseId,
        deterministicAssertions: detReport,
        citationCorrectness: citReport,
        abstentionEvaluation: abstReport,
        judgeAssessments,
      });
    }

    const passedCases = caseResults.filter((r) => r.status === 'PASSED').length;
    const failedCases = caseResults.filter((r) => r.status === 'FAILED').length;
    const errorCases = caseResults.filter((r) => r.status === 'ERROR').length;

    let status: EvaluationRunStatus = 'COMPLETED';
    if (cancelled) status = 'CANCELLED';
    else if (errorCases > 0 && passedCases + failedCases > 0) status = 'PARTIAL_COMPLETED';
    else if (errorCases > 0 && passedCases + failedCases === 0) status = 'FAILED';

    const allEvaluatorResults = caseResults.flatMap((r) => r.evaluatorResults ?? []);
    const evaluatorSummaries =
      allEvaluatorResults.length > 0 ? aggregateEvaluatorResults(allEvaluatorResults) : undefined;

    const report: EvaluationRunReport = {
      reportVersion: '1.0.0',
      runId: request.runId,
      mode: 'GENERATION_ONLY',
      status,
      startedAt,
      completedAt: new Date().toISOString(),
      totalDurationMs: performance.now() - runStart,
      reproducibility: snapshot,
      summary: {
        totalCases: caseResults.length,
        passedCases,
        failedCases,
        skippedCases: 0,
        errorCases,
      },
      metricSummaries: aggregateRetrievalMetrics(caseResults.flatMap((r) => r.metrics)),
      evaluatorSummaries,
      langsmithProvenance: context.langsmithProvenance,
      caseResults,
      runErrors,
      warnings,
    };

    const persistedLocation = await this.resultsRepository.saveRunReport(report);
    const markdownReport = this.reportGenerator?.generateMarkdownReport(report);
    return { report, caseDetails, markdownReport, persistedLocation };
  }
}
