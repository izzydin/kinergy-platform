import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  validateEvaluationDatasetBundle,
} from '@kinergy-platform/core';

describe('AI-12.2.7: kynergy-eval-v1 Dataset Bundle Integrity', () => {
  const datasetDir = path.resolve(__dirname, '../datasets/kynergy-eval-v1');

  const readJsonWithHash = (filename: string): { parsed: unknown; sha256: string } => {
    const raw = fs.readFileSync(path.join(datasetDir, filename));
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    return { parsed: JSON.parse(raw.toString('utf8')), sha256 };
  };

  it('passes deterministic structural, ground-truth, partition, and manifest hash validation for all 100 cases', () => {
    const cases = readJsonWithHash('cases.json');
    const relevance = readJsonWithHash('relevance-judgments.json');
    const criteria = readJsonWithHash('answer-criteria.json');
    const manifest = readJsonWithHash('dataset-manifest.json');

    const report = validateEvaluationDatasetBundle(
      {
        cases: cases.parsed,
        relevanceJudgments: relevance.parsed,
        answerCriteria: criteria.parsed,
        manifest: manifest.parsed,
      },
      {
        expectedTotalCases: 100,
        expectedCategoryCounts: APPROVED_CATEGORY_DISTRIBUTION,
        artifactHashes: {
          casesSha256: cases.sha256,
          relevanceJudgmentsSha256: relevance.sha256,
          answerCriteriaSha256: criteria.sha256,
        },
      },
    );

    expect(report.errors).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.summary.totalCases).toBe(100);
    expect(report.summary.partitionCounts).toEqual({ dev: 60, val: 20, test: 20 });
    expect(report.summary.approvedCases).toBe(100);
    expect(report.summary.draftOrPendingCases).toBe(0);
  });
});
