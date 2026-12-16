import * as fs from 'fs';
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

(runLive ? describe : describe.skip)(
  'AI-12.4.9: Live Ollama Qwen3 Generation & Judge Baseline',
  () => {
    jest.setTimeout(120_000);

    it('executes GENERATION_ONLY baseline against live Ollama qwen3:4b and persists results', async () => {
      const resultsDir = path.resolve(__dirname, '../results');
      const runId = 'baseline-generation-live-qwen3-dev-v1-0-0';
      const existing = path.join(resultsDir, `${runId}.json`);
      if (fs.existsSync(existing)) {
        fs.unlinkSync(existing);
      }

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
        new FilesystemEvaluationResultsRepository(resultsDir),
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
      expect(fs.existsSync(res.persistedLocation!)).toBe(true);
    });
  },
);
