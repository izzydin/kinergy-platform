import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  ISemanticSearchUseCase,
  RetrievalAuthContext,
  RetrievalCriteria,
  RetrievalOnlyEvaluationOrchestrator,
  RetrievalProvenance,
  RetrievalQuery,
  RetrievalResult,
  RetrievalEvaluationAdapter,
  RetrievedChunk,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
  MarkdownRetrievalQualityReportGenerator,
} from '../filesystem-evaluation-store';

describe('AI-12.3.5: Retrieval-Only Orchestration Integration (Controlled Retrieval)', () => {
  const datasetsRoot = path.resolve(__dirname, '../datasets');
  let tmpResultsDir: string;

  beforeEach(() => {
    tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-eval-results-'));
  });

  afterEach(() => {
    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
  });

  it('executes retrieval-only evaluation against kynergy-eval-v1 dev slice and persists immutable report', async () => {
    const loader = new FilesystemEvaluationDatasetLoader(datasetsRoot);
    const repo = new FilesystemEvaluationResultsRepository(tmpResultsDir);
    const reporter = new MarkdownRetrievalQualityReportGenerator();

    const controlledUseCase: ISemanticSearchUseCase = {
      execute: async (cmd) => {
        const chunk = RetrievedChunk.create({
          id: 'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
          chunkId: 'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
          documentId: '4a148dd4-15c0-4757-80b1-e2573c0cd58b',
          documentVersionId: 'f94ba9ca-da71-4a5d-865d-5455f70873df',
          indexGenerationId: '887654f3-3cd8-46aa-af2e-5900f84011ab',
          content: 'Plan Mensual Básico $35.000 CLP / mes',
          tokenCount: 15,
          similarity: 0.89,
          distance: 0.11,
          provenance: RetrievalProvenance.create({
            documentTitle: 'Políticas de Membresía del Gimnasio',
            documentVersionNumber: 1,
            originalFileName: '02-gym-membership-policies.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            chunkSequence: 2,
            language: 'es',
          }),
        });
        return RetrievalResult.create({
          query: RetrievalQuery.create({
            query: cmd.query,
            criteria: RetrievalCriteria.create({
              tenantId: cmd.authContext.tenantId,
              allowedVisibilityScopes: [...cmd.authContext.allowedVisibilityScopes],
            }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: '887654f3-3cd8-46aa-af2e-5900f84011ab',
          executionDurationMs: 12,
        });
      },
    };

    const authContext: RetrievalAuthContext = {
      tenantId: 'tenant-kinergy-main',
      userId: 'eval-harness-01',
      roles: ['ADMIN'],
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    };

    const orchestrator = new RetrievalOnlyEvaluationOrchestrator(
      loader,
      new RetrievalEvaluationAdapter(controlledUseCase),
      repo,
      reporter,
    );

    const result = await orchestrator.executeRetrievalOnlyRun(
      {
        runId: 'int-run-001',
        mode: 'RETRIEVAL_ONLY',
        datasetId: 'kynergy-eval-v1',
        config: { searchMode: 'HYBRID', topK: 5, allowDraftCases: true },
      },
      {
        authContext,
        partition: 'dev',
        kValues: [5],
        maxCases: 5,
        concurrency: 2,
        expectedTotalCases: 100,
        expectedCategoryCounts: APPROVED_CATEGORY_DISTRIBUTION,
      },
    );

    expect(result.report.status).toBe('COMPLETED');
    expect(result.report.summary.totalCases).toBe(5);
    expect(result.persistedLocation).toBeDefined();
    expect(fs.existsSync(result.persistedLocation!)).toBe(true);
    expect(result.markdownReport).toContain('# Retrieval Evaluation Report — int-run-001');

    // Immutability check: saving same runId again must fail
    await expect(repo.saveRunReport(result.report)).rejects.toThrow(/already exists/);
  });
});
