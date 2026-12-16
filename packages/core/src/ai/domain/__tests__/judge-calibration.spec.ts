import {
  adjudicateHumanReview,
  computeJudgeCalibrationSummary,
  createPendingHumanReview,
  submitHumanReview,
} from '../evaluation/judge-calibration';

describe('AI-12.4.8 Human Review & Judge Calibration Workflow', () => {
  it('enforces lifecycle transitions, non-placeholder reviewer metadata, immutability, and held-out test guard', () => {
    expect(() =>
      createPendingHumanReview({
        reviewId: 'rev-test-blocked',
        runId: 'run-1',
        caseId: 'C1',
        partition: 'test',
        dimension: 'faithfulness',
        rubricVersion: '1.0.0',
        judgePromptVersion: 'kinergy-judge-v1.0.0',
        judgeModel: 'qwen3-judge-8b',
        automatedScore: 3,
        forJudgeTuning: true,
      }),
    ).toThrow(/Held-out test partition/);

    const pending = createPendingHumanReview({
      reviewId: 'rev-1',
      runId: 'run-1',
      caseId: 'C1',
      partition: 'dev',
      dimension: 'faithfulness',
      rubricVersion: '1.0.0',
      judgePromptVersion: 'kinergy-judge-v1.0.0',
      judgeModel: 'qwen3-judge-8b',
      automatedScore: 3,
    });
    expect(pending.status).toBe('PENDING');
    expect(pending.blindedToJudgeScore).toBe(true);

    expect(() =>
      submitHumanReview(pending, {
        reviewerRef: 'pending_human_review',
        reviewedAt: '2026-12-15T12:00:00Z',
        humanScore: 2,
        explanation: 'Invalid placeholder reviewer',
      }),
    ).toThrow(/non-placeholder/);

    const submitted = submitHumanReview(pending, {
      reviewerRef: 'reviewer_fixture_a',
      reviewedAt: '2026-12-15T12:00:00Z',
      humanScore: 2,
      explanation: 'Judge missed minor omission.',
      disagreementPattern: 'JUDGE_ACCEPTED_UNSUPPORTED_CLAIM',
      rootCause: 'JUDGE_PROMPT',
    });
    expect(submitted.status).toBe('DISAGREEMENT_LOGGED');
    // Automated score preserved separately from human score
    expect(submitted.automatedScore).toBe(3);
    expect(submitted.humanScore).toBe(2);

    const adjudicated = adjudicateHumanReview(submitted, {
      finalScore: 2,
      adjudicatorRef: 'lead_reviewer_fixture',
      adjudicatedAt: '2026-12-15T12:15:00Z',
      rationale: 'Confirmed minor unsupported clause.',
    });
    expect(adjudicated.status).toBe('ADJUDICATED');

    // Immutability check: cannot overwrite adjudicated record
    expect(() =>
      submitHumanReview(adjudicated, {
        reviewerRef: 'reviewer_fixture_b',
        reviewedAt: '2026-12-15T12:30:00Z',
        humanScore: 3,
        explanation: 'Attempted overwrite',
      }),
    ).toThrow(/Immutable review/);
  });

  it('computes confusion matrix, exact/within-1 agreement, weighted kappa, and warns on insufficient samples', () => {
    const makePair = (idx: number, auto: 0 | 1 | 2 | 3, human: 0 | 1 | 2 | 3) =>
      submitHumanReview(
        createPendingHumanReview({
          reviewId: `r-${idx}`,
          runId: 'run-cal',
          caseId: `C-${idx}`,
          partition: 'val',
          dimension: 'faithfulness',
          rubricVersion: '1.0.0',
          judgePromptVersion: 'kinergy-judge-v1.0.0',
          judgeModel: 'qwen3-judge-8b',
          automatedScore: auto,
        }),
        {
          reviewerRef: 'reviewer_fixture_a',
          reviewedAt: '2026-12-15T12:00:00Z',
          humanScore: human,
          explanation: 'Calibration fixture',
          disagreementPattern: auto === human ? 'NONE' : 'JUDGE_REWARDED_FLUENCY',
          rootCause: auto === human ? undefined : 'JUDGE_PROMPT',
        },
      );

    // Small sample (<5) triggers insufficientSampleWarning and null kappa
    const smallSummary = computeJudgeCalibrationSummary([makePair(1, 3, 3), makePair(2, 2, 2)]);
    expect(smallSummary.insufficientSampleWarning).toBe(true);
    expect(smallSummary.linearWeightedKappa).toBeNull();
    expect(smallSummary.exactAgreementRate).toBe(1.0);

    // Sample >= 5 computes weighted kappa & 4x4 confusion matrix
    const fullSummary = computeJudgeCalibrationSummary([
      makePair(1, 3, 3),
      makePair(2, 2, 2),
      makePair(3, 1, 1),
      makePair(4, 0, 0),
      makePair(5, 3, 2),
    ]);
    expect(fullSummary.insufficientSampleWarning).toBe(false);
    expect(fullSummary.evaluableOrdinalPairs).toBe(5);
    expect(fullSummary.exactAgreementRate).toBeCloseTo(0.8, 6);
    expect(fullSummary.withinOneAgreementRate).toBeCloseTo(1.0, 6);
    expect(fullSummary.linearWeightedKappa).not.toBeNull();
    expect(fullSummary.disagreementCounts['JUDGE_REWARDED_FLUENCY']).toBe(1);
    expect(fullSummary.byDimension['faithfulness']?.confusionMatrix4x4[2]?.[3]).toBe(1);
  });
});
