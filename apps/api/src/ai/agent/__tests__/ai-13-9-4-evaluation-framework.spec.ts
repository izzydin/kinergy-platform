import { readFileSync } from 'fs';
import { join } from 'path';
import {
  type SchedulingAgentEvalDataset,
  schedulingAgentEvalDatasetSchema,
} from '../evaluation/scheduling-agent-evaluation.contract';
import { SchedulingAgentEvaluationRunner } from '../evaluation/scheduling-agent-evaluation.runner';

describe('AI-13.9.4 Automated Agent Evaluation Framework and Dataset', () => {
  const runner = new SchedulingAgentEvaluationRunner();
  const dataset = JSON.parse(
    readFileSync(join(__dirname, '../evaluation/scheduling-agent-eval-v1.dataset.json'), 'utf8'),
  ) as SchedulingAgentEvalDataset;

  it('validates the versioned scheduling-agent-eval-v1 dataset schema', () => {
    const parsed = schedulingAgentEvalDatasetSchema.parse(dataset);
    expect(parsed.datasetVersion).toBe('1.0.0');
    expect(parsed.cases).toHaveLength(15);
  });

  it('executes all 15 deterministic cases reproducibly across repeated runs', async () => {
    const run1 = await runner.runDataset({ dataset, codeRevision: 'rev-1' });
    const run2 = await runner.runDataset({ dataset, codeRevision: 'rev-1' });

    expect(run1.totalCases).toBe(15);
    expect(run1.passedCases).toBe(15);
    expect(run1.failedCases).toBe(0);
    expect(run1.passRate).toBe(1);
    expect(run1.categoryBreakdown.INTENT_UNDERSTANDING).toEqual({ passed: 3, total: 3 });
    expect(run1.categoryBreakdown.ENTITY_TEMPORAL).toEqual({ passed: 3, total: 3 });
    expect(run1.categoryBreakdown.WORKFLOW_BEHAVIOR).toEqual({ passed: 3, total: 3 });
    expect(run1.categoryBreakdown.CONSEQUENTIAL_EXECUTION).toEqual({ passed: 3, total: 3 });
    expect(run1.categoryBreakdown.SECURITY_RECOVERY).toEqual({ passed: 3, total: 3 });

    const comparison = runner.compareRuns(run1, run2);
    expect(comparison.passRateDelta).toBe(0);
    expect(comparison.regressions).toEqual([]);
    expect(comparison.improvements).toEqual([]);
  });

  it('supports category and caseIds filtering and detects regressions in compareRuns', async () => {
    const secOnly = await runner.runDataset({
      dataset,
      categories: ['SECURITY_RECOVERY'],
    });
    expect(secOnly.totalCases).toBe(3);
    expect(secOnly.passedCases).toBe(3);

    const single = await runner.runDataset({
      dataset,
      caseIds: ['eval-exec-book-10'],
    });
    expect(single.totalCases).toBe(1);
    expect(single.results[0]?.actualDomainOutcome).toBe('CREATED');

    // Simulate regression in candidate run
    const degradedCandidate = {
      ...single,
      runId: 'eval_degraded',
      passedCases: 0,
      failedCases: 1,
      passRate: 0,
      results: [{ ...single.results[0]!, passed: false }],
    };
    const cmp = runner.compareRuns(single, degradedCandidate);
    expect(cmp.regressions).toEqual(['eval-exec-book-10']);
    expect(cmp.passRateDelta).toBe(-1);
  });
});
