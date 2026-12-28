import { EvaluatorAggregateSummary } from '../../domain/evaluation/evaluation-contracts';
import {
  IRagEvaluator,
  RagEvaluatorInput,
  RagEvaluatorResult,
} from '../../domain/evaluation/rag-evaluator.contracts';

/**
 * Executes a set of IRagEvaluator instances against a scoped RagEvaluatorInput
 * with strict per-evaluator error isolation: a throwing or failing evaluator
 * produces an ERROR RagEvaluatorResult without suppressing independent evaluators.
 */
export class RagEvaluatorSuiteRunner {
  public async runCaseEvaluators(
    evaluators: readonly IRagEvaluator[],
    input: RagEvaluatorInput,
    options?: {
      readonly configByEvaluatorId?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<readonly RagEvaluatorResult[]> {
    const results: RagEvaluatorResult[] = [];
    for (const evaluator of evaluators) {
      const start = performance.now();
      try {
        const cfg = options?.configByEvaluatorId?.[evaluator.evaluatorId];
        const res = await evaluator.evaluate(input, cfg, options?.signal);
        results.push(res);
      } catch (err: unknown) {
        results.push({
          evaluatorId: evaluator.evaluatorId,
          evaluatorVersion: evaluator.evaluatorVersion,
          category: evaluator.category,
          mode: 'DETERMINISTIC',
          status: 'ERROR',
          score: null,
          metrics: [],
          evidenceRefs: [],
          diagnostics: {
            unhandledException: true,
          },
          error: {
            code: 'METRIC_FAILURE',
            scope: 'CASE_RECOVERABLE',
            message: err instanceof Error ? err.message : 'Unhandled evaluator error',
            component: evaluator.evaluatorId,
            caseId: input.caseId,
            retryable: false,
            occurredAt: new Date().toISOString(),
          },
          durationMs: performance.now() - start,
        });
      }
    }
    return results;
  }
}

/**
 * Aggregates RagEvaluatorResult[] by evaluatorId strictly over PASS/FAIL scores.
 * ERROR, SKIPPED, and NOT_APPLICABLE are tracked separately and never coerced to 0.
 */
export function aggregateEvaluatorResults(
  results: readonly RagEvaluatorResult[],
): readonly EvaluatorAggregateSummary[] {
  const grouped = new Map<
    string,
    {
      evaluatorVersion: string;
      category: RagEvaluatorResult['category'];
      mode: RagEvaluatorResult['mode'];
      totalCases: number;
      passCount: number;
      failCount: number;
      errorCount: number;
      skippedCount: number;
      notApplicableCount: number;
      scores: number[];
    }
  >();

  for (const r of results) {
    let entry = grouped.get(r.evaluatorId);
    if (!entry) {
      entry = {
        evaluatorVersion: r.evaluatorVersion,
        category: r.category,
        mode: r.mode,
        totalCases: 0,
        passCount: 0,
        failCount: 0,
        errorCount: 0,
        skippedCount: 0,
        notApplicableCount: 0,
        scores: [],
      };
      grouped.set(r.evaluatorId, entry);
    }

    entry.totalCases++;
    if (r.status === 'PASS') {
      entry.passCount++;
      if (r.score !== null) entry.scores.push(r.score);
    } else if (r.status === 'FAIL') {
      entry.failCount++;
      if (r.score !== null) entry.scores.push(r.score);
    } else if (r.status === 'ERROR') {
      entry.errorCount++;
    } else if (r.status === 'SKIPPED') {
      entry.skippedCount++;
    } else {
      entry.notApplicableCount++;
    }
  }

  const summaries: EvaluatorAggregateSummary[] = [];
  for (const [evaluatorId, e] of grouped.entries()) {
    const computed = e.passCount + e.failCount;
    const meanScore =
      e.scores.length > 0 ? e.scores.reduce((acc, v) => acc + v, 0) / e.scores.length : null;
    summaries.push({
      evaluatorId,
      evaluatorVersion: e.evaluatorVersion,
      category: e.category,
      mode: e.mode,
      totalCases: e.totalCases,
      passCount: e.passCount,
      failCount: e.failCount,
      errorCount: e.errorCount,
      skippedCount: e.skippedCount,
      notApplicableCount: e.notApplicableCount,
      meanScore,
      executionSuccessRate: e.totalCases > 0 ? computed / e.totalCases : 0,
      errorRate: e.totalCases > 0 ? e.errorCount / e.totalCases : 0,
    });
  }

  return summaries;
}
