import * as fs from 'fs';
import * as path from 'path';
import { Injectable, Optional } from '@nestjs/common';
import {
  DatasetPromotionResult,
  HumanCaseReviewDecision,
  IDatasetReviewRepositoryPort,
} from '@kinergy-platform/core';

interface PersistedReviewStore {
  reviews: HumanCaseReviewDecision[];
  promotions: DatasetPromotionResult[];
}

function sanitizeSegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Filesystem-backed repository for auditable human dataset reviews and promotions,
 * strictly partitioned by (datasetId, tenantId).
 */
@Injectable()
export class FilesystemDatasetReviewRepository implements IDatasetReviewRepositoryPort {
  private readonly baseDir: string;

  constructor(@Optional() baseDir?: string) {
    const localReviews = path.resolve(__dirname, 'results/reviews');
    const workspaceReviews = path.resolve(
      process.cwd(),
      'apps/api/src/ai/evaluation/results/reviews',
    );
    this.baseDir =
      baseDir ??
      (fs.existsSync(path.resolve(__dirname, 'datasets')) ? localReviews : workspaceReviews);
  }

  private getStorePath(datasetId: string, tenantId: string): string {
    return path.join(
      this.baseDir,
      `${sanitizeSegment(datasetId)}__${sanitizeSegment(tenantId)}.json`,
    );
  }

  private readStore(datasetId: string, tenantId: string): PersistedReviewStore {
    const filePath = this.getStorePath(datasetId, tenantId);
    if (!fs.existsSync(filePath)) {
      return { reviews: [], promotions: [] };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedReviewStore>;
    return {
      reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
      promotions: Array.isArray(parsed.promotions) ? parsed.promotions : [],
    };
  }

  private writeStore(datasetId: string, tenantId: string, store: PersistedReviewStore): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const filePath = this.getStorePath(datasetId, tenantId);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  public async listReviews(params: {
    readonly datasetId: string;
    readonly tenantId: string;
    readonly caseId?: string;
  }): Promise<readonly HumanCaseReviewDecision[]> {
    const store = this.readStore(params.datasetId, params.tenantId);
    const filtered = store.reviews.filter(
      (r) =>
        r.datasetId === params.datasetId &&
        r.tenantId === params.tenantId &&
        (!params.caseId || r.caseId === params.caseId),
    );
    return filtered;
  }

  public async appendReview(review: HumanCaseReviewDecision): Promise<void> {
    const store = this.readStore(review.datasetId, review.tenantId);
    store.reviews.push(review);
    this.writeStore(review.datasetId, review.tenantId, store);
  }

  public async markPriorReviewsSuperseded(params: {
    readonly datasetId: string;
    readonly datasetVersion: string;
    readonly caseId: string;
    readonly tenantId: string;
    readonly reason: string;
    readonly exceptReviewId?: string;
  }): Promise<void> {
    const store = this.readStore(params.datasetId, params.tenantId);
    let changed = false;
    store.reviews = store.reviews.map((r) => {
      if (
        r.datasetId === params.datasetId &&
        r.datasetVersion === params.datasetVersion &&
        r.caseId === params.caseId &&
        r.tenantId === params.tenantId &&
        !r.superseded &&
        r.reviewId !== params.exceptReviewId
      ) {
        changed = true;
        return {
          ...r,
          superseded: true,
          supersededReason: params.reason,
        };
      }
      return r;
    });
    if (changed) {
      this.writeStore(params.datasetId, params.tenantId, store);
    }
  }

  public async getPromotedVersion(params: {
    readonly datasetId: string;
    readonly tenantId: string;
  }): Promise<DatasetPromotionResult | null> {
    const store = this.readStore(params.datasetId, params.tenantId);
    const matches = store.promotions.filter(
      (p) => p.datasetId === params.datasetId && p.tenantId === params.tenantId,
    );
    return matches.length > 0 ? (matches[matches.length - 1] ?? null) : null;
  }

  public async recordPromotion(promotion: DatasetPromotionResult): Promise<void> {
    const store = this.readStore(promotion.datasetId, promotion.tenantId);
    store.promotions.push(promotion);
    this.writeStore(promotion.datasetId, promotion.tenantId, store);
  }
}
