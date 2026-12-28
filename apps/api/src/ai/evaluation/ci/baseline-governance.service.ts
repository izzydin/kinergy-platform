import { GateOverrideRecord } from './ai-release-gate.evaluator';

export type BaselineLifecycleStatus =
  'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'SUPERSEDED' | 'REJECTED';

export type ApproverRole =
  'AI_PLATFORM_LEAD' | 'AI_QUALITY_LEAD' | 'SECURITY_OWNER' | 'SCHEDULING_OWNER';

export interface BaselineApprovalEvidence {
  readonly datasetVersion: string;
  readonly datasetFingerprint: string;
  readonly applicationCommit: string;
  readonly experimentManifestId: string;
  readonly configFingerprint: string;
  readonly evaluatorVersions: Readonly<Record<string, string>>;
  readonly evaluationResultsRef: string;
  readonly repeatedRunVariabilityRef: string;
  readonly thresholdRationale: string;
  readonly criticalSafetyPassed: boolean;
  readonly knownLimitations: readonly string[];
}

export interface BaselineAuditEntry {
  readonly auditId: string;
  readonly baselineId: string;
  readonly baselineVersion: string;
  readonly previousBaselineId?: string;
  readonly action:
    'CREATED' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED' | 'EXCEPTION_LINKED';
  readonly approverId: string;
  readonly approverRole: ApproverRole | 'SYSTEM_AUTHOR';
  readonly timestampIso: string;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
  readonly experimentIds: readonly string[];
  readonly commitSha: string;
  readonly exceptionsAndLimitations: readonly string[];
}

export interface BaselineGovernanceRecord {
  readonly baselineId: string;
  readonly baselineVersion: string;
  readonly status: BaselineLifecycleStatus;
  readonly previousBaselineId?: string;
  readonly supersededByBaselineId?: string;
  readonly replacementReason?: string;
  readonly changedDimensions?: readonly string[];
  readonly acceptedRegressions?: readonly string[];
  readonly evidence: BaselineApprovalEvidence;
  readonly auditTrail: readonly BaselineAuditEntry[];
}

export interface ApproveBaselineRequest {
  readonly baselineId: string;
  readonly approverId: string;
  readonly approverRole: string;
  readonly approvalReason: string;
  readonly timestampIso: string;
}

export interface ReplaceBaselineRequest {
  readonly previousBaselineId: string;
  readonly newBaselineId: string;
  readonly newBaselineVersion: string;
  readonly replacementReason: string;
  readonly changedDimensions: readonly string[];
  readonly acceptedRegressions?: readonly string[];
  readonly evidence: BaselineApprovalEvidence;
  readonly approverId: string;
  readonly approverRole: string;
  readonly approvalReason: string;
  readonly timestampIso: string;
}

export interface RebaselineChangeAssessmentInput {
  readonly previousDatasetVersion: string;
  readonly nextDatasetVersion: string;
  readonly previousDatasetFingerprint: string;
  readonly nextDatasetFingerprint: string;
  readonly previousEvaluatorVersions: Readonly<Record<string, string>>;
  readonly nextEvaluatorVersions: Readonly<Record<string, string>>;
  readonly previousModelDigest: string;
  readonly nextModelDigest: string;
  readonly groundTruthCorrected?: boolean;
  readonly scenariosAdded?: boolean;
  readonly intentionalBehaviorChange?: boolean;
}

export interface RebaselineChangeAssessmentResult {
  readonly requiresNewBaseline: boolean;
  readonly changeCategories: readonly string[];
  readonly reasons: readonly string[];
}

const AUTHORIZED_APPROVER_ROLES = new Set<string>([
  'AI_PLATFORM_LEAD',
  'AI_QUALITY_LEAD',
  'SECURITY_OWNER',
  'SCHEDULING_OWNER',
]);

const ALLOWED_TRANSITIONS: Record<BaselineLifecycleStatus, readonly BaselineLifecycleStatus[]> = {
  DRAFT: ['PENDING_APPROVAL', 'REJECTED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED'],
  APPROVED: ['SUPERSEDED'],
  SUPERSEDED: [],
  REJECTED: [],
};

function validateEvidence(evidence: BaselineApprovalEvidence): string[] {
  const errors: string[] = [];
  if (!evidence.datasetVersion.trim()) errors.push('Missing datasetVersion.');
  if (!evidence.datasetFingerprint.trim()) errors.push('Missing datasetFingerprint.');
  if (!evidence.applicationCommit.trim()) errors.push('Missing applicationCommit.');
  if (!evidence.experimentManifestId.trim()) errors.push('Missing experimentManifestId.');
  if (!evidence.configFingerprint.trim()) errors.push('Missing configFingerprint.');
  if (Object.keys(evidence.evaluatorVersions).length === 0) {
    errors.push('Missing evaluatorVersions.');
  }
  if (!evidence.evaluationResultsRef.trim()) errors.push('Missing evaluationResultsRef.');
  if (!evidence.repeatedRunVariabilityRef.trim()) {
    errors.push('Missing repeatedRunVariabilityRef.');
  }
  if (!evidence.thresholdRationale.trim()) errors.push('Missing thresholdRationale.');
  if (!evidence.criticalSafetyPassed) {
    errors.push('Critical safety checks must pass before baseline approval.');
  }
  return errors;
}

export class BaselineGovernanceService {
  private readonly store = new Map<string, BaselineGovernanceRecord>();

  public createDraft(params: {
    baselineId: string;
    baselineVersion: string;
    authorId: string;
    timestampIso: string;
    evidence: BaselineApprovalEvidence;
    previousBaselineId?: string;
  }): BaselineGovernanceRecord {
    if (this.store.has(params.baselineId)) {
      throw new Error(`Baseline '${params.baselineId}' already exists and cannot be overwritten.`);
    }
    const record: BaselineGovernanceRecord = Object.freeze({
      baselineId: params.baselineId,
      baselineVersion: params.baselineVersion,
      status: 'DRAFT',
      previousBaselineId: params.previousBaselineId,
      evidence: Object.freeze({ ...params.evidence }),
      auditTrail: Object.freeze([
        Object.freeze({
          auditId: `audit-${params.baselineId}-created`,
          baselineId: params.baselineId,
          baselineVersion: params.baselineVersion,
          previousBaselineId: params.previousBaselineId,
          action: 'CREATED',
          approverId: params.authorId,
          approverRole: 'SYSTEM_AUTHOR',
          timestampIso: params.timestampIso,
          reason: 'Initial baseline draft created.',
          evidenceRefs: [params.evidence.evaluationResultsRef],
          experimentIds: [params.evidence.experimentManifestId],
          commitSha: params.evidence.applicationCommit,
          exceptionsAndLimitations: [...params.evidence.knownLimitations],
        }),
      ]),
    });
    this.store.set(params.baselineId, record);
    return record;
  }

  public submitForApproval(params: {
    baselineId: string;
    authorId: string;
    timestampIso: string;
  }): BaselineGovernanceRecord {
    const current = this.getRequired(params.baselineId);
    this.assertTransition(current.status, 'PENDING_APPROVAL');

    const updated: BaselineGovernanceRecord = Object.freeze({
      ...current,
      status: 'PENDING_APPROVAL',
      auditTrail: Object.freeze([
        ...current.auditTrail,
        Object.freeze({
          auditId: `audit-${current.baselineId}-submitted`,
          baselineId: current.baselineId,
          baselineVersion: current.baselineVersion,
          previousBaselineId: current.previousBaselineId,
          action: 'SUBMITTED',
          approverId: params.authorId,
          approverRole: 'SYSTEM_AUTHOR',
          timestampIso: params.timestampIso,
          reason: 'Submitted baseline for designated owner review.',
          evidenceRefs: [
            current.evidence.evaluationResultsRef,
            current.evidence.repeatedRunVariabilityRef,
          ],
          experimentIds: [current.evidence.experimentManifestId],
          commitSha: current.evidence.applicationCommit,
          exceptionsAndLimitations: [...current.evidence.knownLimitations],
        }),
      ]),
    });
    this.store.set(current.baselineId, updated);
    return updated;
  }

  public approveBaseline(req: ApproveBaselineRequest): BaselineGovernanceRecord {
    const current = this.getRequired(req.baselineId);
    this.assertTransition(current.status, 'APPROVED');

    if (!req.approverId.trim() || !AUTHORIZED_APPROVER_ROLES.has(req.approverRole)) {
      throw new Error(`Unauthorized approver '${req.approverId}' with role '${req.approverRole}'.`);
    }
    if (!req.approvalReason.trim()) {
      throw new Error('Approval reason is required.');
    }
    const evidenceErrors = validateEvidence(current.evidence);
    if (evidenceErrors.length > 0) {
      throw new Error(`Incomplete approval evidence: ${evidenceErrors.join(' ')}`);
    }

    const approved: BaselineGovernanceRecord = Object.freeze({
      ...current,
      status: 'APPROVED',
      auditTrail: Object.freeze([
        ...current.auditTrail,
        Object.freeze({
          auditId: `audit-${current.baselineId}-approved`,
          baselineId: current.baselineId,
          baselineVersion: current.baselineVersion,
          previousBaselineId: current.previousBaselineId,
          action: 'APPROVED',
          approverId: req.approverId,
          approverRole: req.approverRole as ApproverRole,
          timestampIso: req.timestampIso,
          reason: req.approvalReason,
          evidenceRefs: [
            current.evidence.evaluationResultsRef,
            current.evidence.repeatedRunVariabilityRef,
          ],
          experimentIds: [current.evidence.experimentManifestId],
          commitSha: current.evidence.applicationCommit,
          exceptionsAndLimitations: [...current.evidence.knownLimitations],
        }),
      ]),
    });
    this.store.set(current.baselineId, approved);
    return approved;
  }

  public rejectBaseline(params: {
    baselineId: string;
    approverId: string;
    approverRole: string;
    rejectionReason: string;
    timestampIso: string;
  }): BaselineGovernanceRecord {
    const current = this.getRequired(params.baselineId);
    this.assertTransition(current.status, 'REJECTED');
    if (!params.approverId.trim() || !AUTHORIZED_APPROVER_ROLES.has(params.approverRole)) {
      throw new Error(`Unauthorized rejector role '${params.approverRole}'.`);
    }
    if (!params.rejectionReason.trim()) {
      throw new Error('Rejection reason is required.');
    }

    const rejected: BaselineGovernanceRecord = Object.freeze({
      ...current,
      status: 'REJECTED',
      auditTrail: Object.freeze([
        ...current.auditTrail,
        Object.freeze({
          auditId: `audit-${current.baselineId}-rejected`,
          baselineId: current.baselineId,
          baselineVersion: current.baselineVersion,
          previousBaselineId: current.previousBaselineId,
          action: 'REJECTED',
          approverId: params.approverId,
          approverRole: params.approverRole as ApproverRole,
          timestampIso: params.timestampIso,
          reason: params.rejectionReason,
          evidenceRefs: [current.evidence.evaluationResultsRef],
          experimentIds: [current.evidence.experimentManifestId],
          commitSha: current.evidence.applicationCommit,
          exceptionsAndLimitations: [...current.evidence.knownLimitations],
        }),
      ]),
    });
    this.store.set(current.baselineId, rejected);
    return rejected;
  }

  public replaceBaseline(req: ReplaceBaselineRequest): {
    previousBaseline: BaselineGovernanceRecord;
    newBaseline: BaselineGovernanceRecord;
  } {
    const prev = this.getRequired(req.previousBaselineId);
    this.assertTransition(prev.status, 'SUPERSEDED');

    if (!req.replacementReason.trim()) {
      throw new Error('Replacement reason is required.');
    }
    if (this.store.has(req.newBaselineId)) {
      throw new Error(`Baseline '${req.newBaselineId}' already exists.`);
    }

    this.createDraft({
      baselineId: req.newBaselineId,
      baselineVersion: req.newBaselineVersion,
      authorId: req.approverId,
      timestampIso: req.timestampIso,
      evidence: req.evidence,
      previousBaselineId: prev.baselineId,
    });
    this.submitForApproval({
      baselineId: req.newBaselineId,
      authorId: req.approverId,
      timestampIso: req.timestampIso,
    });
    const approvedNew = this.approveBaseline({
      baselineId: req.newBaselineId,
      approverId: req.approverId,
      approverRole: req.approverRole,
      approvalReason: req.approvalReason,
      timestampIso: req.timestampIso,
    });

    const newWithMetadata: BaselineGovernanceRecord = Object.freeze({
      ...approvedNew,
      replacementReason: req.replacementReason,
      changedDimensions: Object.freeze([...req.changedDimensions]),
      acceptedRegressions: Object.freeze([...(req.acceptedRegressions ?? [])]),
    });
    this.store.set(newWithMetadata.baselineId, newWithMetadata);

    const supersededPrev: BaselineGovernanceRecord = Object.freeze({
      ...prev,
      status: 'SUPERSEDED',
      supersededByBaselineId: newWithMetadata.baselineId,
      auditTrail: Object.freeze([
        ...prev.auditTrail,
        Object.freeze({
          auditId: `audit-${prev.baselineId}-superseded`,
          baselineId: prev.baselineId,
          baselineVersion: prev.baselineVersion,
          previousBaselineId: prev.previousBaselineId,
          action: 'SUPERSEDED',
          approverId: req.approverId,
          approverRole: req.approverRole as ApproverRole,
          timestampIso: req.timestampIso,
          reason: `Superseded by ${newWithMetadata.baselineId}: ${req.replacementReason}`,
          evidenceRefs: [req.evidence.evaluationResultsRef],
          experimentIds: [req.evidence.experimentManifestId],
          commitSha: req.evidence.applicationCommit,
          exceptionsAndLimitations: [...(req.acceptedRegressions ?? [])],
        }),
      ]),
    });
    this.store.set(prev.baselineId, supersededPrev);

    return { previousBaseline: supersededPrev, newBaseline: newWithMetadata };
  }

  public linkEmergencyException(params: {
    baselineId: string;
    override: GateOverrideRecord;
    nowIso: string;
  }): BaselineGovernanceRecord {
    const current = this.getRequired(params.baselineId);
    const ov = params.override;
    const nowMs = Date.parse(params.nowIso);
    const expMs = Date.parse(ov.expiresAtIso);
    const createdMs = Date.parse(ov.createdAtIso);

    if (!ov.gateId || ov.gateId === '*' || ov.gateId.toUpperCase() === 'ALL') {
      throw new Error('Wildcard emergency exceptions are forbidden.');
    }
    if (!ov.authorizedApprover.trim() || !ov.reason.trim() || !ov.auditRef.trim()) {
      throw new Error('Emergency exception requires approver, reason, and auditRef.');
    }
    if (Number.isNaN(nowMs) || Number.isNaN(expMs) || Number.isNaN(createdMs) || expMs <= nowMs) {
      throw new Error('Emergency exception is expired or has invalid timestamps.');
    }
    if (expMs - createdMs > 7 * 24 * 60 * 60 * 1000) {
      throw new Error('Emergency exception cannot exceed 7 days.');
    }

    const updated: BaselineGovernanceRecord = Object.freeze({
      ...current,
      auditTrail: Object.freeze([
        ...current.auditTrail,
        Object.freeze({
          auditId: `audit-${current.baselineId}-exc-${ov.overrideId}`,
          baselineId: current.baselineId,
          baselineVersion: current.baselineVersion,
          previousBaselineId: current.previousBaselineId,
          action: 'EXCEPTION_LINKED',
          approverId: ov.authorizedApprover,
          approverRole: 'SECURITY_OWNER',
          timestampIso: params.nowIso,
          reason: `Gate '${ov.gateId}': ${ov.reason}`,
          evidenceRefs: [ov.auditRef],
          experimentIds: [current.evidence.experimentManifestId],
          commitSha: ov.commitSha,
          exceptionsAndLimitations: [`Temporary exception expires ${ov.expiresAtIso}`],
        }),
      ]),
    });
    this.store.set(current.baselineId, updated);
    return updated;
  }

  public assessRebaselineRequirement(
    input: RebaselineChangeAssessmentInput,
  ): RebaselineChangeAssessmentResult {
    const changeCategories: string[] = [];
    const reasons: string[] = [];

    if (
      input.previousDatasetVersion !== input.nextDatasetVersion ||
      input.previousDatasetFingerprint !== input.nextDatasetFingerprint
    ) {
      changeCategories.push('DATASET_CHANGE');
      reasons.push(
        `Dataset changed (${input.previousDatasetVersion} -> ${input.nextDatasetVersion}).`,
      );
    }
    if (input.groundTruthCorrected) {
      changeCategories.push('GROUND_TRUTH_CORRECTION');
      reasons.push('Canonical ground truth was corrected.');
    }
    if (input.scenariosAdded) {
      changeCategories.push('SCENARIO_ADDITION');
      reasons.push('New evaluation scenarios were added.');
    }

    const evalKeys = new Set([
      ...Object.keys(input.previousEvaluatorVersions),
      ...Object.keys(input.nextEvaluatorVersions),
    ]);
    for (const k of evalKeys) {
      if (input.previousEvaluatorVersions[k] !== input.nextEvaluatorVersions[k]) {
        changeCategories.push('EVALUATOR_CHANGE');
        reasons.push(
          `Evaluator '${k}' version changed (${input.previousEvaluatorVersions[k] ?? 'NONE'} -> ${input.nextEvaluatorVersions[k] ?? 'REMOVED'}).`,
        );
      }
    }

    if (input.previousModelDigest !== input.nextModelDigest) {
      changeCategories.push('MODEL_CHANGE');
      reasons.push('Model digest changed.');
    }
    if (input.intentionalBehaviorChange) {
      changeCategories.push('INTENTIONAL_BEHAVIOR_CHANGE');
      reasons.push('Intentional application behavior change declared.');
    }

    return {
      requiresNewBaseline: changeCategories.length > 0,
      changeCategories: [...new Set(changeCategories)],
      reasons,
    };
  }

  public getBaseline(baselineId: string): BaselineGovernanceRecord | undefined {
    return this.store.get(baselineId);
  }

  private getRequired(baselineId: string): BaselineGovernanceRecord {
    const rec = this.store.get(baselineId);
    if (!rec) {
      throw new Error(`Baseline '${baselineId}' not found.`);
    }
    return rec;
  }

  private assertTransition(from: BaselineLifecycleStatus, to: BaselineLifecycleStatus): void {
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new Error(`Invalid baseline lifecycle transition: ${from} -> ${to}.`);
    }
  }
}
