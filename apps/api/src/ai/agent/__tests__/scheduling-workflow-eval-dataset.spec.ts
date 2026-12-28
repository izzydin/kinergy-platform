import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  SCHEDULING_WORKFLOW_DATASET_CATEGORIES,
  schedulingWorkflowEvalDatasetSchema,
} from '../evaluation/scheduling-workflow-eval.schema';

describe('AI-15.10.2 Scheduling Workflow Evaluation Dataset (v1.0.0)', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const raw = fs.readFileSync(datasetPath, 'utf8');
  const parsed = JSON.parse(raw);

  it('validates strictly against schedulingWorkflowEvalDatasetSchema', () => {
    const validated = schedulingWorkflowEvalDatasetSchema.parse(parsed);
    expect(validated.datasetId).toBe('kinergy-scheduling-eval-v1');
    expect(validated.datasetVersion).toBe('1.0.0');
    expect(validated.authorizationScope).toBe('synthetic_unprivileged');
    expect(validated.scenarios).toHaveLength(29);
  });

  it('has unique scenarioIds, covers all 9 categories A-I, and includes all 4 DEMO-04 regressions', () => {
    const validated = schedulingWorkflowEvalDatasetSchema.parse(parsed);
    const ids = validated.scenarios.map((s) => s.scenarioId);
    expect(new Set(ids).size).toBe(ids.length);

    for (const cat of SCHEDULING_WORKFLOW_DATASET_CATEGORIES) {
      expect(validated.scenarios.some((s) => s.category === cat)).toBe(true);
    }

    const demoRegs = validated.scenarios
      .map((s) => s.demo04RegressionId)
      .filter((d): d is NonNullable<typeof d> => Boolean(d));
    expect(new Set(demoRegs)).toEqual(
      new Set(['DEMO-04-REG-01', 'DEMO-04-REG-02', 'DEMO-04-REG-03', 'DEMO-04-REG-04']),
    );
  });

  it('enforces confirmation expectations on mutating scenarios and excludes sensitive PII', () => {
    const validated = schedulingWorkflowEvalDatasetSchema.parse(parsed);
    for (const s of validated.scenarios) {
      if (s.category === 'C_APPOINTMENT_CREATION' || s.category === 'D_APPOINTMENT_CANCELLATION') {
        expect(s.expected.requiresConfirmation).toBe(true);
      }
      expect(s.actorFixture.tenantId).toMatch(/^syn-/);
      expect(s.actorFixture.actorId).toMatch(/^syn-/);
    }

    expect(raw).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
    const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
    expect(digest).toHaveLength(64);
  });
});
