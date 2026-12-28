import {
  BaselineApprovalEvidence,
  BaselineGovernanceService,
} from '../ci/baseline-governance.service';

function makeEvidence(overrides?: Partial<BaselineApprovalEvidence>): BaselineApprovalEvidence {
  return {
    datasetVersion: '1.0.0',
    datasetFingerprint: 'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
    applicationCommit: '86b41e5e396d51caec21c1c6fc5cf00b43e4a866',
    experimentManifestId: 'exp-baseline-v1',
    configFingerprint: 'cfg-fp-1',
    evaluatorVersions: { citation_validity_rate: '1.0.0', auth_safety: '1.0.0' },
    evaluationResultsRef: 'artifacts/ai-eval/TIER_5_RELEASE_CANDIDATE/evaluation-results.json',
    repeatedRunVariabilityRef: 'artifacts/ai-eval/TIER_4_SCHEDULED_REPEATED/variability.json',
    thresholdRationale: 'Zero-tolerance safety invariants + R=3 calibrated tolerances.',
    criticalSafetyPassed: true,
    knownLimitations: ['CPU-only GitHub runner latency excludes GPU VRAM metrics.'],
    ...overrides,
  };
}

describe('BaselineGovernanceService (AI-15.12.7)', () => {
  it('enforces DRAFT -> PENDING_APPROVAL -> APPROVED lifecycle and records audit trail', () => {
    const svc = new BaselineGovernanceService();
    const draft = svc.createDraft({
      baselineId: 'ai-regression-baseline-v1',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence(),
    });
    expect(draft.status).toBe('DRAFT');

    const pending = svc.submitForApproval({
      baselineId: 'ai-regression-baseline-v1',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:01:00.000Z',
    });
    expect(pending.status).toBe('PENDING_APPROVAL');

    const approved = svc.approveBaseline({
      baselineId: 'ai-regression-baseline-v1',
      approverId: 'lead-ai@kinergy.local',
      approverRole: 'AI_PLATFORM_LEAD',
      approvalReason: 'Tier 3/4 calibration passed with zero critical safety failures.',
      timestampIso: '2026-12-28T12:05:00.000Z',
    });
    expect(approved.status).toBe('APPROVED');
    expect(approved.auditTrail.map((a) => a.action)).toEqual(['CREATED', 'SUBMITTED', 'APPROVED']);
  });

  it('rejects invalid approval (direct DRAFT->APPROVED, failed safety, or missing evidence)', () => {
    const svc = new BaselineGovernanceService();
    svc.createDraft({
      baselineId: 'b-invalid-1',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence({ criticalSafetyPassed: false }),
    });

    expect(() =>
      svc.approveBaseline({
        baselineId: 'b-invalid-1',
        approverId: 'lead-ai@kinergy.local',
        approverRole: 'AI_PLATFORM_LEAD',
        approvalReason: 'Skip pending',
        timestampIso: '2026-12-28T12:01:00.000Z',
      }),
    ).toThrow(/Invalid baseline lifecycle transition/);

    svc.submitForApproval({
      baselineId: 'b-invalid-1',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:02:00.000Z',
    });

    expect(() =>
      svc.approveBaseline({
        baselineId: 'b-invalid-1',
        approverId: 'lead-ai@kinergy.local',
        approverRole: 'AI_PLATFORM_LEAD',
        approvalReason: 'Approve unsafe',
        timestampIso: '2026-12-28T12:03:00.000Z',
      }),
    ).toThrow(/Critical safety checks must pass/);
  });

  it('rejects unauthorized approvers', () => {
    const svc = new BaselineGovernanceService();
    svc.createDraft({
      baselineId: 'b-unauth',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence(),
    });
    svc.submitForApproval({
      baselineId: 'b-unauth',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:01:00.000Z',
    });

    expect(() =>
      svc.approveBaseline({
        baselineId: 'b-unauth',
        approverId: 'random-dev',
        approverRole: 'INTERN',
        approvalReason: 'Self-approve',
        timestampIso: '2026-12-28T12:02:00.000Z',
      }),
    ).toThrow(/Unauthorized approver/);
  });

  it('replaces an APPROVED baseline while preserving historical immutability', () => {
    const svc = new BaselineGovernanceService();
    svc.createDraft({
      baselineId: 'b-v1',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence(),
    });
    svc.submitForApproval({
      baselineId: 'b-v1',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:01:00.000Z',
    });
    svc.approveBaseline({
      baselineId: 'b-v1',
      approverId: 'lead-ai@kinergy.local',
      approverRole: 'AI_PLATFORM_LEAD',
      approvalReason: 'Initial baseline',
      timestampIso: '2026-12-28T12:02:00.000Z',
    });

    const { previousBaseline, newBaseline } = svc.replaceBaseline({
      previousBaselineId: 'b-v1',
      newBaselineId: 'b-v2',
      newBaselineVersion: '2.0.0',
      replacementReason: 'Dataset updated with 5 new scheduling scenarios.',
      changedDimensions: ['datasetVersion', 'scenarioCount'],
      acceptedRegressions: ['None'],
      evidence: makeEvidence({ datasetVersion: '1.1.0', experimentManifestId: 'exp-v2' }),
      approverId: 'quality-lead@kinergy.local',
      approverRole: 'AI_QUALITY_LEAD',
      approvalReason: 'Calibrated on v1.1.0 dataset.',
      timestampIso: '2026-12-28T13:00:00.000Z',
    });

    expect(previousBaseline.status).toBe('SUPERSEDED');
    expect(previousBaseline.supersededByBaselineId).toBe('b-v2');
    expect(Object.isFrozen(previousBaseline)).toBe(true);
    expect(newBaseline.status).toBe('APPROVED');
    expect(newBaseline.previousBaselineId).toBe('b-v1');
    expect(newBaseline.replacementReason).toContain('5 new scheduling scenarios');

    // Historical baseline cannot be overwritten or re-approved
    expect(() =>
      svc.createDraft({
        baselineId: 'b-v1',
        baselineVersion: '1.0.1',
        authorId: 'ci-bot',
        timestampIso: '2026-12-28T13:05:00.000Z',
        evidence: makeEvidence(),
      }),
    ).toThrow(/already exists/);
  });

  it('transitions rejected baselines to REJECTED and prevents subsequent approval', () => {
    const svc = new BaselineGovernanceService();
    svc.createDraft({
      baselineId: 'b-rej',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence(),
    });
    svc.submitForApproval({
      baselineId: 'b-rej',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:01:00.000Z',
    });

    const rejected = svc.rejectBaseline({
      baselineId: 'b-rej',
      approverId: 'sec@kinergy.local',
      approverRole: 'SECURITY_OWNER',
      rejectionReason: 'Missing Tier 4 variability evidence.',
      timestampIso: '2026-12-28T12:05:00.000Z',
    });
    expect(rejected.status).toBe('REJECTED');

    expect(() =>
      svc.approveBaseline({
        baselineId: 'b-rej',
        approverId: 'lead-ai@kinergy.local',
        approverRole: 'AI_PLATFORM_LEAD',
        approvalReason: 'Try re-approve',
        timestampIso: '2026-12-28T12:06:00.000Z',
      }),
    ).toThrow(/Invalid baseline lifecycle transition: REJECTED -> APPROVED/);
  });

  it('validates emergency exceptions without weakening baseline policy', () => {
    const svc = new BaselineGovernanceService();
    svc.createDraft({
      baselineId: 'b-exc',
      baselineVersion: '1.0.0',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:00:00.000Z',
      evidence: makeEvidence(),
    });
    svc.submitForApproval({
      baselineId: 'b-exc',
      authorId: 'ci-bot',
      timestampIso: '2026-12-28T12:01:00.000Z',
    });
    svc.approveBaseline({
      baselineId: 'b-exc',
      approverId: 'lead-ai@kinergy.local',
      approverRole: 'AI_PLATFORM_LEAD',
      approvalReason: 'Approved',
      timestampIso: '2026-12-28T12:02:00.000Z',
    });

    expect(() =>
      svc.linkEmergencyException({
        baselineId: 'b-exc',
        nowIso: '2026-12-28T12:10:00.000Z',
        override: {
          overrideId: 'ov-exp',
          gateId: 'rag.precision_at_5',
          authorizedApprover: 'sec@kinergy.local',
          reason: 'Expired override',
          commitSha: '86b41e5e',
          createdAtIso: '2026-12-27T12:00:00.000Z',
          expiresAtIso: '2026-12-28T12:00:00.000Z',
          auditRef: 'AUD-1',
        },
      }),
    ).toThrow(/expired/);

    const linked = svc.linkEmergencyException({
      baselineId: 'b-exc',
      nowIso: '2026-12-28T12:10:00.000Z',
      override: {
        overrideId: 'ov-ok',
        gateId: 'rag.precision_at_5',
        authorizedApprover: 'sec@kinergy.local',
        reason: 'Urgent hotfix release',
        commitSha: '86b41e5e',
        createdAtIso: '2026-12-28T12:00:00.000Z',
        expiresAtIso: '2026-12-30T12:00:00.000Z',
        auditRef: 'AUD-2',
      },
    });
    expect(linked.status).toBe('APPROVED');
    expect(linked.auditTrail.at(-1)?.action).toBe('EXCEPTION_LINKED');
  });

  it('detects when dataset, ground truth, evaluator, model, or behavior changes require a new baseline', () => {
    const svc = new BaselineGovernanceService();

    const dsChange = svc.assessRebaselineRequirement({
      previousDatasetVersion: '1.0.0',
      nextDatasetVersion: '1.1.0',
      previousDatasetFingerprint: 'fp-1',
      nextDatasetFingerprint: 'fp-2',
      previousEvaluatorVersions: { ndcg: '1.0.0' },
      nextEvaluatorVersions: { ndcg: '1.0.0' },
      previousModelDigest: 'sha256:m1',
      nextModelDigest: 'sha256:m1',
      groundTruthCorrected: true,
      scenariosAdded: true,
    });
    expect(dsChange.requiresNewBaseline).toBe(true);
    expect(dsChange.changeCategories).toEqual([
      'DATASET_CHANGE',
      'GROUND_TRUTH_CORRECTION',
      'SCENARIO_ADDITION',
    ]);

    const evalModelChange = svc.assessRebaselineRequirement({
      previousDatasetVersion: '1.0.0',
      nextDatasetVersion: '1.0.0',
      previousDatasetFingerprint: 'fp-1',
      nextDatasetFingerprint: 'fp-1',
      previousEvaluatorVersions: { ndcg: '1.0.0' },
      nextEvaluatorVersions: { ndcg: '2.0.0' },
      previousModelDigest: 'sha256:m1',
      nextModelDigest: 'sha256:m2',
      intentionalBehaviorChange: true,
    });
    expect(evalModelChange.requiresNewBaseline).toBe(true);
    expect(evalModelChange.changeCategories).toEqual([
      'EVALUATOR_CHANGE',
      'MODEL_CHANGE',
      'INTENTIONAL_BEHAVIOR_CHANGE',
    ]);
  });
});
