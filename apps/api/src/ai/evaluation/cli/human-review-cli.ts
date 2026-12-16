import * as readline from 'readline';
import {
  DATASET_HUMAN_REVIEW_RUBRIC_V1,
  DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
  DatasetApprovalReadiness,
  HumanCaseReviewDecision,
  HumanReviewDecisionType,
} from '@kinergy-platform/core';
import { CaseInspectionView } from '../dataset-review.service';
import { PreflightReport } from './human-review-preflight';

export interface CliHttpResponse<T> {
  readonly status: number;
  readonly ok: boolean;
  readonly data: T;
  readonly errorMessage?: string;
}

export interface ReviewCliApiClient {
  login(email: string, password: string): Promise<{ accessToken: string }>;
  getReadiness(
    datasetId: string,
    token: string,
  ): Promise<CliHttpResponse<DatasetApprovalReadiness>>;
  getCase(
    datasetId: string,
    caseId: string,
    token: string,
  ): Promise<CliHttpResponse<CaseInspectionView>>;
  submitReview(
    datasetId: string,
    caseId: string,
    token: string,
    payload: {
      datasetVersion: string;
      decision: HumanReviewDecisionType;
      rubricVersion: string;
      criterionAssessments: Array<{ criterionId: string; passed: boolean; notes?: string }>;
      comments: string;
    },
  ): Promise<CliHttpResponse<HumanCaseReviewDecision>>;
}

export class FetchReviewCliApiClient implements ReviewCliApiClient {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(urlPath: string, init: RequestInit): Promise<CliHttpResponse<T>> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${urlPath}`, init);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { message: text };
    }
    const errMsg =
      !res.ok && typeof parsed === 'object' && parsed !== null && 'message' in parsed
        ? String((parsed as { message: unknown }).message)
        : !res.ok
          ? `HTTP ${res.status}`
          : undefined;
    return {
      status: res.status,
      ok: res.ok,
      data: parsed as T,
      errorMessage: errMsg,
    };
  }

  public async login(email: string, password: string): Promise<{ accessToken: string }> {
    const res = await this.request<{ accessToken?: string }>('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok || !res.data.accessToken) {
      throw new Error(
        `Authentication failed (${res.status}): ${res.errorMessage ?? 'Invalid credentials'}`,
      );
    }
    return { accessToken: res.data.accessToken };
  }

  public async getReadiness(
    datasetId: string,
    token: string,
  ): Promise<CliHttpResponse<DatasetApprovalReadiness>> {
    return this.request<DatasetApprovalReadiness>(
      `/api/v1/ai/evaluation/datasets/${encodeURIComponent(datasetId)}/readiness`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  }

  public async getCase(
    datasetId: string,
    caseId: string,
    token: string,
  ): Promise<CliHttpResponse<CaseInspectionView>> {
    return this.request<CaseInspectionView>(
      `/api/v1/ai/evaluation/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  }

  public async submitReview(
    datasetId: string,
    caseId: string,
    token: string,
    payload: {
      datasetVersion: string;
      decision: HumanReviewDecisionType;
      rubricVersion: string;
      criterionAssessments: Array<{ criterionId: string; passed: boolean; notes?: string }>;
      comments: string;
    },
  ): Promise<CliHttpResponse<HumanCaseReviewDecision>> {
    return this.request<HumanCaseReviewDecision>(
      `/api/v1/ai/evaluation/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}/reviews`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      },
    );
  }
}

export interface ReviewCliRunOptions {
  readonly datasetId?: string;
  readonly token?: string;
  readonly batchNumber?: number;
  readonly preflightReport?: PreflightReport;
}

export interface ReviewCliSummary {
  readonly submittedCount: number;
  readonly skippedCount: number;
  readonly quitEarly: boolean;
  readonly finalReadiness: DatasetApprovalReadiness;
}

export async function runHumanReviewCli(params: {
  readonly client: ReviewCliApiClient;
  readonly ask: (question: string) => Promise<string>;
  readonly log: (line: string) => void;
  readonly options?: ReviewCliRunOptions;
}): Promise<ReviewCliSummary> {
  const datasetId = params.options?.datasetId ?? 'kynergy-eval-v1';
  let token = params.options?.token?.trim();

  if (!token) {
    const email = (await params.ask('Reviewer email: ')).trim();
    const password = (await params.ask('Reviewer password: ')).trim();
    if (!email || !password) {
      throw new Error('Authentication required: provide KYN_REVIEWER_TOKEN or email/password.');
    }
    const auth = await params.client.login(email, password);
    token = auth.accessToken;
  }

  const initialRes = await params.client.getReadiness(datasetId, token);
  if (!initialRes.ok) {
    throw new Error(
      `Failed to load dataset readiness (${initialRes.status}): ${initialRes.errorMessage ?? 'Unauthorized or unavailable'}`,
    );
  }

  const readiness = initialRes.data;
  const preflightByCase = new Map(
    (params.options?.preflightReport?.cases ?? []).map((c) => [c.caseId, c]),
  );

  // Resume support: only review cases in PENDING_REVIEW or SUPERSEDED (never re-submit already-reviewed)
  const allCases = readiness.caseStatuses;
  const startIdx = params.options?.batchNumber ? (params.options.batchNumber - 1) * 10 : 0;
  const endIdx = params.options?.batchNumber ? startIdx + 10 : allCases.length;
  const targetSlice = allCases.slice(startIdx, endIdx);
  const pendingInSlice = targetSlice.filter(
    (c) => c.state === 'PENDING_REVIEW' || c.state === 'SUPERSEDED',
  );

  params.log(
    `\n=== Dataset '${datasetId}' v${readiness.datasetVersion} | Total: ${readiness.totalCases} | Approved: ${readiness.approvedCount} | Pending: ${readiness.pendingCount} ===`,
  );
  if (params.options?.batchNumber) {
    params.log(
      `Batch ${params.options.batchNumber}: ${pendingInSlice.length}/${targetSlice.length} pending cases to review (skipping already-reviewed cases).`,
    );
  }

  let submittedCount = 0;
  let skippedCount = 0;
  let quitEarly = false;

  for (const item of pendingInSlice) {
    const caseRes = await params.client.getCase(datasetId, item.caseId, token);
    if (!caseRes.ok) {
      throw new Error(
        `Failed to fetch case '${item.caseId}' (${caseRes.status}): ${caseRes.errorMessage ?? 'Error'}`,
      );
    }

    const view = caseRes.data;
    const preflight = preflightByCase.get(item.caseId);
    const answerGt = view.answerCriteria?.['generationGroundTruth'] as
      { referenceSummary?: string; evaluationCriteria?: string[] } | undefined;

    params.log('\n------------------------------------------------------------');
    params.log(
      `Case: ${view.caseId} | State: ${view.reviewState} | Version: ${view.datasetVersion}`,
    );
    params.log(`Query: ${String(view.caseData['query'] ?? '')}`);
    params.log(`Expected Answer: ${answerGt?.referenceSummary ?? '(none)'}`);
    params.log(`Criteria: ${(answerGt?.evaluationCriteria ?? []).join(' | ')}`);
    if (preflight) {
      params.log(
        `[Technical Preflight Summary] Status: ${preflight.technicalValidationStatus} | Issues: ${preflight.issues.length > 0 ? preflight.issues.join(', ') : 'None'}`,
      );
    }

    let decision: HumanReviewDecisionType | 'SKIP' | 'QUIT' | null = null;
    while (!decision) {
      const rawChoice = (
        await params.ask('Decision ([A]pprove / [R]eject / [N]eeds Revision / [S]kip / [Q]uit): ')
      )
        .trim()
        .toUpperCase();
      if (rawChoice === 'A' || rawChoice === 'APPROVED') decision = 'APPROVED';
      else if (rawChoice === 'R' || rawChoice === 'REJECTED') decision = 'REJECTED';
      else if (rawChoice === 'N' || rawChoice === 'NEEDS_REVISION') decision = 'NEEDS_REVISION';
      else if (rawChoice === 'S' || rawChoice === 'SKIP') decision = 'SKIP';
      else if (rawChoice === 'Q' || rawChoice === 'QUIT') decision = 'QUIT';
      else params.log('Invalid choice. Enter A, R, N, S, or Q.');
    }

    if (decision === 'QUIT') {
      quitEarly = true;
      break;
    }
    if (decision === 'SKIP') {
      skippedCount++;
      continue;
    }

    let comments = (await params.ask('Reviewer comments: ')).trim();
    while (decision !== 'APPROVED' && !comments) {
      params.log(`Explanation is required for '${decision}'.`);
      comments = (await params.ask('Reviewer comments: ')).trim();
    }
    if (!comments) {
      comments = 'Approved by authenticated human reviewer.';
    }

    const mandatoryCriteria = DATASET_HUMAN_REVIEW_RUBRIC_V1.filter((c) => c.mandatory).map(
      (c) => ({
        criterionId: c.criterionId,
        passed: decision === 'APPROVED',
        notes: decision === 'APPROVED' ? 'Verified by human reviewer.' : comments,
      }),
    );

    const submitRes = await params.client.submitReview(datasetId, item.caseId, token, {
      datasetVersion: view.datasetVersion,
      decision,
      rubricVersion: DATASET_HUMAN_REVIEW_RUBRIC_VERSION,
      criterionAssessments: mandatoryCriteria,
      comments,
    });

    if (!submitRes.ok) {
      throw new Error(
        `Review submission failed for '${item.caseId}' (${submitRes.status}): ${submitRes.errorMessage ?? 'Error'}`,
      );
    }

    // Confirm persistence via backend readback
    const verifyRes = await params.client.getCase(datasetId, item.caseId, token);
    if (!verifyRes.ok || !verifyRes.data.activeReview) {
      throw new Error(`Persistence verification failed for '${item.caseId}'.`);
    }
    params.log(
      `Persisted review '${verifyRes.data.activeReview.reviewId}' (${verifyRes.data.reviewState}) by '${verifyRes.data.activeReview.reviewerId}'.`,
    );
    submittedCount++;
  }

  const finalRes = await params.client.getReadiness(datasetId, token);
  if (!finalRes.ok) {
    throw new Error(
      `Failed to fetch final readiness (${finalRes.status}): ${finalRes.errorMessage ?? 'Error'}`,
    );
  }
  const fr = finalRes.data;
  const persistedReviews =
    fr.approvedCount + fr.rejectedCount + fr.needsRevisionCount + fr.needsClarificationCount;

  params.log('\n=== Backend Readiness Summary ===');
  params.log(`Total cases: ${fr.totalCases}`);
  params.log(`Persisted active reviews: ${persistedReviews}`);
  params.log(`Approved cases: ${fr.approvedCount}`);
  params.log(`Rejected cases: ${fr.rejectedCount}`);
  params.log(`Needs revision: ${fr.needsRevisionCount}`);
  params.log(`Remaining unreviewed: ${fr.pendingCount}`);
  params.log(`Eligible for 1.0.0 promotion: ${fr.eligibleForPromotion}`);

  return {
    submittedCount,
    skippedCount,
    quitEarly,
    finalReadiness: fr,
  };
}

/* istanbul ignore next */
if (require.main === module) {
  const args = process.argv.slice(2);
  const batchIdx = args.indexOf('--batch');
  const batchNumber = batchIdx >= 0 ? Number(args[batchIdx + 1]) : undefined;
  const tokenIdx = args.indexOf('--token');
  const token = tokenIdx >= 0 ? args[tokenIdx + 1] : process.env['KYN_REVIEWER_TOKEN'];
  const baseUrl = process.env['KYN_API_BASE_URL'] ?? 'http://localhost:3000';

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));

  runHumanReviewCli({
    client: new FetchReviewCliApiClient(baseUrl),
    ask,
    log: (line) => process.stdout.write(`${line}\n`),
    options: { datasetId: 'kynergy-eval-v1', token, batchNumber },
  })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    })
    .finally(() => rl.close());
}
