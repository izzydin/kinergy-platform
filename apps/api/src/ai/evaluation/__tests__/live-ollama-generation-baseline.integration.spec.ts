import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  ControlledContextFixture,
  GenerationEvaluationAdapter,
  GenerationOnlyEvaluationOrchestrator,
  LlmJudgeAdapter,
  VisibilityScope,
} from '@kinergy-platform/core';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
  MarkdownRetrievalQualityReportGenerator,
} from '../filesystem-evaluation-store';

const runLive = process.env['RUN_LIVE_OLLAMA_BASELINE'] === 'true';
const trackedResultsDir = path.resolve(__dirname, '../results');

function snapshotJsonHashes(dirPath: string): Record<string, string> {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const hashes: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const fullPath = path.join(dirPath, entry.name);
      hashes[entry.name] = crypto
        .createHash('sha256')
        .update(fs.readFileSync(fullPath))
        .digest('hex');
    }
  }
  return hashes;
}

describe('AI-12.4.9: Live Ollama Baseline Output Isolation Contract', () => {
  let tmpResultsDir: string;
  let otherRunDir: string;

  beforeEach(() => {
    tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-gen-iso-'));
    otherRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-gen-other-'));
  });

  afterEach(() => {
    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
    fs.rmSync(otherRunDir, { recursive: true, force: true });
  });

  it('isolates live baseline writes from tracked results and other runs while supporting repository read-back', async () => {
    const beforeHashes = snapshotJsonHashes(trackedResultsDir);
    const runId = 'baseline-generation-live-qwen3-dev-v1-0-0';
    const otherRepo = new FilesystemEvaluationResultsRepository(otherRunDir);
    const isolatedRepo = new FilesystemEvaluationResultsRepository(tmpResultsDir);

    const stubReport = (id: string) =>
      ({
        runId: id,
        mode: 'GENERATION_ONLY',
        status: 'COMPLETED',
        startedAt: '2026-12-26T00:00:00.000Z',
        completedAt: '2026-12-26T00:00:01.000Z',
        totalDurationMs: 1000,
        reproducibility: {
          datasetId: 'kynergy-eval-v1',
          datasetVersion: '1.0.0',
          datasetContentHash: 'stub-hash',
        },
        summary: { totalCases: 1, passedCases: 1, errorCases: 0 },
        metricSummaries: [],
        cases: [],
      }) as unknown as Parameters<FilesystemEvaluationResultsRepository['saveRunReport']>[0];

    const otherPath = await otherRepo.saveRunReport(stubReport(runId));
    const isolatedPath = await isolatedRepo.saveRunReport(stubReport(runId));

    expect(path.resolve(isolatedPath).startsWith(path.resolve(tmpResultsDir))).toBe(true);
    expect(fs.existsSync(isolatedPath)).toBe(true);
    expect(fs.existsSync(otherPath)).toBe(true);
    expect(() => JSON.parse(fs.readFileSync(isolatedPath, 'utf8'))).not.toThrow();

    const loaded = await isolatedRepo.findRunReportById(runId);
    expect(loaded).not.toBeNull();
    expect(loaded?.runId).toBe(runId);

    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
    expect(fs.existsSync(tmpResultsDir)).toBe(false);
    expect(fs.existsSync(otherPath)).toBe(true);
    expect(snapshotJsonHashes(trackedResultsDir)).toEqual(beforeHashes);
  });
});

(runLive ? describe : describe.skip)(
  'AI-12.4.9: Live Ollama Qwen3 Generation & Judge Baseline',
  () => {
    jest.setTimeout(120_000);
    let tmpResultsDir: string;

    beforeEach(() => {
      tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-gen-eval-'));
    });

    afterEach(() => {
      fs.rmSync(tmpResultsDir, { recursive: true, force: true });
    });

    it('executes GENERATION_ONLY baseline against live Ollama qwen3:4b and persists results', async () => {
      const beforeHashes = snapshotJsonHashes(trackedResultsDir);
      const runId = 'baseline-generation-live-qwen3-dev-v1-0-0';
      const resultsRepo = new FilesystemEvaluationResultsRepository(tmpResultsDir);

      const ollamaLlm = new OllamaLLMAdapter({
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        llmModel: 'qwen3:4b',
        timeoutMs: 60_000,
      });

      const health = await ollamaLlm.checkHealth();
      expect(health.isHealthy).toBe(true);

      const genAdapter = new GenerationEvaluationAdapter(
        new RAGContextBuilderService(),
        new GroundedGenerationService(ollamaLlm),
        new CitationValidatorService(),
        'ollama',
      );
      const judgeAdapter = new LlmJudgeAdapter(ollamaLlm, {
        judgeProvider: 'ollama',
        judgeModel: 'qwen3:4b',
        temperature: 0.0,
        maxTokens: 512,
        timeoutMs: 60_000,
        maxRetries: 1,
      });

      const orchestrator = new GenerationOnlyEvaluationOrchestrator(
        new FilesystemEvaluationDatasetLoader(path.resolve(__dirname, '../datasets')),
        genAdapter,
        resultsRepo,
        judgeAdapter,
        new MarkdownRetrievalQualityReportGenerator(),
      );

      const controlledContexts: Record<string, ControlledContextFixture> = {
        'KYN-EVAL-POL-001': {
          chunks: [
            {
              chunkKey: 'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
              documentKey: 'KYN-DOC-DEMO-02',
              documentTitle: 'Políticas de Membresía del Gimnasio',
              revisionNumber: 1,
              content:
                'Plan Mensual Básico | $35.000 CLP / mes | 30 días continuos. Matrícula inicial: $15.000 CLP.',
            },
          ],
        },
        'KYN-EVAL-UNA-001': { chunks: [] },
      };

      const res = await orchestrator.executeGenerationOnlyRun(
        {
          runId,
          mode: 'GENERATION_ONLY',
          datasetId: 'kynergy-eval-v1',
          selectedCaseIds: ['KYN-EVAL-POL-001', 'KYN-EVAL-UNA-001'],
          config: {
            temperature: 0.0,
            maxTokens: 512,
            allowDraftCases: false,
            enableJudge: true,
          },
        },
        {
          authContext: {
            tenantId: 'tenant-kinergy-main',
            userId: 'eval-gen-live-baseline',
            roles: ['ADMIN'],
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          },
          partition: 'dev',
          controlledContextsByCaseId: controlledContexts,
          generationModel: 'qwen3:4b',
          judgeDimensions: ['faithfulness', 'answer_relevance'],
          expectedTotalCases: 100,
          expectedCategoryCounts: APPROVED_CATEGORY_DISTRIBUTION,
        },
      );

      expect(res.report.status).toBe('COMPLETED');
      expect(res.report.summary.totalCases).toBe(2);
      expect(res.persistedLocation).toBeDefined();
      expect(path.resolve(res.persistedLocation!).startsWith(path.resolve(tmpResultsDir))).toBe(
        true,
      );
      expect(fs.existsSync(res.persistedLocation!)).toBe(true);
      expect(() => JSON.parse(fs.readFileSync(res.persistedLocation!, 'utf8'))).not.toThrow();

      const readBack = await resultsRepo.findRunReportById(runId);
      expect(readBack?.runId).toBe(runId);
      expect(readBack?.status).toBe('COMPLETED');
      expect(snapshotJsonHashes(trackedResultsDir)).toEqual(beforeHashes);
    });
  },
);
