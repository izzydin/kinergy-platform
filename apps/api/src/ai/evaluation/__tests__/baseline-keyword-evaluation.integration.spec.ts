import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  IQueryEmbeddingUseCase,
  RetrievalAuthContext,
  RetrievalEvaluationAdapter,
  RetrievalOnlyEvaluationOrchestrator,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaIndexGenerationRepository,
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
  PrismaSemanticRetrievalRepository,
} from '@kinergy-platform/core/server';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
  MarkdownRetrievalQualityReportGenerator,
} from '../filesystem-evaluation-store';

describe('AI-12.3.8: Live PostgreSQL KEYWORD Baseline Evaluation (tenant-kinergy-main)', () => {
  const dbUrl =
    process.env.DATABASE_URL ??
    'postgresql://kinergy_user:kinergy_secure_pass@localhost:5433/kinergy_dev';
  let prisma: PrismaClient;
  let isDbAvailable = false;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      await prisma.$queryRaw`SELECT 1`;
      isDbAvailable = true;
    } catch {
      isDbAvailable = false;
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('executes KEYWORD baseline on dev slice against live SecureSemanticSearchService without mutating DB', async () => {
    if (!isDbAvailable) {
      return;
    }

    const trackedArtifactPath = path.resolve(
      __dirname,
      '../results/baseline-keyword-dev-v1-draft.json',
    );
    const trackedBeforeHash = fs.existsSync(trackedArtifactPath)
      ? crypto.createHash('sha256').update(fs.readFileSync(trackedArtifactPath)).digest('hex')
      : null;

    const tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-kw-eval-'));
    const runId = 'baseline-keyword-dev-v1-draft';
    const resultsRepo = new FilesystemEvaluationResultsRepository(tmpResultsDir);

    try {
      const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
      const semanticRepo = new PrismaSemanticRetrievalRepository(prisma);
      const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);
      const genRepo = new PrismaIndexGenerationRepository(prisma);
      const securityPolicy = new RetrievalSecurityPolicyService(docRepo);

      const guardEmbeddingUseCase: IQueryEmbeddingUseCase = {
        generateQueryEmbedding: async () => {
          throw new Error('Ollama embedding must NOT be called in KEYWORD mode');
        },
      };

      const searchService = new SecureSemanticSearchService(
        guardEmbeddingUseCase,
        semanticRepo,
        genRepo,
        securityPolicy,
        undefined,
        undefined,
        lexicalRepo,
      );

      const orchestrator = new RetrievalOnlyEvaluationOrchestrator(
        new FilesystemEvaluationDatasetLoader(path.resolve(__dirname, '../datasets')),
        new RetrievalEvaluationAdapter(searchService),
        resultsRepo,
        new MarkdownRetrievalQualityReportGenerator(),
      );

      const authContext: RetrievalAuthContext = {
        tenantId: 'tenant-kinergy-main',
        userId: 'eval-baseline-runner',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      };

      const res = await orchestrator.executeRetrievalOnlyRun(
        {
          runId,
          mode: 'RETRIEVAL_ONLY',
          datasetId: 'kynergy-eval-v1',
          config: { searchMode: 'KEYWORD', topK: 5, allowDraftCases: true },
        },
        {
          authContext,
          partition: 'dev',
          kValues: [5],
          concurrency: 1,
          expectedTotalCases: 100,
          expectedCategoryCounts: APPROVED_CATEGORY_DISTRIBUTION,
        },
      );

      expect(res.report.status).toBe('COMPLETED');
      expect(res.report.summary.totalCases).toBe(60);
      expect(res.report.summary.errorCases).toBe(0);
      expect(res.persistedLocation).toBeDefined();
      expect(res.persistedLocation!.startsWith(tmpResultsDir)).toBe(true);
      expect(fs.existsSync(res.persistedLocation!)).toBe(true);

      const persisted = await resultsRepo.findRunReportById(runId);
      expect(persisted).not.toBeNull();
      expect(persisted?.runId).toBe(runId);
      expect(persisted?.summary.totalCases).toBe(60);

      if (trackedBeforeHash !== null) {
        const trackedAfterHash = crypto
          .createHash('sha256')
          .update(fs.readFileSync(trackedArtifactPath))
          .digest('hex');
        expect(trackedAfterHash).toBe(trackedBeforeHash);
      }

      // Emit structured summary to test stdout for audit report capture
      console.log(
        JSON.stringify({
          status: res.report.status,
          durationMs: Math.round(res.report.totalDurationMs),
          summary: res.report.summary,
          counts: res.diagnostics.overall.counts,
          docMacro: res.diagnostics.overall.documentMacro.map((m) => ({
            id: m.metricId,
            mean: m.mean,
            computed: m.computedCount,
            na: m.notApplicableCount,
          })),
          chunkMacro: res.diagnostics.overall.chunkMacro.map((m) => ({
            id: m.metricId,
            mean: m.mean,
            computed: m.computedCount,
            na: m.notApplicableCount,
          })),
          byCategory: Object.fromEntries(
            Object.entries(res.diagnostics.breakdowns.byCategory).map(([k, v]) => [
              k,
              {
                counts: v.counts,
                docNdcg5: v.documentMacro.find((m) => m.metricId === 'doc_ndcg_at_5')?.mean ?? null,
                chunkNdcg5:
                  v.chunkMacro.find((m) => m.metricId === 'chunk_ndcg_at_5')?.mean ?? null,
              },
            ]),
          ),
          byLanguage: Object.fromEntries(
            Object.entries(res.diagnostics.breakdowns.byLanguage).map(([k, v]) => [
              k,
              {
                counts: v.counts,
                docNdcg5: v.documentMacro.find((m) => m.metricId === 'doc_ndcg_at_5')?.mean ?? null,
                chunkNdcg5:
                  v.chunkMacro.find((m) => m.metricId === 'chunk_ndcg_at_5')?.mean ?? null,
              },
            ]),
          ),
          zeroRelChunks: res.diagnostics.diagnostics.zeroRelevantChunkCases.length,
          zeroRelDocs: res.diagnostics.diagnostics.zeroRelevantDocumentCases.length,
          duplicates: res.diagnostics.diagnostics.duplicateRetrievalCases.length,
        }),
      );
    } finally {
      fs.rmSync(tmpResultsDir, { recursive: true, force: true });
    }
  });
});
