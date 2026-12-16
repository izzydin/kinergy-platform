import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import {
  computeCaseContentHash,
  CriterionAssessmentRecord,
  DATASET_HUMAN_REVIEW_RUBRIC_V1,
  DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
  DATASET_REVIEW_REPOSITORY_PORT,
  DatasetApprovalReadiness,
  DatasetCaseReviewState,
  DatasetPromotionResult,
  evaluateDatasetApprovalReadiness,
  HumanCaseReviewDecision,
  HumanReviewDecisionType,
  IDatasetReviewRepositoryPort,
  promoteDatasetVersion,
  REQUIRED_DATASET_APPROVED_CASES,
  validateCaseReviewSubmission,
} from '@kinergy-platform/core';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';

interface RawDatasetManifest {
  readonly datasetId: string;
  readonly version: string;
  readonly immutable: boolean;
  readonly releaseStatus: string;
}

interface RawCaseRecord {
  readonly caseId: string;
  readonly [key: string]: unknown;
}

export interface CaseInspectionView {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly caseId: string;
  readonly caseContentHash: string;
  readonly caseData: RawCaseRecord;
  readonly answerCriteria: RawCaseRecord | null;
  readonly relevanceAssessment: RawCaseRecord | null;
  readonly reviewState: DatasetCaseReviewState;
  readonly activeReview: HumanCaseReviewDecision | null;
  readonly reviewHistory: readonly HumanCaseReviewDecision[];
  readonly rubricVersion: string;
  readonly rubric: typeof DATASET_HUMAN_REVIEW_RUBRIC_V1;
}

export interface SubmitReviewCommand {
  readonly datasetVersion: string;
  readonly decision: HumanReviewDecisionType;
  readonly rubricVersion: string;
  readonly criterionAssessments: readonly CriterionAssessmentRecord[];
  readonly comments: string;
  readonly correctionRefs?: readonly string[];
}

@Injectable()
export class DatasetReviewService {
  private readonly datasetsBaseDir: string;

  constructor(
    @Inject(DATASET_REVIEW_REPOSITORY_PORT)
    private readonly reviewRepo: IDatasetReviewRepositoryPort,
    @Optional()
    datasetsBaseDir?: string,
  ) {
    const localDatasets = path.resolve(__dirname, 'datasets');
    const workspaceDatasets = path.resolve(process.cwd(), 'apps/api/src/ai/evaluation/datasets');
    this.datasetsBaseDir =
      datasetsBaseDir ?? (fs.existsSync(localDatasets) ? localDatasets : workspaceDatasets);
  }

  private assertAuthUser(user?: AuthenticatedUserPayload): { userId: string; tenantId: string } {
    const userId = user?.userId?.trim();
    const tenantId = user?.tenantId?.trim();
    if (!userId || !tenantId) {
      throw new UnauthorizedException('Authenticated user identity and tenant context required.');
    }
    return { userId, tenantId };
  }

  private loadBundle(datasetId: string): {
    manifest: RawDatasetManifest;
    cases: readonly RawCaseRecord[];
    answersByCase: ReadonlyMap<string, RawCaseRecord>;
    assessmentsByCase: ReadonlyMap<string, RawCaseRecord>;
    caseHashesById: ReadonlyMap<string, string>;
  } {
    const dir = path.join(this.datasetsBaseDir, datasetId);
    if (!fs.existsSync(path.join(dir, 'dataset-manifest.json'))) {
      throw new NotFoundException(`Dataset '${datasetId}' not found.`);
    }

    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'dataset-manifest.json'), 'utf8'),
    ) as RawDatasetManifest;
    const casesRaw = JSON.parse(fs.readFileSync(path.join(dir, 'cases.json'), 'utf8')) as {
      cases?: RawCaseRecord[];
    };
    const answersRaw = JSON.parse(
      fs.readFileSync(path.join(dir, 'answer-criteria.json'), 'utf8'),
    ) as { answerCases?: RawCaseRecord[] };
    const assessmentsRaw = JSON.parse(
      fs.readFileSync(path.join(dir, 'relevance-judgments.json'), 'utf8'),
    ) as { caseAssessments?: RawCaseRecord[] };

    const cases = casesRaw.cases ?? [];
    const answersByCase = new Map((answersRaw.answerCases ?? []).map((a) => [a.caseId, a]));
    const assessmentsByCase = new Map(
      (assessmentsRaw.caseAssessments ?? []).map((a) => [a.caseId, a]),
    );
    const caseHashesById = new Map<string, string>();
    for (const c of cases) {
      const hash = computeCaseContentHash({
        caseData: c,
        answerCriteria: answersByCase.get(c.caseId) ?? null,
        relevanceAssessment: assessmentsByCase.get(c.caseId) ?? null,
      });
      caseHashesById.set(c.caseId, hash);
    }

    return { manifest, cases, answersByCase, assessmentsByCase, caseHashesById };
  }

  public async getReadiness(
    datasetId: string,
    user?: AuthenticatedUserPayload,
  ): Promise<DatasetApprovalReadiness> {
    const auth = this.assertAuthUser(user);
    const bundle = this.loadBundle(datasetId);
    const reviews = await this.reviewRepo.listReviews({
      datasetId,
      tenantId: auth.tenantId,
    });

    return evaluateDatasetApprovalReadiness({
      datasetId,
      datasetVersion: bundle.manifest.version,
      caseHashesById: bundle.caseHashesById,
      reviews,
      requiredApprovedCases: REQUIRED_DATASET_APPROVED_CASES,
    });
  }

  public async getCaseForReview(
    datasetId: string,
    caseId: string,
    user?: AuthenticatedUserPayload,
  ): Promise<CaseInspectionView> {
    const auth = this.assertAuthUser(user);
    const bundle = this.loadBundle(datasetId);
    const caseData = bundle.cases.find((c) => c.caseId === caseId);
    if (!caseData) {
      throw new NotFoundException(`Case '${caseId}' not found in dataset '${datasetId}'.`);
    }

    const history = await this.reviewRepo.listReviews({
      datasetId,
      tenantId: auth.tenantId,
      caseId,
    });
    const readiness = evaluateDatasetApprovalReadiness({
      datasetId,
      datasetVersion: bundle.manifest.version,
      caseHashesById: new Map([[caseId, bundle.caseHashesById.get(caseId)!]]),
      reviews: history,
      requiredApprovedCases: 1,
    });
    const statusSummary = readiness.caseStatuses[0];

    return {
      datasetId,
      datasetVersion: bundle.manifest.version,
      caseId,
      caseContentHash: bundle.caseHashesById.get(caseId)!,
      caseData,
      answerCriteria: bundle.answersByCase.get(caseId) ?? null,
      relevanceAssessment: bundle.assessmentsByCase.get(caseId) ?? null,
      reviewState: statusSummary?.state ?? 'PENDING_REVIEW',
      activeReview: statusSummary?.activeReview ?? null,
      reviewHistory: history,
      rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
      rubric: DATASET_HUMAN_REVIEW_RUBRIC_V1,
    };
  }

  public async submitReview(
    datasetId: string,
    caseId: string,
    command: SubmitReviewCommand,
    user?: AuthenticatedUserPayload,
  ): Promise<HumanCaseReviewDecision> {
    const auth = this.assertAuthUser(user);
    const bundle = this.loadBundle(datasetId);
    const promoted = await this.reviewRepo.getPromotedVersion({
      datasetId,
      tenantId: auth.tenantId,
    });
    if (bundle.manifest.immutable || promoted?.sourceVersion === bundle.manifest.version) {
      throw new ConflictException(
        `Dataset '${datasetId}' version '${bundle.manifest.version}' is immutable and cannot accept new reviews.`,
      );
    }

    const caseHash = bundle.caseHashesById.get(caseId);
    if (!caseHash) {
      throw new NotFoundException(`Case '${caseId}' not found in dataset '${datasetId}'.`);
    }

    const existing = await this.reviewRepo.listReviews({
      datasetId,
      tenantId: auth.tenantId,
      caseId,
    });

    const reviewId = `rev_${crypto.randomUUID()}`;
    let validated: HumanCaseReviewDecision;
    try {
      validated = validateCaseReviewSubmission(
        {
          reviewId,
          datasetId,
          datasetVersion: command.datasetVersion,
          caseId,
          caseContentHash: caseHash,
          tenantId: auth.tenantId,
          reviewerId: auth.userId,
          reviewedAt: new Date().toISOString(),
          rubricVersion: command.rubricVersion,
          decision: command.decision,
          criterionAssessments: command.criterionAssessments,
          comments: command.comments,
          correctionRefs: command.correctionRefs,
        },
        existing,
        bundle.manifest.version,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid review submission.';
      if (msg.includes('Duplicate review')) {
        throw new ConflictException(msg);
      }
      throw new BadRequestException(msg);
    }

    await this.reviewRepo.markPriorReviewsSuperseded({
      datasetId,
      datasetVersion: bundle.manifest.version,
      caseId,
      tenantId: auth.tenantId,
      reason: `Superseded by review '${validated.reviewId}' (${validated.decision}).`,
      exceptReviewId: validated.reviewId,
    });
    await this.reviewRepo.appendReview(validated);
    return validated;
  }

  public async promoteDataset(
    datasetId: string,
    targetVersion: string,
    user?: AuthenticatedUserPayload,
  ): Promise<DatasetPromotionResult> {
    const auth = this.assertAuthUser(user);
    const bundle = this.loadBundle(datasetId);
    const promoted = await this.reviewRepo.getPromotedVersion({
      datasetId,
      tenantId: auth.tenantId,
    });
    const isImmutable =
      bundle.manifest.immutable || promoted?.sourceVersion === bundle.manifest.version;

    const readiness = await this.getReadiness(datasetId, user);
    let result: DatasetPromotionResult;
    try {
      result = promoteDatasetVersion({
        datasetId,
        sourceVersion: bundle.manifest.version,
        targetVersion,
        currentImmutable: isImmutable,
        promotedBy: auth.userId,
        tenantId: auth.tenantId,
        promotedAt: new Date().toISOString(),
        readiness,
      });
    } catch (err: unknown) {
      throw new ConflictException(
        err instanceof Error ? err.message : 'Dataset promotion rejected.',
      );
    }

    await this.reviewRepo.recordPromotion(result);
    return result;
  }
}
