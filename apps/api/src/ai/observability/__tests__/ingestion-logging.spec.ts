import { createHash } from 'crypto';
import {
  ChunkingConfig,
  CorruptDocumentExtractionException,
  DocumentChunk,
  ExtractionTimeoutException,
  IDocumentChunkerPort,
  IDocumentIndexingPort,
  IDocumentNormalizerPort,
  IDocumentParserPort,
  IIngestionJobRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionJob,
  IngestionStatus,
  KnowledgeDocument,
  VisibilityScope,
} from '@kinergy-platform/core';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

interface CapturedLogEntry {
  level: 'log' | 'warn' | 'error' | 'debug';
  message: string;
  event: AiStructuredLogEvent;
}

function createCapturingLogger(): {
  structuredLogger: StructuredAiLoggerService;
  entries: CapturedLogEntry[];
} {
  const entries: CapturedLogEntry[] = [];
  const capture = (level: CapturedLogEntry['level']) => (message: string) => {
    entries.push({
      level,
      message,
      event: JSON.parse(message) as AiStructuredLogEvent,
    });
  };

  const port: ILoggerPort = {
    log: jest.fn(capture('log')),
    warn: jest.fn(capture('warn')),
    error: jest.fn(capture('error')),
    debug: jest.fn(capture('debug')),
  };

  return {
    structuredLogger: new StructuredAiLoggerService(port),
    entries,
  };
}

describe('Ingestion and Document Processing Structured Logging (AI-11.1.08)', () => {
  const tenantId = 'tenant-secret-ingest-1';
  const documentId = 'doc-secret-ingest-1';
  const versionId = 'ver-secret-ingest-1';
  const payloadBuffer = Buffer.from('%PDF-1.4\nContenido clinico confidencial del paciente\n');
  const payloadChecksum = createHash('sha256').update(payloadBuffer).digest('hex');

  function makeDocumentAndJob(): { document: KnowledgeDocument; job: IngestionJob } {
    const document = KnowledgeDocument.create({
      id: documentId,
      tenantId,
      title: 'Protocolo Secreto',
      visibilityScope: VisibilityScope.ALL_STAFF,
      uploadedBy: 'user-physio-1',
      initialVersion: {
        id: versionId,
        originalFileName: 'historia-clinica-confidencial.pdf',
        mimeType: 'application/pdf',
        fileSize: payloadBuffer.length,
        checksum: payloadChecksum,
        storageKey: `tenants/${tenantId}/knowledge_base/2026/12/historia-clinica-confidencial.pdf`,
        uploadedBy: 'user-physio-1',
      },
    });
    const job = IngestionJob.create({
      documentId,
      documentVersionId: versionId,
      tenantId,
      maxAttempts: 3,
    });
    return { document, job };
  }

  describe('SecureDocumentUploadService + IngestionOrchestratorService lifecycle', () => {
    let mockDocRepo: jest.Mocked<IKnowledgeDocumentRepositoryPort>;
    let mockJobRepo: jest.Mocked<IIngestionJobRepositoryPort>;
    let mockStoragePort: jest.Mocked<ObjectStoragePort>;
    let mockIndexingPort: jest.Mocked<IDocumentIndexingPort>;

    beforeEach(() => {
      mockStoragePort = {
        upload: jest.fn().mockResolvedValue({ key: 'tenants/t/k/f.pdf', sizeBytes: 100 }),
        download: jest.fn().mockResolvedValue({
          data: payloadBuffer,
          metadata: { mimeType: 'application/pdf', sizeBytes: payloadBuffer.length },
        }),
        delete: jest.fn().mockResolvedValue(undefined),
        exists: jest.fn().mockResolvedValue(true),
      } as unknown as jest.Mocked<ObjectStoragePort>;

      mockIndexingPort = {
        indexDocument: jest.fn().mockResolvedValue({
          indexed: true,
          chunkCount: 2,
          embeddingModel: 'bge-m3',
        }),
      };
    });

    it('logs ai.ingestion.accepted on upload and propagates correlation through background processJob stages to ai.ingestion.completed', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const { document, job } = makeDocumentAndJob();
      let currentDoc = document;
      let currentJob = job;

      mockDocRepo = {
        save: jest.fn().mockImplementation(async (d) => {
          currentDoc = d;
          return d;
        }),
        findById: jest.fn().mockImplementation(async () => currentDoc),
        findByChecksum: jest.fn().mockResolvedValue(null),
        findAll: jest.fn().mockResolvedValue([document]),
        count: jest.fn().mockResolvedValue(1),
        softDelete: jest.fn().mockResolvedValue(undefined),
      };

      mockJobRepo = {
        save: jest.fn().mockImplementation(async (j) => {
          currentJob = j;
          return j;
        }),
        findById: jest.fn().mockImplementation(async () => currentJob),
        findByVersionId: jest.fn().mockResolvedValue([job]),
        findByDocumentId: jest.fn().mockResolvedValue([job]),
        findAll: jest.fn().mockResolvedValue({ items: [job], total: 1 }),
        findActiveJobByVersionId: jest.fn().mockResolvedValue(job),
        findPendingRetries: jest.fn().mockResolvedValue([]),
        findPendingUploads: jest.fn().mockResolvedValue([]),
        findStaleActiveJobs: jest.fn().mockResolvedValue([]),
      };

      const orchestrator = new IngestionOrchestratorService(
        mockDocRepo,
        mockJobRepo,
        mockStoragePort,
        mockIndexingPort,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        structuredLogger,
      );

      const contentValidator = {
        validate: jest.fn().mockReturnValue({
          checksum: payloadChecksum,
          canonicalMimeType: 'application/pdf',
          sanitizedFileName: 'historia-clinica-confidencial.pdf',
          sizeBytes: payloadBuffer.length,
          extension: '.pdf',
        }),
      } as unknown as DocumentContentValidatorService;

      const uploadService = new SecureDocumentUploadService(
        mockStoragePort,
        mockDocRepo,
        mockJobRepo,
        contentValidator,
        orchestrator,
        undefined,
        structuredLogger,
      );

      await CorrelationContext.run(
        {
          correlationId: 'corr-upload-ingest-1',
          requestId: 'req-upload-ingest-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () =>
          uploadService.uploadDocument({
            tenantId,
            uploadedBy: 'user-physio-1',
            title: 'Protocolo Secreto',
            visibilityScope: VisibilityScope.ALL_STAFF,
            file: {
              buffer: payloadBuffer,
              originalFileName: 'historia-clinica-confidencial.pdf',
              mimeType: 'application/pdf',
              size: payloadBuffer.length,
            },
          }),
      );

      // Upload returns immediately with ai.upload.accepted and ai.ingestion.accepted
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.upload.accepted',
        'ai.ingestion.accepted',
      ]);
      const acceptedEntry = entries.find((e) => e.event.event === 'ai.ingestion.accepted');
      expect(acceptedEntry?.event.correlationId).toBe('corr-upload-ingest-1');
      expect(acceptedEntry?.event.service).toBe('kinergy-api');

      // Allow setImmediate background job to finish
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));

      const eventNames = entries.map((e) => e.event.event);
      expect(eventNames).toEqual([
        'ai.upload.accepted',
        'ai.ingestion.accepted',
        'ai.ingestion.started',
        'ai.ingestion.stage_completed',
        'ai.ingestion.stage_completed',
        'ai.ingestion.stage_completed',
        'ai.ingestion.completed',
      ]);

      const completed = entries[entries.length - 1]!.event;
      expect(completed.service).toBe('kinergy-worker');
      expect(completed.correlationId).toBe('corr-upload-ingest-1');
      expect(completed.stage).toBe('READY');
      expect(completed.status).toBe('SUCCESS');
      expect(completed.durationMs).toBeGreaterThanOrEqual(0);

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('historia-clinica-confidencial.pdf');
      expect(serialized).not.toContain('Contenido clinico confidencial');
      expect(serialized).not.toContain(tenantId);
      expect(serialized).not.toContain(documentId);
      expect(serialized).not.toContain('knowledge_base');
    });

    it('distinguishes transient retry scheduling from terminal failure and never logs completed on retry', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const { document, job } = makeDocumentAndJob();
      let currentDoc = document;
      let currentJob = job;

      mockDocRepo = {
        save: jest.fn().mockImplementation(async (d) => {
          currentDoc = d;
          return d;
        }),
        findById: jest.fn().mockImplementation(async () => currentDoc),
        findByChecksum: jest.fn().mockResolvedValue(null),
        findAll: jest.fn().mockResolvedValue([document]),
        count: jest.fn().mockResolvedValue(1),
        softDelete: jest.fn().mockResolvedValue(undefined),
      };

      mockJobRepo = {
        save: jest.fn().mockImplementation(async (j) => {
          currentJob = j;
          return j;
        }),
        findById: jest.fn().mockImplementation(async () => currentJob),
        findByVersionId: jest.fn().mockResolvedValue([job]),
        findByDocumentId: jest.fn().mockResolvedValue([job]),
        findAll: jest.fn().mockResolvedValue({ items: [job], total: 1 }),
        findActiveJobByVersionId: jest.fn().mockResolvedValue(job),
        findPendingRetries: jest.fn().mockResolvedValue([]),
        findPendingUploads: jest.fn().mockResolvedValue([]),
        findStaleActiveJobs: jest.fn().mockResolvedValue([]),
      };

      mockIndexingPort.indexDocument
        .mockRejectedValueOnce(new ExtractionTimeoutException(30000))
        .mockRejectedValueOnce(new CorruptDocumentExtractionException('Corrupt document payload'));

      const orchestrator = new IngestionOrchestratorService(
        mockDocRepo,
        mockJobRepo,
        mockStoragePort,
        mockIndexingPort,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        structuredLogger,
      );

      // 1) Transient retryable error on attempt 1
      const retried = await orchestrator.processJob(job.id, tenantId, 'corr-retry-1');
      expect(retried.status).toBe(IngestionStatus.VALIDATING);

      expect(entries.some((e) => e.event.event === 'ai.ingestion.completed')).toBe(false);
      const retryLog = entries.find((e) => e.event.event === 'ai.ingestion.retry_scheduled');
      expect(retryLog).toBeDefined();
      expect(retryLog!.event.status).toBe('RETRY_SCHEDULED');
      expect(retryLog!.event.isTerminal).toBe(false);
      expect(retryLog!.event.attempt).toBe(2);
      expect(retryLog!.event.correlationId).toBe('corr-retry-1');

      // 2) Permanent non-retryable error
      entries.length = 0;
      const failed = await orchestrator.processJob(job.id, tenantId, 'corr-fail-1');
      expect(failed.status).toBe(IngestionStatus.FAILED);

      const failLog = entries.find((e) => e.event.event === 'ai.ingestion.failed');
      expect(failLog).toBeDefined();
      expect(failLog!.event.status).toBe('FAILED');
      expect(failLog!.event.isTerminal).toBe(true);
      expect(failLog!.event.errorCategory).toBe('DOCUMENT_PROCESSING_FAILED');
    });
  });

  describe('DocumentProcessingPipelineService stage-level logging', () => {
    it('logs validation, parsing, chunking, and persistence failures with distinct stage and category', async () => {
      const { structuredLogger, entries } = createCapturingLogger();
      const mockParser = {
        parserName: 'MockParser',
        validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
        parse: jest.fn(),
      } as unknown as jest.Mocked<IDocumentParserPort>;
      const mockNormalizer = {
        normalize: jest.fn().mockResolvedValue({
          blocks: [{ text: 'Texto normalizado secreto' }],
          normalizationConfig: { version: 'v1' },
          documentLanguage: { language: 'es' },
        }),
      } as unknown as jest.Mocked<IDocumentNormalizerPort>;
      const mockChunker = {
        chunk: jest.fn(),
      } as unknown as jest.Mocked<IDocumentChunkerPort>;
      const mockChunkRepo = {
        saveChunks: jest.fn(),
      } as unknown as jest.Mocked<IKnowledgeChunkRepositoryPort>;
      const mockStorage = {
        upload: jest.fn().mockResolvedValue({}),
      } as unknown as jest.Mocked<ObjectStoragePort>;

      const pipeline = new DocumentProcessingPipelineService(
        mockParser,
        mockNormalizer,
        mockChunker,
        mockChunkRepo,
        mockStorage,
        structuredLogger,
      );

      // 1) Validation failure (unsupported MIME type)
      await expect(
        pipeline.processDocument({
          tenantId,
          documentId,
          versionId,
          versionNumber: 1,
          mimeType: 'application/x-msdownload',
          buffer: payloadBuffer,
        }),
      ).rejects.toThrow();
      expect(entries[1]!.event.event).toBe('ai.document.processing.failed');
      expect(entries[1]!.event.stage).toBe('VALIDATION');
      expect(entries[1]!.event.errorCategory).toBe('DOCUMENT_PROCESSING_FAILED');
      expect(entries[1]!.event.errorCode).toBe('EXTRACTION_INVALID_FORMAT');

      // 2) Parsing failure
      entries.length = 0;
      mockParser.parse.mockRejectedValueOnce(
        new CorruptDocumentExtractionException('C:\\temp\\secret\\file.pdf corrupt header'),
      );
      await expect(
        pipeline.processDocument({
          tenantId,
          documentId,
          versionId,
          versionNumber: 1,
          mimeType: 'application/pdf',
          buffer: payloadBuffer,
        }),
      ).rejects.toThrow();
      expect(entries[1]!.event.stage).toBe('PARSING');
      expect(entries[1]!.event.errorCategory).toBe('DOCUMENT_PROCESSING_FAILED');
      expect(entries[1]!.message).not.toContain('C:\\temp\\secret');

      // 3) Chunking failure
      entries.length = 0;
      mockParser.parse.mockResolvedValueOnce({
        blocks: [{ text: 'Texto extraido' }],
        metadata: { pageCount: 1 },
      } as never);
      mockChunker.chunk.mockImplementationOnce(() => {
        throw new Error('Chunking token overflow');
      });
      await expect(
        pipeline.processDocument({
          tenantId,
          documentId,
          versionId,
          versionNumber: 1,
          mimeType: 'application/pdf',
          buffer: payloadBuffer,
          config: ChunkingConfig.default(),
        }),
      ).rejects.toThrow();
      expect(entries[1]!.event.stage).toBe('CHUNKING');
      expect(entries[1]!.event.errorCategory).toBe('DOCUMENT_PROCESSING_FAILED');

      // 4) Persistence failure
      entries.length = 0;
      mockParser.parse.mockResolvedValueOnce({
        blocks: [{ text: 'Texto extraido' }],
        metadata: { pageCount: 1 },
      } as never);
      mockChunker.chunk.mockReturnValueOnce([
        {
          id: 'c1',
          documentId,
          documentVersionId: versionId,
          sequence: 0,
          content: 'Texto secreto del chunk',
          tokenCount: 10,
        } as unknown as DocumentChunk,
      ]);
      mockChunkRepo.saveChunks.mockRejectedValueOnce(new Error('PostgreSQL constraint error'));
      await expect(
        pipeline.processDocument({
          tenantId,
          documentId,
          versionId,
          versionNumber: 1,
          mimeType: 'application/pdf',
          buffer: payloadBuffer,
          config: ChunkingConfig.default(),
        }),
      ).rejects.toThrow();
      expect(entries[1]!.event.stage).toBe('PERSISTENCE');
      expect(entries[1]!.event.errorCategory).toBe('PERSISTENCE_FAILED');
      expect(entries[1]!.message).not.toContain('Texto secreto del chunk');
    });
  });
});
