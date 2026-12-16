import {
  DatasetPromotionResult,
  HumanCaseReviewDecision,
} from '../../domain/evaluation/dataset-review-workflow';

export const DATASET_REVIEW_REPOSITORY_PORT = Symbol('DATASET_REVIEW_REPOSITORY_PORT');

export interface IDatasetReviewRepositoryPort {
  listReviews(params: {
    readonly datasetId: string;
    readonly tenantId: string;
    readonly caseId?: string;
  }): Promise<readonly HumanCaseReviewDecision[]>;

  appendReview(review: HumanCaseReviewDecision): Promise<void>;

  markPriorReviewsSuperseded(params: {
    readonly datasetId: string;
    readonly datasetVersion: string;
    readonly caseId: string;
    readonly tenantId: string;
    readonly reason: string;
    readonly exceptReviewId?: string;
  }): Promise<void>;

  getPromotedVersion(params: {
    readonly datasetId: string;
    readonly tenantId: string;
  }): Promise<DatasetPromotionResult | null>;

  recordPromotion(promotion: DatasetPromotionResult): Promise<void>;
}
