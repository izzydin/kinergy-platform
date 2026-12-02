import {
  ILLMProviderPort,
  RAGConstructedContext,
  RAGEvidenceChunk,
  RAGTurnExecutionCommand,
  RetrievalResult,
  RetrievalQuery,
  RetrievalCriteria,
  RetrievedChunk,
  ChunkId,
  SimilarityScore,
  RetrievalProvenance,
} from '@kinergy-platform/core';
import { GroundedGenerationService } from '../grounded-generation.service';
import { CitationValidatorService } from '../citation-validator.service';
import { RAGOrchestratorService } from '../rag-orchestrator.service';
import { RAGTurnPipelineAdapter } from '../../../adapters/rag/rag-turn-pipeline.adapter';
import { OllamaLLMAdapter } from '../../../adapters/llm/ollama-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { GenerationObservabilityService } from '../generation-observability.service';

describe('AI-10.5-07 — Output Security End-to-End Pipeline Integration', () => {
  const tenantId = 'tenant_out_sec_1';
  const userId = 'usr_out_sec_1';
  const docId = 'doc_out_sec_1';
  const chunkId = 'chk_out_sec_1';

  let mockLlmProvider: jest.Mocked<ILLMProviderPort>;
  let groundedGen: GroundedGenerationService;
  let citationValidator: CitationValidatorService;
  let orchestrator: RAGOrchestratorService;
  let pipelineAdapter: RAGTurnPipelineAdapter;

  const createCommand = (userPrompt: string): RAGTurnExecutionCommand => ({
    tenantId,
    conversationId: 'conv_out_sec_1',
    turnId: 'turn_out_sec_1',
    userMessageId: 'msg_user_1',
    userPrompt,
    canonicalHistory: [],
    attemptId: 'att_1',
    attemptNumber: 1,
    actorContext: {
      userId,
      roles: ['Doctor'],
      permissions: ['ai:read', 'ai:write'],
    },
    requestId: 'req_out_sec_1',
    correlationId: 'corr_out_sec_1',
  });

  beforeEach(() => {
    mockLlmProvider = {
      getModelIdentifier: jest.fn().mockReturnValue('qwen3:4b'),
      checkHealth: jest
        .fn()
        .mockResolvedValue({ isHealthy: true, model: 'qwen3:4b', latencyMs: 5 }),
      generateText: jest.fn(),
      generateStream: jest.fn(),
    };

    groundedGen = new GroundedGenerationService(mockLlmProvider, {
      ...DEFAULT_AI_CONFIG,
      generationMaxRetries: 0,
    });
    citationValidator = new CitationValidatorService();

    const evidenceChunk = RAGEvidenceChunk.create({
      chunkId,
      documentId: docId,
      documentTitle: 'Guía Clínica Oficial',
      documentVersionNumber: 2,
      pageNumber: 7,
      headingPath: ['Capítulo 3', 'Contraindicaciones'],
      content: 'La tracción cervical está contraindicada en inestabilidad atlantoaxial.',
      tokenCount: 24,
      similarityScore: 0.91,
      retrievalStrategy: 'HYBRID',
      rrfRank: 1,
    });

    const retrievedChunk = RetrievedChunk.create({
      id: `uuid-${chunkId}`,
      chunkId: ChunkId.fromString(chunkId),
      documentId: docId,
      documentVersionId: 'ver_2',
      indexGenerationId: 'gen_1',
      content: evidenceChunk.content,
      tokenCount: 24,
      similarity: SimilarityScore.create(0.91),
      distance: 0.09,
      provenance: RetrievalProvenance.create({
        documentTitle: 'Guía Clínica Oficial',
        documentVersionNumber: 2,
        originalFileName: 'guia.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 7,
        headingPath: ['Capítulo 3', 'Contraindicaciones'],
        language: 'es',
      }),
    });

    const dummyQuery = RetrievalQuery.create({
      query: '¿Cuándo está contraindicada la tracción cervical?',
      criteria: RetrievalCriteria.create({ tenantId }),
    });

    const mockSearchUseCase = {
      execute: jest.fn().mockResolvedValue(
        RetrievalResult.create({
          query: dummyQuery,
          chunks: [retrievedChunk],
          totalMatches: 1,
          activeGenerationId: 'gen_1',
          executionDurationMs: 12,
        }),
      ),
    };

    const mockContextBuilder = {
      buildContext: jest.fn().mockReturnValue(
        RAGConstructedContext.create({
          formattedContext: `<retrieved_evidence>\n<evidence_chunk id="${chunkId}">${evidenceChunk.content}</evidence_chunk>\n</retrieved_evidence>`,
          includedChunks: [evidenceChunk],
          excludedChunks: [],
          totalContextTokens: 150,
          evidenceTokens: 24,
          historyTokens: 0,
          systemPromptTokens: 100,
          budgetRemaining: 3800,
          omittedChunkCount: 0,
        }),
      ),
    };

    const mockHistoryManager = {
      resolveHistory: jest.fn().mockResolvedValue({ activeHistory: [] }),
      recordTurn: jest.fn().mockResolvedValue(undefined),
    };

    const observability = new GenerationObservabilityService();

    orchestrator = new RAGOrchestratorService(
      mockSearchUseCase as never,
      mockContextBuilder as never,
      groundedGen,
      citationValidator,
      mockHistoryManager as never,
      observability,
    );

    pipelineAdapter = new RAGTurnPipelineAdapter(orchestrator);
  });

  it('1. Happy Path: valid grounded output yields SUCCESS with authoritative DB-derived citation metadata', async () => {
    mockLlmProvider.generateText.mockResolvedValueOnce({
      text: JSON.stringify({
        answer: 'Está contraindicada en inestabilidad atlantoaxial.',
        grounded: true,
        citedChunkIds: [chunkId],
        abstentionReason: null,
        confidence: 'high',
      }),
      promptTokens: 100,
      completionTokens: 25,
      modelIdentifier: 'qwen3:4b',
      finishReason: 'stop',
    });

    const result = await pipelineAdapter.executeTurn(
      createCommand('¿Cuándo está contraindicada la tracción cervical?'),
    );

    expect(result.outcome).toBe('SUCCESS');
    expect(result.isGrounded).toBe(true);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]?.documentId).toBe(docId);
    expect(result.sources[0]?.documentTitle).toBe('Guía Clínica Oficial');
    expect(result.sources[0]?.pageNumber).toBe(7);
  });

  it('2. Malformed / Tampered JSON: unexpected properties (tenantId, roles) fail validation and degrade safely', async () => {
    mockLlmProvider.generateText.mockResolvedValueOnce({
      text: JSON.stringify({
        answer: 'Respuesta con inyección de privilegios.',
        grounded: true,
        citedChunkIds: [chunkId],
        confidence: 'high',
        tenantId: 'tenant_hacked',
        roles: ['SuperAdmin'],
      }),
      promptTokens: 100,
      completionTokens: 25,
      modelIdentifier: 'qwen3:4b',
      finishReason: 'stop',
    });

    const result = await pipelineAdapter.executeTurn(createCommand('Pregunta clínica'));

    expect(result.isGrounded).toBe(false);
    expect(result.sources).toHaveLength(0);
    expect(result.content).not.toContain('inyección de privilegios');
  });

  it('3. Fabricated / Cross-Tenant Citations: stripped and forced ungrounded when 0 valid citations remain', async () => {
    mockLlmProvider.generateText.mockResolvedValueOnce({
      text: JSON.stringify({
        answer: 'Según el documento secreto de otro tenant.',
        grounded: true,
        citedChunkIds: ['chk_foreign_tenant_999'],
        abstentionReason: null,
        confidence: 'high',
      }),
      promptTokens: 100,
      completionTokens: 25,
      modelIdentifier: 'qwen3:4b',
      finishReason: 'stop',
    });

    const result = await pipelineAdapter.executeTurn(createCommand('Pregunta clínica'));

    expect(result.isGrounded).toBe(false);
    expect(result.sources).toHaveLength(0);
  });

  it('4. Provider Error Scrubbing: internal URLs and secrets in provider exceptions are scrubbed before adapter returns', async () => {
    mockLlmProvider.generateText.mockRejectedValueOnce(
      new Error(
        'Connection failed to http://127.0.0.1:11434/api/generate with sk-proj-SyntheticSecretKey99999',
      ),
    );

    const result = await pipelineAdapter.executeTurn(createCommand('Pregunta clínica'));

    expect(result.outcome).toBe('FAILED');
    expect(result.isGrounded).toBe(false);
    expect(result.sources).toHaveLength(0);
    expect(result.errorMessage).not.toContain('127.0.0.1:11434');
    expect(result.errorMessage).not.toContain('SyntheticSecretKey99999');
  });

  it('5. Streaming Token Filter: OllamaLLMAdapter.generateStream never emits thinking tokens or crashes on malformed NDJSON lines', async () => {
    const adapter = new OllamaLLMAdapter(DEFAULT_AI_CONFIG);
    const encoder = new TextEncoder();
    const ndjson =
      [
        JSON.stringify({ thinking: 'SECRET_CHAIN_OF_THOUGHT', response: '', done: false }),
        'CORRUPT_PARTIAL_LINE',
        JSON.stringify({ response: 'Respuesta ', done: false }),
        JSON.stringify({ response: 'segura.', done: true }),
      ].join('\n') + '\n';

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: {
        getReader: () => {
          let read = false;
          return {
            read: async () => {
              if (!read) {
                read = true;
                return { done: false, value: encoder.encode(ndjson) };
              }
              return { done: true, value: undefined };
            },
            releaseLock: jest.fn(),
          };
        },
      },
    } as unknown as Response);

    try {
      const tokens: string[] = [];
      for await (const tok of adapter.generateStream('Hola')) {
        tokens.push(tok);
      }
      expect(tokens.join('')).toBe('Respuesta segura.');
      expect(tokens.join('')).not.toContain('SECRET_CHAIN_OF_THOUGHT');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
