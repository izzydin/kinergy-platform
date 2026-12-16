import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import {
  computeCaseContentHash,
  CriterionAssessmentRecord,
  DATASET_HUMAN_REVIEW_RUBRIC_V1,
  DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
  evaluateDatasetApprovalReadiness,
  HumanCaseReviewDecision,
  promoteDatasetVersion,
  validateCaseReviewSubmission,
} from '@kinergy-platform/core';
import { AuthenticatedUserPayload } from '../../../platform/identity/decorators/current-user.decorator';
import { AiDatasetReviewController } from '../../controllers/ai-dataset-review.controller';
import { FilesystemDatasetReviewRepository } from '../dataset-review.repository';
import { DatasetReviewService } from '../dataset-review.service';

function makePassingCriteria(): CriterionAssessmentRecord[] {
  return DATASET_HUMAN_REVIEW_RUBRIC_V1.filter((c) => c.mandatory).map((c) => ({
    criterionId: c.criterionId,
    passed: true,
    notes: 'Verified against source.',
  }));
}

function makeAuthUser(overrides?: Partial<AuthenticatedUserPayload>): AuthenticatedUserPayload {
  return {
    userId: 'reviewer-human-1',
    tenantId: 'tenant-kinergy-main',
    email: 'reviewer@kinergy.test',
    role: 'ADMIN',
    permissions: ['ai.conversations.audit'],
    ...overrides,
  } as AuthenticatedUserPayload;
}

describe('AI-12.4-DATA-02: Human Calibration Review Workflow & Governance', () => {
  let tmpRoot: string;
  let tmpDatasetsDir: string;
  let reviewRepo: FilesystemDatasetReviewRepository;
  let service: DatasetReviewService;
  let controller: AiDatasetReviewController;
  const sourceDatasetsDir = path.resolve(__dirname, '../datasets');

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-review-test-'));
    tmpDatasetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-review-ds-'));
    const targetDsDir = path.join(tmpDatasetsDir, 'kynergy-eval-v1');
    fs.mkdirSync(targetDsDir, { recursive: true });
    for (const f of fs.readdirSync(path.join(sourceDatasetsDir, 'kynergy-eval-v1'))) {
      fs.copyFileSync(
        path.join(sourceDatasetsDir, 'kynergy-eval-v1', f),
        path.join(targetDsDir, f),
      );
    }
    const manifestPath = path.join(targetDsDir, 'dataset-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      version: string;
      immutable: boolean;
      releaseStatus: string;
    };
    manifest.version = '1.0.0-draft.1';
    manifest.immutable = false;
    manifest.releaseStatus = 'draft_pending_human_review';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    reviewRepo = new FilesystemDatasetReviewRepository(tmpRoot);
    service = new DatasetReviewService(reviewRepo, tmpDatasetsDir);
    controller = new AiDatasetReviewController(service);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpDatasetsDir, { recursive: true, force: true });
  });

  it('starts kynergy-eval-v1 at 0/100 approved and 100/100 pending human review', async () => {
    const readiness = await controller.getReadiness('kynergy-eval-v1', makeAuthUser());
    expect(readiness.totalCases).toBe(100);
    expect(readiness.requiredApprovedCases).toBe(100);
    expect(readiness.approvedCount).toBe(0);
    expect(readiness.pendingCount).toBe(100);
    expect(readiness.eligibleForPromotion).toBe(false);
  });

  it('inspects a single case with question, ground truth, rubric, and review history', async () => {
    const view = await controller.inspectCase(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-001',
      makeAuthUser(),
    );
    expect(view.caseId).toBe('KYN-EVAL-POL-001');
    expect(view.datasetVersion).toBe('1.0.0-draft.1');
    expect(view.reviewState).toBe('PENDING_REVIEW');
    expect(view.rubricVersion).toBe(DATASET_HUMAN_REVIEW_RUBRIC_VERSION);
    expect(view.rubric).toHaveLength(9);
    expect(view.answerCriteria).not.toBeNull();
    expect(view.relevanceAssessment).not.toBeNull();
  });

  it('records valid human approval, rejection, and revision decisions without counting non-approved toward approvedCount', async () => {
    const reviewer = makeAuthUser({ userId: 'dr-elena-silva' });

    const approved = await controller.submitReview(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-001',
      {
        datasetVersion: '1.0.0-draft.1',
        decision: 'APPROVED',
        rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
        criterionAssessments: makePassingCriteria(),
        comments: 'Verified against KYN-DOC-DEMO-02.',
      },
      reviewer,
    );
    expect(approved.reviewerId).toBe('dr-elena-silva');
    expect(approved.decision).toBe('APPROVED');

    await controller.submitReview(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-002',
      {
        datasetVersion: '1.0.0-draft.1',
        decision: 'REJECTED',
        rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
        criterionAssessments: makePassingCriteria(),
        comments: 'Price mismatch found in source.',
      },
      reviewer,
    );

    await controller.submitReview(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-003',
      {
        datasetVersion: '1.0.0-draft.1',
        decision: 'NEEDS_REVISION',
        rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
        criterionAssessments: makePassingCriteria(),
        comments: 'Clarify cancellation window.',
      },
      reviewer,
    );

    const readiness = await controller.getReadiness('kynergy-eval-v1', reviewer);
    expect(readiness.approvedCount).toBe(1);
    expect(readiness.rejectedCount).toBe(1);
    expect(readiness.needsRevisionCount).toBe(1);
    expect(readiness.pendingCount).toBe(97);
    expect(readiness.eligibleForPromotion).toBe(false);
  });

  it('rejects unauthenticated access, reviewer spoofing, automated actors, missing criteria, version mismatch, and duplicates', async () => {
    const reviewer = makeAuthUser();

    await expect(service.getReadiness('kynergy-eval-v1', undefined)).rejects.toThrow(
      UnauthorizedException,
    );

    await expect(
      controller.submitReview(
        'kynergy-eval-v1',
        'KYN-EVAL-POL-001',
        {
          datasetVersion: '1.0.0-draft.1',
          decision: 'APPROVED',
          rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
          criterionAssessments: makePassingCriteria(),
          comments: 'Spoof attempt',
          reviewerId: 'fake-admin',
        },
        reviewer,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.submitReview(
        'kynergy-eval-v1',
        'KYN-EVAL-POL-001',
        {
          datasetVersion: '1.0.0-draft.1',
          decision: 'APPROVED',
          rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
          criterionAssessments: makePassingCriteria(),
          comments: 'Bot attempt',
        },
        makeAuthUser({ userId: 'ai_relevance_assessor' }),
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.submitReview(
        'kynergy-eval-v1',
        'KYN-EVAL-POL-001',
        {
          datasetVersion: '1.0.0-draft.1',
          decision: 'APPROVED',
          rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
          criterionAssessments: [],
          comments: 'Missing criteria',
        },
        reviewer,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.submitReview(
        'kynergy-eval-v1',
        'KYN-EVAL-POL-001',
        {
          datasetVersion: '1.0.0',
          decision: 'APPROVED',
          rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
          criterionAssessments: makePassingCriteria(),
          comments: 'Wrong version',
        },
        reviewer,
      ),
    ).rejects.toThrow(BadRequestException);

    await controller.submitReview(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-001',
      {
        datasetVersion: '1.0.0-draft.1',
        decision: 'APPROVED',
        rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
        criterionAssessments: makePassingCriteria(),
        comments: 'First approval',
      },
      reviewer,
    );

    await expect(
      controller.submitReview(
        'kynergy-eval-v1',
        'KYN-EVAL-POL-001',
        {
          datasetVersion: '1.0.0-draft.1',
          decision: 'APPROVED',
          rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
          criterionAssessments: makePassingCriteria(),
          comments: 'Duplicate approval',
        },
        reviewer,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('enforces tenant isolation across review repositories', async () => {
    await controller.submitReview(
      'kynergy-eval-v1',
      'KYN-EVAL-POL-001',
      {
        datasetVersion: '1.0.0-draft.1',
        decision: 'APPROVED',
        rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
        criterionAssessments: makePassingCriteria(),
        comments: 'Tenant A review',
      },
      makeAuthUser({ tenantId: 'tenant-a', userId: 'human-a' }),
    );

    const tenantBReadiness = await controller.getReadiness(
      'kynergy-eval-v1',
      makeAuthUser({ tenantId: 'tenant-b', userId: 'human-b' }),
    );
    expect(tenantBReadiness.approvedCount).toBe(0);
    expect(tenantBReadiness.pendingCount).toBe(100);
  });

  it('rejects promotion with pending/rejected cases, invalidates approval on case edit, and enforces immutable promoted version', async () => {
    await expect(
      controller.promoteDataset('kynergy-eval-v1', { targetVersion: '1.0.0' }, makeAuthUser()),
    ).rejects.toThrow(ConflictException);

    // Pure domain verification of 100/100 promotion, case-change invalidation, audit history & immutability
    const hashes = new Map<string, string>();
    const reviews: HumanCaseReviewDecision[] = [];
    for (let i = 1; i <= 100; i++) {
      const caseId = `CASE-${i}`;
      const hash = computeCaseContentHash({ caseId, query: `Q${i}` });
      hashes.set(caseId, hash);
      reviews.push(
        validateCaseReviewSubmission(
          {
            reviewId: `rev-${i}`,
            datasetId: 'kynergy-eval-v1',
            datasetVersion: '1.0.0-draft.1',
            caseId,
            caseContentHash: hash,
            tenantId: 'tenant-kinergy-main',
            reviewerId: 'dr-elena-silva',
            reviewedAt: '2026-12-15T12:00:00Z',
            rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
            decision: 'APPROVED',
            criterionAssessments: makePassingCriteria(),
            comments: 'Approved',
          },
          [],
          '1.0.0-draft.1',
        ),
      );
    }

    // Mutate CASE-1 after approval -> prior approval is invalidated while audit history remains
    const mutatedHashes = new Map(hashes);
    mutatedHashes.set('CASE-1', computeCaseContentHash({ caseId: 'CASE-1', query: 'Q1-edited' }));
    const afterEdit = evaluateDatasetApprovalReadiness({
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0-draft.1',
      caseHashesById: mutatedHashes,
      reviews,
    });
    expect(afterEdit.approvedCount).toBe(99);
    expect(afterEdit.invalidatedByChangeCount).toBe(1);
    expect(afterEdit.eligibleForPromotion).toBe(false);
    expect(afterEdit.caseStatuses[0]?.historyCount).toBe(1);

    // Full 100/100 unmodified -> atomic promotion succeeds, and subsequent re-promotion fails
    const ready = evaluateDatasetApprovalReadiness({
      datasetId: 'kynergy-eval-v1',
      datasetVersion: '1.0.0-draft.1',
      caseHashesById: hashes,
      reviews,
    });
    expect(ready.approvedCount).toBe(100);
    expect(ready.eligibleForPromotion).toBe(true);

    const promoted = promoteDatasetVersion({
      datasetId: 'kynergy-eval-v1',
      sourceVersion: '1.0.0-draft.1',
      targetVersion: '1.0.0',
      currentImmutable: false,
      promotedBy: 'dr-elena-silva',
      tenantId: 'tenant-kinergy-main',
      promotedAt: '2026-12-15T12:05:00Z',
      readiness: ready,
    });
    expect(promoted.immutable).toBe(true);
    expect(promoted.approvedCount).toBe(100);

    expect(() =>
      promoteDatasetVersion({
        datasetId: 'kynergy-eval-v1',
        sourceVersion: '1.0.0',
        targetVersion: '1.0.1',
        currentImmutable: promoted.immutable,
        promotedBy: 'dr-elena-silva',
        tenantId: 'tenant-kinergy-main',
        promotedAt: '2026-12-15T12:06:00Z',
        readiness: ready,
      }),
    ).toThrow(/immutable/i);
  });
});
