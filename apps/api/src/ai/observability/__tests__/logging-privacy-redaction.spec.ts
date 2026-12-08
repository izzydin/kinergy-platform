import {
  ChunkId,
  ChunkProvenance,
  CorruptDocumentExtractionException,
  DocumentChunk,
  EmbeddingProfile,
  IDocumentChunkerPort,
  IDocumentNormalizerPort,
  IDocumentParserPort,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  ILLMProviderPort,
  ISemanticRetrievalPort,
  IndexGeneration,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { EmbeddingGenerationPipelineService } from '../../services/embedding-generation-pipeline.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { classifyAiException } from '../ai-exception-classifier';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

interface CapturedLog {
  readonly raw: string;
  readonly event: AiStructuredLogEvent;
}

function createCapturingLogger(): {
  structuredLogger: StructuredAiLoggerService;
  logs: CapturedLog[];
} {
  const logs: CapturedLog[] = [];
  const capture = (raw: string) => {
    logs.push({ raw, event: JSON.parse(raw) as AiStructuredLogEvent });
  };
  const port: ILoggerPort = {
    log: jest.fn(capture),
    warn: jest.fn(capture),
    error: jest.fn(capture),
    debug: jest.fn(capture),
  };
  return {
    structuredLogger: new StructuredAiLoggerService(port),
    logs,
  };
}

describe('AI-11.1.09 — Structured Logging Privacy and Redaction Verification', () => {
  const MARKERS = {
    prompt: 'SYNTHETIC_PRIVATE_PROMPT_MARKER',
    token: 'SYNTHETIC_SECRET_TOKEN_MARKER',
    clinical: 'SYNTHETIC_CLINICAL_DATA_MARKER',
    docContent: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER',
    response: 'SYNTHETIC_GENERATED_RESPONSE_MARKER',
    filename: 'SYNTHETIC_FILENAME_MARKER.pdf',
    dbPassword: 'SYNTHETIC_DB_PASSWORD_MARKER',
    localPath: 'SYNTHETIC_LOCAL_PATH_MARKER',
  };

  it('redacts secrets, credential URLs, local paths, and strips multiline log-injection characters before export', () => {
    const { structuredLogger, logs } = createCapturingLogger();

    const emitted = structuredLogger.warn({
      event: 'ai.provider.request_failed',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      correlationId: 'corr-123\r\n{"event":"forged"}\t',
      message: [
        `Bearer ${MARKERS.token}`,
        `Authorization: Basic ${MARKERS.token}`,
        `postgres://admin:${MARKERS.dbPassword}@db.internal:5432/kinergy`,
        `https://localhost:11434/api?token=${MARKERS.token}`,
        `sk-${MARKERS.token}`,
        `C:\\Users\\admin\\${MARKERS.localPath}\\file.pdf`,
        `/home/worker/${MARKERS.localPath}/secret.txt`,
      ].join(' | '),
    });

    expect(emitted).not.toBeNull();
    expect(logs).toHaveLength(1);
    const raw = logs[0]!.raw;

    expect(raw).not.toContain('\n');
    expect(raw).not.toContain('\r');
    expect(raw).not.toContain(MARKERS.token);
    expect(raw).not.toContain(MARKERS.dbPassword);
    expect(raw).not.toContain(MARKERS.localPath);
    expect(raw).not.toContain('localhost:11434');
    expect(logs[0]!.event.correlationId).toBe('corr-123 {"event":"forged"}');
    expect(logs[0]!.event.event).toBe('ai.provider.request_failed');
  });

  it('never throws or breaks business execution when underlying logger port fails', () => {
    const failingPort: ILoggerPort = {
      log: jest.fn(() => {
        throw new Error('Exporter socket closed');
      }),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };
    const logger = new StructuredAiLoggerService(failingPort);

    expect(() =>
      logger.info({
        event: 'ai.request.started',
        component: 'RAGOrchestratorService',
        operation: 'rag.query',
      }),
    ).not.toThrow();
  });

  it('keeps nested exception cause non-enumerable and excluded from JSON serialization', () => {
    const rootCause = new Error(
      `DB error with password=${MARKERS.dbPassword} and ${MARKERS.token}`,
    );
    const wrapped = new Error('Outer failure', { cause: rootCause });
    const classified = classifyAiException(wrapped);

    const serialized = JSON.stringify(classified);
    expect(serialized).not.toContain(MARKERS.dbPassword);
    expect(serialized).not.toContain(MARKERS.token);
    expect(classified.errorCategory).toBe('INTERNAL');
    expect(classified.safeMessage).toBeDefined();
  });

  it('excludes synthetic prompt, clinical chunk, vector, and generated answer markers across full RAG execution', async () => {
    const { structuredLogger, logs } = createCapturingLogger();
    const vector1024 = new Array(1024).fill(0.03125);

    const mockEmbeddingProvider: jest.Mocked<IEmbeddingProviderPort> = {
      generateEmbedding: jest.fn().mockResolvedValue(vector1024),
      generateBatchEmbeddings: jest.fn(),
      getModelIdentifier: jest.fn().mockReturnValue('bge-m3'),
      getDimensions: jest.fn().mockReturnValue(1024),
    };

    const queryEmbeddingService = new QueryEmbeddingService(
      mockEmbeddingProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
      structuredLogger,
    );

    const sensitiveChunk = RetrievedChunk.create({
      id: 'uuid-priv-1',
      chunkId: ChunkId.fromString('chk-priv-1'),
      documentId: 'doc-priv-1',
      documentVersionId: 'ver-priv-1',
      indexGenerationId: 'gen-priv-1',
      content: `${MARKERS.clinical} ${MARKERS.docContent}`,
      tokenCount: 30,
      similarity: SimilarityScore.create(0.95),
      distance: 0.05,
      provenance: RetrievalProvenance.create({
        documentTitle: MARKERS.filename,
        documentVersionNumber: 1,
        originalFileName: MARKERS.filename,
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 2,
        language: 'es',
      }),
    });

    const mockRetrievalRepo: jest.Mocked<ISemanticRetrievalPort> = {
      search: jest.fn().mockResolvedValue([sensitiveChunk]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const mockGenRepo: jest.Mocked<IIndexGenerationRepositoryPort> = {
      findById: jest.fn(),
      findActiveByTenantId: jest.fn().mockResolvedValue({
        id: { value: 'gen-priv-1' },
        profile: EmbeddingProfile.bgeM3DenseDefault(),
      } as unknown as IndexGeneration),
      findLatestGenerationNumber: jest.fn(),
      listByTenantId: jest.fn(),
      save: jest.fn(),
      promoteGeneration: jest.fn(),
    };
    const mockSecurityPolicy = {
      resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
      resolveAuthorizedDocumentIds: jest
        .fn()
        .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
    } as unknown as jest.Mocked<RetrievalSecurityPolicyService>;

    const searchService = new SecureSemanticSearchService(
      queryEmbeddingService,
      mockRetrievalRepo,
      mockGenRepo,
      mockSecurityPolicy,
      { ...DEFAULT_AI_CONFIG, retrievalSearchMode: 'SEMANTIC', retrievalRerankerEnabled: false },
      new RetrievalObservabilityService(),
      undefined,
      undefined,
      structuredLogger,
    );

    const mockLlmProvider: jest.Mocked<ILLMProviderPort> = {
      generateText: jest.fn().mockResolvedValue({
        text: JSON.stringify({
          answer: MARKERS.response,
          grounded: true,
          citedChunkIds: ['chk-priv-1'],
        }),
        promptTokens: 100,
        completionTokens: 20,
        modelIdentifier: 'qwen3:4b',
        finishReason: 'stop',
      }),
      generateStream: jest.fn(),
      getModelIdentifier: jest.fn().mockReturnValue('qwen3:4b'),
      checkHealth: jest.fn(),
    };

    const groundedService = new GroundedGenerationService(
      mockLlmProvider,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama' },
      structuredLogger,
    );

    const orchestrator = new RAGOrchestratorService(
      searchService,
      new RAGContextBuilderService(),
      groundedService,
      undefined,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama', llmModel: 'qwen3:4b' },
      undefined,
      structuredLogger,
    );

    const authContext: RetrievalAuthContext = {
      tenantId: 'tenant-privacy-check',
      userId: 'user-privacy-check',
      roles: ['ROLE_TRAINER'],
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    };

    await CorrelationContext.run(
      {
        correlationId: 'corr-privacy-rag-1',
        requestId: 'req-privacy-rag-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        orchestrator.execute({
          query: MARKERS.prompt,
          authContext,
          searchMode: RetrievalSearchMode.SEMANTIC,
        }),
    );

    expect(logs.length).toBeGreaterThanOrEqual(6);
    const allRaw = logs.map((l) => l.raw).join('\n');

    expect(allRaw).not.toContain(MARKERS.prompt);
    expect(allRaw).not.toContain(MARKERS.clinical);
    expect(allRaw).not.toContain(MARKERS.docContent);
    expect(allRaw).not.toContain(MARKERS.response);
    expect(allRaw).not.toContain(MARKERS.filename);
    expect(allRaw).not.toContain('0.03125');

    // Approved operational metadata remains present
    const completedReq = logs.find((l) => l.event.event === 'ai.request.completed');
    expect(completedReq).toBeDefined();
    expect(completedReq!.event.correlationId).toBe('corr-privacy-rag-1');
    expect(completedReq!.event.status).toBe('SUCCESS');
    expect(completedReq!.event.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('excludes synthetic document content, filename, and local path in document processing and embedding logs', async () => {
    const { structuredLogger, logs } = createCapturingLogger();
    const mockParser = {
      parserName: 'MockParser',
      validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
      parse: jest
        .fn()
        .mockRejectedValueOnce(
          new CorruptDocumentExtractionException(
            `C:\\var\\uploads\\${MARKERS.localPath}\\${MARKERS.filename}: ${MARKERS.docContent}`,
          ),
        ),
    } as unknown as jest.Mocked<IDocumentParserPort>;

    const processingPipeline = new DocumentProcessingPipelineService(
      mockParser,
      { normalize: jest.fn() } as unknown as jest.Mocked<IDocumentNormalizerPort>,
      { chunk: jest.fn() } as unknown as jest.Mocked<IDocumentChunkerPort>,
      { saveChunks: jest.fn() } as unknown as jest.Mocked<IKnowledgeChunkRepositoryPort>,
      { upload: jest.fn() } as unknown as jest.Mocked<ObjectStoragePort>,
      structuredLogger,
    );

    await expect(
      processingPipeline.processDocument({
        tenantId: 'tenant-priv-doc',
        documentId: 'doc-priv-doc',
        versionId: 'ver-priv-doc',
        versionNumber: 1,
        mimeType: 'application/pdf',
        buffer: Buffer.from(MARKERS.docContent),
      }),
    ).rejects.toThrow();

    const vector1024 = new Array(1024).fill(0.03125);
    const embeddingPipeline = new EmbeddingGenerationPipelineService(
      {
        generateEmbedding: jest.fn(),
        generateBatchEmbeddings: jest.fn().mockResolvedValue([vector1024]),
        getModelIdentifier: jest.fn().mockReturnValue('bge-m3'),
        getDimensions: jest.fn().mockReturnValue(1024),
      },
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
      structuredLogger,
    );

    const chunk = DocumentChunk.create({
      id: 'chk-doc-priv-1',
      documentId: 'doc-priv-doc',
      documentVersionId: 'ver-priv-doc',
      sequence: 0,
      content: `${MARKERS.clinical} ${MARKERS.docContent}`,
      tokenCount: 25,
      language: 'es',
      provenance: ChunkProvenance.create({
        documentId: 'doc-priv-doc',
        documentVersionId: 'ver-priv-doc',
        chunkIndex: 0,
        pageNumber: 1,
        sectionHierarchy: ['Sec'],
        sourceBlockIds: ['b1'],
        language: 'es',
        checksum: 'a591a6d40bf420404a011733cfb7b190d62c65bf0bcda32b57b277d9ad9f146e',
        configurationVersion: 'v1',
      }),
    });

    await embeddingPipeline.generateEmbeddings({
      tenantId: 'tenant-priv-doc',
      documentId: 'doc-priv-doc',
      documentVersionId: 'ver-priv-doc',
      generationId: 'gen-priv-doc',
      profile: EmbeddingProfile.bgeM3DenseDefault(),
      chunks: [chunk],
    });

    const allRaw = logs.map((l) => l.raw).join('\n');
    expect(allRaw).not.toContain(MARKERS.docContent);
    expect(allRaw).not.toContain(MARKERS.clinical);
    expect(allRaw).not.toContain(MARKERS.filename);
    expect(allRaw).not.toContain(MARKERS.localPath);
    expect(allRaw).not.toContain('0.03125');
    expect(allRaw).not.toContain('tenant-priv-doc');
    expect(allRaw).not.toContain('doc-priv-doc');
  });
});
