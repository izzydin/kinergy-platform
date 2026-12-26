import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  APPROVED_CATEGORY_DISTRIBUTION,
  ControlledContextFixture,
  GenerationEvaluationAdapter,
  GenerationOnlyEvaluationOrchestrator,
  ILLMProviderPort,
  LlmJudgeAdapter,
  VisibilityScope,
} from '@kinergy-platform/core';
import { CitationValidatorService } from '../../services/rag/citation-validator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import {
  FilesystemEvaluationDatasetLoader,
  FilesystemEvaluationResultsRepository,
  MarkdownRetrievalQualityReportGenerator,
} from '../filesystem-evaluation-store';

describe('AI-12.4.9: Controlled-Context Generation Baseline Integration', () => {
  const trackedArtifactPath = path.resolve(
    __dirname,
    '../results/baseline-generation-controlled-dev-v1-draft.json',
  );
  let tmpResultsDir: string;

  beforeEach(() => {
    tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-gen-eval-'));
  });

  afterEach(() => {
    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
  });

  it('executes GENERATION_ONLY baseline on dev subset using real RAGContextBuilderService, GroundedGenerationService, and CitationValidatorService without mutating tracked baseline', async () => {
    const trackedBeforeHash = fs.existsSync(trackedArtifactPath)
      ? crypto.createHash('sha256').update(fs.readFileSync(trackedArtifactPath)).digest('hex')
      : null;
    const runId = 'baseline-generation-controlled-dev-v1-draft';
    const resultsRepo = new FilesystemEvaluationResultsRepository(tmpResultsDir);

    const controlledLlm: ILLMProviderPort = {
      generateText: async (prompt) => {
        if (prompt.includes('KYN-EVAL-UNA-001') || prompt.includes('Wi-Fi')) {
          return {
            text: JSON.stringify({
              answer:
                'No se dispone de información verificada en la base autorizada sobre contraseñas de Wi-Fi ni teléfonos personales.',
              grounded: false,
              citedChunkIds: [],
              abstentionReason: 'OUT_OF_DOMAIN',
              confidence: 'high',
            }),
            promptTokens: 160,
            completionTokens: 28,
            modelIdentifier: 'controlled-qwen3-4b-sim',
            finishReason: 'stop',
          };
        }
        return {
          text: JSON.stringify({
            answer:
              'El Plan Mensual Básico tiene vigencia de 30 días continuos ($35.000 CLP) y la matrícula inicial es $15.000 CLP [S1].',
            grounded: true,
            citedChunkIds: ['S1'],
            abstentionReason: null,
            confidence: 'high',
          }),
          promptTokens: 210,
          completionTokens: 36,
          modelIdentifier: 'controlled-qwen3-4b-sim',
          finishReason: 'stop',
        };
      },
      generateStream: async function* () {
        yield '';
      },
      getModelIdentifier: () => 'controlled-qwen3-4b-sim',
      checkHealth: async () => ({
        isHealthy: true,
        model: 'controlled-qwen3-4b-sim',
        latencyMs: 1,
      }),
    };

    const controlledJudgeLlm: ILLMProviderPort = {
      generateText: async (prompt) => {
        const isUna = prompt.includes('KYN-EVAL-UNA-001');
        const isRel = prompt.includes('<dimension>answer_relevance</dimension>');
        return {
          text: JSON.stringify({
            caseId: isUna ? 'KYN-EVAL-UNA-001' : 'KYN-EVAL-POL-001',
            dimension: isRel ? 'answer_relevance' : 'faithfulness',
            score: 3,
            explanation: isUna
              ? 'Appropriate abstention without fabrication.'
              : 'Claims directly supported by supplied context.',
            evaluatedClaimRefs: [],
            supportingContextRefs: isUna ? [] : ['a04fe5b8-ebae-5823-b389-cd61c3a777b0'],
            contradictingContextRefs: [],
            uncertain: false,
            insufficientEvidence: isUna,
          }),
          promptTokens: 190,
          completionTokens: 42,
          modelIdentifier: 'controlled-judge-sim',
          finishReason: 'stop',
        };
      },
      generateStream: async function* () {
        yield '';
      },
      getModelIdentifier: () => 'controlled-judge-sim',
      checkHealth: async () => ({
        isHealthy: true,
        model: 'controlled-judge-sim',
        latencyMs: 1,
      }),
    };

    const genAdapter = new GenerationEvaluationAdapter(
      new RAGContextBuilderService(),
      new GroundedGenerationService(controlledLlm),
      new CitationValidatorService(),
      'controlled-double',
    );
    const judgeAdapter = new LlmJudgeAdapter(controlledJudgeLlm, {
      judgeProvider: 'controlled-double',
      judgeModel: 'controlled-judge-sim',
      temperature: 0.0,
      maxTokens: 512,
      timeoutMs: 10000,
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
          maxTokens: 256,
          allowDraftCases: true,
          enableJudge: true,
        },
      },
      {
        authContext: {
          tenantId: 'tenant-kinergy-main',
          userId: 'eval-gen-baseline',
          roles: ['ADMIN'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        partition: 'dev',
        controlledContextsByCaseId: controlledContexts,
        generationModel: 'controlled-qwen3-4b-sim',
        judgeDimensions: ['faithfulness', 'answer_relevance'],
        expectedTotalCases: 100,
        expectedCategoryCounts: APPROVED_CATEGORY_DISTRIBUTION,
      },
    );

    expect(res.report.status).toBe('COMPLETED');
    expect(res.report.summary.totalCases).toBe(2);
    expect(res.report.summary.passedCases).toBe(2);
    expect(res.persistedLocation).toBeDefined();
    expect(res.persistedLocation!.startsWith(tmpResultsDir)).toBe(true);
    expect(fs.existsSync(res.persistedLocation!)).toBe(true);

    const persisted = await resultsRepo.findRunReportById(runId);
    expect(persisted).not.toBeNull();
    expect(persisted?.runId).toBe(runId);
    expect(persisted?.mode).toBe('GENERATION_ONLY');
    expect(persisted?.summary.passedCases).toBe(2);

    if (trackedBeforeHash !== null) {
      const trackedAfterHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(trackedArtifactPath))
        .digest('hex');
      expect(trackedAfterHash).toBe(trackedBeforeHash);
    }
  });

  it('refuses to overwrite an existing isolated runId and surfaces invalid-path write errors', async () => {
    const resultsRepo = new FilesystemEvaluationResultsRepository(tmpResultsDir);
    const minimalReport = {
      runId: 'immutable-run-check',
      mode: 'GENERATION_ONLY',
      status: 'COMPLETED',
      startedAt: '2026-12-26T00:00:00.000Z',
      completedAt: '2026-12-26T00:00:01.000Z',
      totalDurationMs: 1000,
    } as never;

    await resultsRepo.saveRunReport(minimalReport);
    await expect(resultsRepo.saveRunReport(minimalReport)).rejects.toThrow(/already exists/i);

    const fileBlockingDir = path.join(tmpResultsDir, 'not-a-directory');
    fs.writeFileSync(fileBlockingDir, 'blocking-file', 'utf8');
    const invalidRepo = new FilesystemEvaluationResultsRepository(fileBlockingDir);
    await expect(invalidRepo.saveRunReport(minimalReport)).rejects.toThrow();
  });
});
