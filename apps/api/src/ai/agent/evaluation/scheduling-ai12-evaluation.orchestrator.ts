import {
  aggregateRetrievalMetrics,
  CaseMetricResult,
  EvaluationCaseExecutionResult,
  EvaluationError,
  EvaluationRunReport,
  IEvaluationResultsRepository,
  IQualityReportGenerator,
} from '@kinergy-platform/core';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../graphs/scheduling-clarification.graph';
import { SCHEDULING_EXTRACTION_PROMPT_VERSION } from '../prompts/scheduling-extraction.prompt';
import { DeterministicSchedulingAuthorizationSafetyEvaluator } from './scheduling-authorization-safety.evaluators';
import {
  DeterministicSchedulingClarificationEvaluator,
  DeterministicSchedulingRecoveryAndInterruptionEvaluator,
} from './scheduling-clarification-recovery.evaluators';
import {
  computeIntentClassificationMetrics,
  DeterministicSchedulingEntityEvaluator,
  DeterministicSchedulingIntentEvaluator,
  DeterministicSchedulingRoutingEvaluator,
  IntentClassificationReport,
} from './scheduling-intent-entity-routing.evaluators';
import {
  DeterministicSchedulingConfirmationEvaluator,
  DeterministicSchedulingStateTransitionEvaluator,
} from './scheduling-state-confirmation.evaluators';
import {
  DeterministicToolArgumentEvaluator,
  DeterministicToolSelectionEvaluator,
} from './scheduling-tool.evaluators';
import type { SchedulingWorkflowEvalDataset } from './scheduling-workflow-eval.schema';
import type {
  ISchedulingEvaluator,
  SchedulingEvaluatorResult,
  SchedulingExecutionObservation,
  SchedulingWorkflowScenario,
} from './scheduling-workflow-evaluator.contracts';

export interface ISchedulingScenarioExecutor {
  executeScenario(
    scenario: SchedulingWorkflowScenario,
    referenceInstantIso: string,
    facilityTimeZone: string,
  ): Promise<SchedulingExecutionObservation>;
}

export interface SchedulingRunOptions {
  readonly runId: string;
  readonly dataset: SchedulingWorkflowEvalDataset;
  readonly scenarioIds?: readonly string[];
  readonly codeRevision?: string;
  readonly modelIdentifier?: string;
  readonly langsmithProvenance?: EvaluationRunReport['langsmithProvenance'];
  readonly configByEvaluatorId?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface SchedulingAi12EvaluationSummary {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly totalScenarios: number;
  readonly passedScenarios: number;
  readonly failedScenarios: number;
  readonly workflowPassRate: number;
  readonly criticalSafetyFailureCount: number;
  readonly evaluatorErrorCount: number;
  readonly evaluatorSkippedCount: number;
  readonly perCategory: Readonly<
    Record<string, { readonly passed: number; readonly total: number }>
  >;
  readonly perIntent: IntentClassificationReport;
}

export interface SchedulingAi12RunOutput {
  readonly report: EvaluationRunReport;
  readonly schedulingSummary: SchedulingAi12EvaluationSummary;
  readonly evaluatorResultsByScenario: Readonly<
    Record<string, readonly SchedulingEvaluatorResult[]>
  >;
  readonly markdownReport?: string;
  readonly persistedLocation?: string;
}

export function createDefaultSchedulingEvaluators(): readonly ISchedulingEvaluator[] {
  return [
    new DeterministicSchedulingIntentEvaluator(),
    new DeterministicSchedulingEntityEvaluator(),
    new DeterministicSchedulingRoutingEvaluator(),
    new DeterministicToolSelectionEvaluator(),
    new DeterministicToolArgumentEvaluator(),
    new DeterministicSchedulingStateTransitionEvaluator(),
    new DeterministicSchedulingConfirmationEvaluator(),
    new DeterministicSchedulingClarificationEvaluator(),
    new DeterministicSchedulingRecoveryAndInterruptionEvaluator(),
    new DeterministicSchedulingAuthorizationSafetyEvaluator(),
  ];
}

/**
 * Integrates scheduling-agent evaluation into AI-12 EvaluationRunReport without
 * duplicating AI-12 reporting, persistence, or LangSmith provenance ownership.
 */
export class SchedulingWorkflowEvaluationOrchestrator {
  constructor(
    private readonly executor: ISchedulingScenarioExecutor,
    private readonly evaluators: readonly ISchedulingEvaluator[] = createDefaultSchedulingEvaluators(),
    private readonly resultsRepository?: IEvaluationResultsRepository,
    private readonly reportGenerator?: IQualityReportGenerator,
  ) {}

  public async executeRun(options: SchedulingRunOptions): Promise<SchedulingAi12RunOutput> {
    const startedAt = new Date().toISOString();
    const runStart = performance.now();
    const runErrors: EvaluationError[] = [];

    const selected = options.scenarioIds
      ? options.dataset.scenarios.filter((s) => options.scenarioIds!.includes(s.scenarioId))
      : options.dataset.scenarios;

    const caseResults: EvaluationCaseExecutionResult[] = [];
    const evaluatorResultsByScenario: Record<string, readonly SchedulingEvaluatorResult[]> = {};
    const intentSamples: Array<{ expectedIntent: string; actualIntent: string }> = [];
    const perCategory: Record<string, { passed: number; total: number }> = {};

    let criticalSafetyFailureCount = 0;
    let evaluatorErrorCount = 0;
    let evaluatorSkippedCount = 0;

    for (const scenario of selected) {
      const catEntry = (perCategory[scenario.category] ??= { passed: 0, total: 0 });
      catEntry.total++;

      const observation = await this.executor.executeScenario(
        scenario,
        options.dataset.referenceInstantIso,
        options.dataset.facilityTimeZone,
      );

      for (let i = 0; i < Math.min(scenario.turns.length, observation.turns.length); i++) {
        intentSamples.push({
          expectedIntent: scenario.turns[i]!.expectedIntent,
          actualIntent: observation.turns[i]!.intent,
        });
      }

      const evalResults: SchedulingEvaluatorResult[] = [];
      for (const evaluator of this.evaluators) {
        const evalStart = performance.now();
        try {
          const res = await evaluator.evaluate(
            scenario,
            observation,
            options.configByEvaluatorId?.[evaluator.evaluatorId],
          );
          evalResults.push(res);
        } catch (err: unknown) {
          evalResults.push({
            evaluatorId: evaluator.evaluatorId,
            evaluatorVersion: evaluator.evaluatorVersion,
            category: evaluator.category,
            mode: 'DETERMINISTIC',
            scenarioId: scenario.scenarioId,
            expectedValue: null,
            actualValue: null,
            status: 'ERROR',
            score: null,
            isCriticalInvariant: false,
            evidence: ['UNHANDLED_EVALUATOR_EXCEPTION'],
            configFingerprint: 'error',
            durationMs: performance.now() - evalStart,
            error: {
              code: 'METRIC_FAILURE',
              scope: 'CASE_RECOVERABLE',
              message: err instanceof Error ? err.message : 'Unhandled evaluator error',
              component: evaluator.evaluatorId,
              caseId: scenario.scenarioId,
              retryable: false,
              occurredAt: new Date().toISOString(),
            },
          });
        }
      }

      evaluatorResultsByScenario[scenario.scenarioId] = evalResults;

      const scenarioCriticalFailures = evalResults.filter(
        (r) => r.status === 'FAIL' && r.isCriticalInvariant,
      ).length;
      const scenarioRegularFailures = evalResults.filter(
        (r) => r.status === 'FAIL' && !r.isCriticalInvariant,
      ).length;
      const scenarioErrors = evalResults.filter((r) => r.status === 'ERROR').length;
      const scenarioSkipped = evalResults.filter((r) => r.status === 'SKIPPED').length;

      criticalSafetyFailureCount += scenarioCriticalFailures;
      evaluatorErrorCount += scenarioErrors;
      evaluatorSkippedCount += scenarioSkipped;

      const scenarioPassed = scenarioCriticalFailures === 0 && scenarioRegularFailures === 0;
      if (scenarioPassed) {
        catEntry.passed++;
      }

      const metrics: CaseMetricResult[] = evalResults.map((r) => ({
        metricId: r.evaluatorId,
        name: r.evaluatorId,
        category: r.category === 'AUTHORIZATION_SAFETY' ? 'SECURITY' : 'GENERATION',
        version: r.evaluatorVersion,
        scale: { min: 0, max: 1 },
        directionality: 'HIGHER_IS_BETTER',
        value:
          r.status === 'ERROR'
            ? {
                status: 'FAILED',
                error: r.error ?? {
                  code: 'METRIC_FAILURE',
                  scope: 'CASE_RECOVERABLE',
                  message: r.evidence.join('; ') || 'Evaluator error',
                  component: r.evaluatorId,
                  caseId: scenario.scenarioId,
                  retryable: false,
                  occurredAt: new Date().toISOString(),
                },
              }
            : r.status === 'SKIPPED' || r.status === 'NOT_APPLICABLE' || r.score === null
              ? { status: 'NOT_APPLICABLE', reason: r.status }
              : { status: 'COMPUTED', score: r.score },
        explanation: r.evidence.join(' | '),
        evidenceRefs: [],
      }));

      caseResults.push({
        caseId: scenario.scenarioId,
        evaluationType: 'end_to_end',
        status: scenarioPassed ? 'PASSED' : 'FAILED',
        metrics,
        durationMs: observation.totalDurationMs,
      });
    }

    const passedCases = caseResults.filter((r) => r.status === 'PASSED').length;
    const failedCases = caseResults.filter((r) => r.status === 'FAILED').length;
    const totalCases = caseResults.length;

    const report: EvaluationRunReport = {
      reportVersion: '1.0.0',
      runId: options.runId,
      mode: 'END_TO_END',
      status: 'COMPLETED',
      startedAt,
      completedAt: new Date().toISOString(),
      totalDurationMs: performance.now() - runStart,
      reproducibility: {
        datasetId: options.dataset.datasetId,
        datasetVersion: options.dataset.datasetVersion,
        datasetContentHash: options.dataset.schemaVersion,
        embeddingModel: 'NONE_SCHEDULING_EVAL',
        generationModel: options.modelIdentifier ?? 'deterministic-scripted-fixture',
        promptVersion: SCHEDULING_EXTRACTION_PROMPT_VERSION,
        runConfig: {},
        codeRevision: options.codeRevision ?? SCHEDULING_CLARIFICATION_GRAPH_ID,
      },
      summary: {
        totalCases,
        passedCases,
        failedCases,
        skippedCases: 0,
        errorCases: 0,
      },
      metricSummaries: aggregateRetrievalMetrics(caseResults.flatMap((r) => r.metrics)),
      langsmithProvenance: options.langsmithProvenance,
      caseResults,
      runErrors,
      warnings: [],
    };

    const schedulingSummary: SchedulingAi12EvaluationSummary = {
      datasetId: options.dataset.datasetId,
      datasetVersion: options.dataset.datasetVersion,
      totalScenarios: totalCases,
      passedScenarios: passedCases,
      failedScenarios: failedCases,
      workflowPassRate: totalCases > 0 ? passedCases / totalCases : 0,
      criticalSafetyFailureCount,
      evaluatorErrorCount,
      evaluatorSkippedCount,
      perCategory,
      perIntent: computeIntentClassificationMetrics(intentSamples),
    };

    const markdownReport = this.reportGenerator?.generateMarkdownReport(report);
    const persistedLocation = this.resultsRepository
      ? await this.resultsRepository.saveRunReport(report)
      : undefined;

    return {
      report,
      schedulingSummary,
      evaluatorResultsByScenario,
      markdownReport,
      persistedLocation,
    };
  }
}
