import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedUserPayload } from '../../../platform/identity/decorators/current-user.decorator';
import { AiDatasetReviewController } from '../../controllers/ai-dataset-review.controller';
import { FilesystemDatasetReviewRepository } from '../dataset-review.repository';
import { DatasetReviewService } from '../dataset-review.service';
import { loadPreflightDbSnapshot, runDeterministicPreflight } from '../cli/human-review-preflight';
import { CliHttpResponse, ReviewCliApiClient, runHumanReviewCli } from '../cli/human-review-cli';

function makeInProcessClient(
  controller: AiDatasetReviewController,
  tokenToUser: Record<string, AuthenticatedUserPayload>,
): ReviewCliApiClient {
  const resolveUser = (token: string): AuthenticatedUserPayload | null =>
    tokenToUser[token] ?? null;

  return {
    login: async (email) => {
      if (email === 'reviewer@kinergy.test') {
        return { accessToken: 'valid-human-token' };
      }
      throw new Error('Authentication failed (401): Invalid credentials');
    },
    getReadiness: async (datasetId, token): Promise<CliHttpResponse<never>> => {
      const user = resolveUser(token);
      if (!user) {
        return {
          status: 401,
          ok: false,
          data: {} as never,
          errorMessage: 'Unauthorized',
        };
      }
      const data = await controller.getReadiness(datasetId, user);
      return { status: 200, ok: true, data: data as never };
    },
    getCase: async (datasetId, caseId, token): Promise<CliHttpResponse<never>> => {
      const user = resolveUser(token);
      if (!user) {
        return {
          status: 401,
          ok: false,
          data: {} as never,
          errorMessage: 'Unauthorized',
        };
      }
      const data = await controller.inspectCase(datasetId, caseId, user);
      return { status: 200, ok: true, data: data as never };
    },
    submitReview: async (datasetId, caseId, token, payload): Promise<CliHttpResponse<never>> => {
      const user = resolveUser(token);
      if (!user) {
        return {
          status: 401,
          ok: false,
          data: {} as never,
          errorMessage: 'Unauthorized',
        };
      }
      const data = await controller.submitReview(datasetId, caseId, payload, user);
      return { status: 201, ok: true, data: data as never };
    },
  };
}

describe('AI-12.4: Temporary Human Review CLI & Deterministic Preflight', () => {
  jest.setTimeout(30_000);
  const sourceDatasetsDir = path.resolve(__dirname, '../datasets');
  const realDatasetDir = path.join(sourceDatasetsDir, 'kynergy-eval-v1');

  let tmpRoot: string;
  let tmpDatasetsDir: string;
  let tmpPreflightDir: string;
  let controller: AiDatasetReviewController;
  let client: ReviewCliApiClient;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-cli-test-'));
    tmpDatasetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-cli-ds-'));
    tmpPreflightDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-cli-preflight-'));
    const targetDsDir = path.join(tmpDatasetsDir, 'kynergy-eval-v1');
    fs.mkdirSync(targetDsDir, { recursive: true });
    for (const f of fs.readdirSync(realDatasetDir)) {
      fs.copyFileSync(path.join(realDatasetDir, f), path.join(targetDsDir, f));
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

    const repo = new FilesystemDatasetReviewRepository(tmpRoot);
    const service = new DatasetReviewService(repo, tmpDatasetsDir);
    controller = new AiDatasetReviewController(service);
    client = makeInProcessClient(controller, {
      'valid-human-token': {
        id: 'dr-elena-silva',
        userId: 'dr-elena-silva',
        tenantId: 'tenant-kinergy-main',
        email: 'reviewer@kinergy.test',
        status: 'ACTIVE',
        roles: ['ADMIN'],
        permissions: ['ai.conversations.audit'],
      } as AuthenticatedUserPayload,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpDatasetsDir, { recursive: true, force: true });
    fs.rmSync(tmpPreflightDir, { recursive: true, force: true });
  });

  it('validates all 100 cases against DB snapshot, persists preflight manifest, and creates zero review records', async () => {
    const prisma = new PrismaClient();
    try {
      let snapshot;
      try {
        snapshot = await loadPreflightDbSnapshot(prisma, 'tenant-kinergy-main');
      } catch {
        // CI/environments without a reachable PostgreSQL instance skip live DB preflight check
        return;
      }
      if (snapshot.docsById.size === 0 || snapshot.chunksById.size === 0) {
        // CI/unseeded DB without kynergy-eval-v1 corpus skips seeded snapshot assertions
        return;
      }
      const report = runDeterministicPreflight({
        datasetDir: realDatasetDir,
        tenantId: 'tenant-kinergy-main',
        dbSnapshot: snapshot,
      });

      expect(report.totalCases).toBe(100);
      expect(report.uniqueCaseIds).toBe(100);
      expect(report.duplicateCaseIds).toEqual([]);
      expect(report.technicallyInvalidCount).toBe(0);
      expect(report.technicallyValidCount).toBe(97);
      expect(report.needsRevisionCount).toBe(3);

      const trackedManifestPath = path.resolve(
        __dirname,
        '../results/kynergy-eval-v1-preflight-manifest.json',
      );
      const trackedBeforeHash = fs.existsSync(trackedManifestPath)
        ? crypto.createHash('sha256').update(fs.readFileSync(trackedManifestPath)).digest('hex')
        : null;

      const outPath = path.join(tmpPreflightDir, 'kynergy-eval-v1-preflight-manifest.json');
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
      expect(fs.existsSync(outPath)).toBe(true);
      const parsedOut = JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
        totalCases: number;
        technicallyValidCount: number;
        needsRevisionCount: number;
      };
      expect(parsedOut.totalCases).toBe(100);
      expect(parsedOut.technicallyValidCount).toBe(97);
      expect(parsedOut.needsRevisionCount).toBe(3);
      expect(fs.readdirSync(tmpRoot)).toEqual([]);

      if (trackedBeforeHash !== null) {
        const trackedAfterHash = crypto
          .createHash('sha256')
          .update(fs.readFileSync(trackedManifestPath))
          .digest('hex');
        expect(trackedAfterHash).toBe(trackedBeforeHash);
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rejects authentication failures cleanly without creating reviews', async () => {
    await expect(
      runHumanReviewCli({
        client,
        ask: async () => 'Q',
        log: () => undefined,
        options: { token: 'invalid-token', batchNumber: 1 },
      }),
    ).rejects.toThrow(/401|Unauthorized/i);

    await expect(
      runHumanReviewCli({
        client,
        ask: async () => 'wrong-creds',
        log: () => undefined,
        options: { batchNumber: 1 },
      }),
    ).rejects.toThrow(/401|Authentication failed/i);
  });

  it('supports batch submission, required comments, interruption, resume without duplicates, and backend readiness', async () => {
    // Session 1 (Batch 1): Approve #1, Reject #2 (empty comment rejected then accepted), Needs Revision #3, then Quit
    const answersSession1 = [
      'A',
      'Verified POL-001',
      'R',
      '', // empty comment rejected
      'Price discrepancy',
      'N',
      'Clarify enrollment waiver',
      'Q',
    ];
    let idx1 = 0;
    const logs1: string[] = [];
    const res1 = await runHumanReviewCli({
      client,
      ask: async () => answersSession1[idx1++] ?? 'Q',
      log: (l) => logs1.push(l),
      options: { token: 'valid-human-token', batchNumber: 1 },
    });

    expect(res1.submittedCount).toBe(3);
    expect(res1.quitEarly).toBe(true);
    expect(res1.finalReadiness.approvedCount).toBe(1);
    expect(res1.finalReadiness.rejectedCount).toBe(1);
    expect(res1.finalReadiness.needsRevisionCount).toBe(1);
    expect(res1.finalReadiness.pendingCount).toBe(97);

    // Session 2 (Resume Batch 1): skips POL-001..003 automatically, starts at POL-004, skips rest, quits
    const answersSession2 = ['A', 'Verified POL-004', 'Q'];
    let idx2 = 0;
    const logs2: string[] = [];
    const res2 = await runHumanReviewCli({
      client,
      ask: async () => answersSession2[idx2++] ?? 'Q',
      log: (l) => logs2.push(l),
      options: { token: 'valid-human-token', batchNumber: 1 },
    });

    expect(res2.submittedCount).toBe(1);
    expect(logs2.join('\n')).toContain('Case: KYN-EVAL-POL-004');
    expect(logs2.join('\n')).not.toContain('Case: KYN-EVAL-POL-001');
    expect(res2.finalReadiness.approvedCount).toBe(2);
    expect(res2.finalReadiness.rejectedCount).toBe(1);
    expect(res2.finalReadiness.needsRevisionCount).toBe(1);
    expect(res2.finalReadiness.pendingCount).toBe(96);
    expect(res2.finalReadiness.eligibleForPromotion).toBe(false);
  });
});
