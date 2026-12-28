import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  GenerationEvaluationAdapter,
  ILLMProviderPort,
  ISemanticSearchUseCase,
  LlmJudgeAdapter,
  RetrievalCriteria,
  RetrievalProvenance,
  RetrievalQuery,
  RetrievalResult,
  RetrievedChunk,
} from '@kinergy-platform/core';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { ExperimentManifestService } from '../experiment-manifest.service';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
} from '../filesystem-evaluation-store';
import {
  LiveRagEvaluationAdapter,
  queryOllamaRuntimeMetadata,
} from '../live-rag-evaluation.adapter';
import { ReproducibleExperimentRunner } from '../reproducible-experiment.runner';

function createControlledSearch(failQuerySubstring?: string): ISemanticSearchUseCase {
  return {
    execute: async (cmd) => {
      if (failQuerySubstring && cmd.query.includes(failQuerySubstring)) {
        throw new Error('Simulated pgvector retrieval timeout');
      }
      const chunk = RetrievedChunk.create({
        id: 'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
        chunkId: 'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
        documentId: '4a148dd4-15c0-4757-80b1-e2573c0cd58b',
        documentVersionId: 'f94ba9ca-da71-4a5d-865d-5455f70873df',
        indexGenerationId: '887654f3-3cd8-46aa-af2e-5900f84011ab',
        content: 'Plan Mensual Básico $35.000 CLP / mes. Matrícula inicial: $15.000 CLP.',
        tokenCount: 15,
        similarity: 0.91,
        distance: 0.09,
        provenance: RetrievalProvenance.create({
          documentTitle: 'Políticas de Membresía del Gimnasio',
          documentVersionNumber: 1,
          originalFileName: '02-gym-membership-policies.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          chunkSequence: 1,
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
        executionDurationMs: 5,
      });
    },
  };
}

function createDoubleLlm(): ILLMProviderPort {
  return {
    getModelIdentifier: () => 'qwen3:4b',
    checkHealth: async () => ({
      isHealthy: true,
      model: 'qwen3:4b',
      latencyMs: 1,
    }),
    generateText: async (prompt: string) => {
      const isJudge =
        prompt.includes('faithfulness') ||
        prompt.includes('answer_relevance') ||
        prompt.includes('EVALUATION_CRITERIA');
      if (isJudge) {
        return {
          text: JSON.stringify({ score: 3, reasoning: 'Supported by context.' }),
          promptTokens: 50,
          completionTokens: 20,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        };
      }
      return {
        text: JSON.stringify({
          answer: 'El Plan Mensual Básico cuesta $35.000 CLP al mes [S1].',
          grounded: true,
          citedChunkIds: ['a04fe5b8-ebae-5823-b389-cd61c3a777b0'],
        }),
        promptTokens: 100,
        completionTokens: 20,
        modelIdentifier: 'qwen3:4b',
        finishReason: 'stop',
      };
    },
    generateStream: async function* () {
      yield '';
    },
  };
}

describe('AI-15.16.2 — LiveRagEvaluationAdapter (Unit & Experimentation Integration)', () => {
  const datasetsRoot = path.resolve(__dirname, '../datasets');
  let tmpResultsDir: string;

  beforeEach(() => {
    tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-rag-adapter-'));
  });

  afterEach(() => {
    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
  });

  it('executes all 100 kynergy-eval-v1 cases through canonical RetrievalOnly & GenerationOnly orchestrators', async () => {
    const loader = new FilesystemEvaluationDatasetLoader(datasetsRoot);
    const repo = new FilesystemEvaluationResultsRepository(tmpResultsDir);
    const llm = createDoubleLlm();
    const genAdapter = new GenerationEvaluationAdapter(
      new RAGContextBuilderService(),
      new GroundedGenerationService(llm),
      new CitationValidatorService(),
      'ollama',
    );
    const judge = new LlmJudgeAdapter(llm, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      temperature: 0,
      maxTokens: 256,
      timeoutMs: 5000,
      maxRetries: 0,
    });

    const adapter = new LiveRagEvaluationAdapter(
      loader,
      createControlledSearch(),
      genAdapter,
      repo,
      judge,
    );

    const res = await adapter.executeLiveRagEvaluation('live-rag-100', {
      partition: 'all',
      allowDraftCases: true,
      expectedTotalCases: 100,
      generationModel: 'qwen3:4b',
      embeddingModel: 'bge-m3:latest',
    });

    expect(res.retrievalResult.report.summary.totalCases).toBe(100);
    expect(res.generationResult.report.summary.totalCases).toBe(100);
    expect(res.combinedReport.summary.totalCases).toBe(100);
    expect(res.combinedReport.mode).toBe('END_TO_END');
    expect(res.combinedReport.reproducibility.datasetContentHash).toBe(
      'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
    );
  }, 20_000);

  it('preserves per-case retrieval errors and marks combined report PARTIAL', async () => {
    const loader = new FilesystemEvaluationDatasetLoader(datasetsRoot);
    const bundle = await loader.loadBundle('kynergy-eval-v1');
    const firstQuery = bundle.cases.cases[0]!.query;

    const repo = new FilesystemEvaluationResultsRepository(tmpResultsDir);
    const llm = createDoubleLlm();
    const adapter = new LiveRagEvaluationAdapter(
      loader,
      createControlledSearch(firstQuery.slice(0, 12)),
      new GenerationEvaluationAdapter(
        new RAGContextBuilderService(),
        new GroundedGenerationService(llm),
        new CitationValidatorService(),
        'ollama',
      ),
      repo,
    );

    const res = await adapter.executeLiveRagEvaluation('live-rag-err', {
      partition: 'dev',
      allowDraftCases: true,
      maxCases: 2,
      expectedTotalCases: 100,
      enableJudge: false,
    });

    expect(res.combinedReport.summary.totalCases).toBe(2);
    expect(res.combinedReport.summary.errorCases).toBeGreaterThanOrEqual(1);
    expect(['PARTIAL_COMPLETED', 'FAILED']).toContain(res.combinedReport.status);
  });

  it('integrates with ReproducibleExperimentRunner for repeated runs', async () => {
    const loader = new FilesystemEvaluationDatasetLoader(datasetsRoot);
    const repo = new FilesystemEvaluationResultsRepository(tmpResultsDir);
    const llm = createDoubleLlm();
    const adapter = new LiveRagEvaluationAdapter(
      loader,
      createControlledSearch(),
      new GenerationEvaluationAdapter(
        new RAGContextBuilderService(),
        new GroundedGenerationService(llm),
        new CitationValidatorService(),
        'ollama',
      ),
      repo,
    );

    const manifest = new ExperimentManifestService().buildManifest({
      experimentId: 'exp-live-rag-001',
      experimentName: 'Live RAG Test',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3',
      aiConfig: { chatTemperature: 0, retrievalDefaultTopK: 5 },
      promptVersion: '1.0.0',
      evaluatorVersions: { retrieval: '1.0.0' },
    });

    const runner = new ReproducibleExperimentRunner(
      adapter.toExperimentWorkloadAdapter({
        partition: 'dev',
        allowDraftCases: true,
        maxCases: 2,
        enableJudge: false,
      }),
    );

    const record = await runner.runFromManifest({
      manifest,
      workload: 'RAG_ONLY',
      repetitions: 2,
    });

    expect(record.repetitions).toHaveLength(2);
    expect(record.repetitions[0]?.ragReport?.summary.totalCases).toBe(2);
    expect(record.repetitions[1]?.ragReport?.summary.totalCases).toBe(2);
  });

  it('queries Ollama runtime metadata cleanly when reachable and handles unreachable gracefully', async () => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') {
        res.end(
          JSON.stringify({
            models: [
              { name: 'qwen3:4b', digest: 'sha256:qwen-digest' },
              { name: 'bge-m3:latest', digest: 'sha256:bge-digest' },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/version') {
        res.end(JSON.stringify({ version: '0.5.7' }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    try {
      const meta = await queryOllamaRuntimeMetadata({
        ollamaBaseUrl: `http://127.0.0.1:${addr.port}`,
        chatModel: 'qwen3:4b',
        embeddingModel: 'bge-m3:latest',
      });
      expect(meta.reachable).toBe(true);
      expect(meta.ollamaVersion).toBe('0.5.7');
      expect(meta.chatModelDigest).toBe('sha256:qwen-digest');
      expect(meta.embeddingModelDigest).toBe('sha256:bge-digest');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const down = await queryOllamaRuntimeMetadata({
      ollamaBaseUrl: 'http://127.0.0.1:1',
      chatModel: 'qwen3:4b',
      embeddingModel: 'bge-m3:latest',
      timeoutMs: 200,
    });
    expect(down.reachable).toBe(false);
    expect(down.chatModelDigest).toBeUndefined();
  });
});

// Keep reference to APPROVED_CATEGORY_DISTRIBUTION used in 100-case validation
void APPROVED_CATEGORY_DISTRIBUTION;
