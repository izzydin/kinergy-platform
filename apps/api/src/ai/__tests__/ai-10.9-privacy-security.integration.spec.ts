import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  DataClassification,
  DocumentFormat,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  RetrievalCriteria,
  RetrievalQuery,
  UnsupportedDocumentFormatException,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  PrismaKnowledgeDocumentRepository,
  PrismaLexicalRetrievalRepository,
} from '@kinergy-platform/core/server';
import { LocalStorageAdapter } from '../../platform/storage/adapters/local-storage.adapter';
import { DocumentContentValidatorService } from '../services/document-content-validator.service';
import { PdfParserAdapter } from '../adapters/parsers/pdf-parser.adapter';
import { PlainTextParserAdapter } from '../adapters/parsers/plain-text-parser.adapter';
import { MarkdownParserAdapter } from '../adapters/parsers/markdown-parser.adapter';
import { SensitiveContentDetectorService } from '../services/sensitive-content-detector.service';
import { SensitiveContentContainmentService } from '../services/sensitive-content-containment.service';
import { ConversationPrivacyGuardService } from '../services/rag/conversation-privacy-guard.service';
import { GenerationObservabilityService } from '../services/rag/generation-observability.service';
import { RAGOrchestratorService } from '../services/rag/rag-orchestrator.service';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';

describe('AI-10.9-09: Privacy Boundary & Sensitive Content Security Integration Suite (PostgreSQL)', () => {
  const prisma = new PrismaClient();
  const docRepo = new PrismaKnowledgeDocumentRepository(prisma);
  const lexicalRepo = new PrismaLexicalRetrievalRepository(prisma);

  const tenantA = `tenant-ai109-${randomUUID().slice(0, 8)}`;
  const tenantB = `tenant-ai109-b-${randomUUID().slice(0, 8)}`;
  const adminUserA = {
    userId: 'usr-owner-a',
    tenantId: tenantA,
    roles: ['Owner'],
    permissions: [PERMISSIONS.AI.DOCUMENTS_MANAGE, PERMISSIONS.AI.KNOWLEDGE_QUERY],
  };
  const ordinaryUserA = {
    userId: 'usr-therapist-a',
    tenantId: tenantA,
    roles: ['Therapist'],
    permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY],
  };

  let tempStorageRoot: string;
  let localStorage: LocalStorageAdapter;
  const createdDocIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    tempStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-ai109-store-'));
    localStorage = new LocalStorageAdapter({
      provider: 'local',
      localRoot: tempStorageRoot,
      signedUrlExpirationSeconds: 300,
      maxFileSizeBytes: 10 * 1024 * 1024,
    } as never);
  });

  afterAll(async () => {
    if (createdDocIds.length > 0) {
      await prisma.knowledgeChunk.deleteMany({
        where: { documentId: { in: createdDocIds } },
      });
      await prisma.documentVersion.deleteMany({
        where: { documentId: { in: createdDocIds } },
      });
      await prisma.knowledgeDocument.deleteMany({
        where: { id: { in: createdDocIds } },
      });
    }
    await prisma.$disconnect();
    await fs.rm(tempStorageRoot, { recursive: true, force: true });
  });

  async function seedDocumentWithChunk(params: {
    tenantId: string;
    title: string;
    category: InitialKnowledgeCategory;
    dataClassification: DataClassification;
    approvalStatus: KnowledgeApprovalStatus;
    chunkText: string;
  }): Promise<KnowledgeDocument> {
    const doc = KnowledgeDocument.create({
      tenantId: params.tenantId,
      title: params.title,
      uploadedBy: 'usr-seed',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: params.category,
      dataClassification: params.dataClassification,
      approvalStatus: params.approvalStatus,
      initialVersion: {
        originalFileName: `${params.title.toLowerCase().replace(/\s+/g, '-')}.md`,
        mimeType: 'text/markdown',
        fileSize: Buffer.byteLength(params.chunkText, 'utf8'),
        checksum: randomUUID().replace(/-/g, '').padEnd(64, 'a').slice(0, 64),
        storageKey: `tenants/${params.tenantId}/knowledge_base/${randomUUID()}.md`,
      },
    });
    const ver = doc.getCurrentVersion()!;
    doc.activateVersion(ver.id);
    const saved = await docRepo.save(doc);
    createdDocIds.push(saved.id.value);

    const chunkId = randomUUID();
    const chunkChecksum = randomUUID().replace(/-/g, '').padEnd(64, 'b').slice(0, 64);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "knowledge_chunks" (
        "id", "tenant_id", "document_id", "document_version_id", "sequence",
        "content", "token_count", "language", "provenance", "checksum", "created_at"
      ) VALUES (
        $1, $2, $3, $4, 0,
        $5, 25, 'en', '{}'::jsonb, $6, NOW()
      )`,
      chunkId,
      params.tenantId,
      saved.id.value,
      ver.id,
      params.chunkText,
      chunkChecksum,
    );

    return saved;
  }

  describe('1. Real PostgreSQL Category, Approval Status & Retrieval Isolation', () => {
    it('round-trips all 6 approved InitialKnowledgeCategory values and restricts PostgreSQL lexical retrieval strictly to APPROVED_FOR_RAG', async () => {
      const uniqueToken = `kynergyop${randomUUID().slice(0, 6)}`;

      // Seed one APPROVED_FOR_RAG operational document for each approved category
      const approvedDocs: KnowledgeDocument[] = [];
      for (const category of Object.values(InitialKnowledgeCategory)) {
        const doc = await seedDocumentWithChunk({
          tenantId: tenantA,
          title: `Approved ${category}`,
          category,
          dataClassification: DataClassification.INTERNAL,
          approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
          chunkText: `Operational procedure ${uniqueToken} for category ${category}.`,
        });
        approvedDocs.push(doc);
        const reloaded = await docRepo.findById(tenantA, doc.id.value);
        expect(reloaded?.category).toBe(category);
        expect(reloaded?.approvalStatus).toBe(KnowledgeApprovalStatus.APPROVED_FOR_RAG);
      }

      // Seed unapproved / quarantined / pending / rejected docs containing the same search token
      const blockedStatuses = [
        KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
        KnowledgeApprovalStatus.PENDING_REVIEW,
        KnowledgeApprovalStatus.QUARANTINED,
        KnowledgeApprovalStatus.REJECTED,
      ];
      const blockedDocIds = new Set<string>();
      for (const status of blockedStatuses) {
        const doc = await seedDocumentWithChunk({
          tenantId: tenantA,
          title: `Blocked ${status}`,
          category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
          dataClassification: DataClassification.INTERNAL,
          approvalStatus: status,
          chunkText: `Blocked sensitive ${uniqueToken} status ${status}.`,
        });
        blockedDocIds.add(doc.id.value);
      }

      const retrievalQuery = RetrievalQuery.create({
        query: uniqueToken,
        criteria: RetrievalCriteria.create({
          tenantId: tenantA,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        }),
        topK: 20,
        minSimilarity: 0,
      });

      const hits = await lexicalRepo.search(retrievalQuery);

      const returnedDocIds = new Set(hits.map((h) => h.documentId));
      expect(returnedDocIds.size).toBe(approvedDocs.length);
      for (const blockedId of blockedDocIds) {
        expect(returnedDocIds.has(blockedId)).toBe(false);
      }

      // Now contain one approved document post-indexing and verify immediate exclusion in PostgreSQL
      const targetToContain = approvedDocs[0]!;
      const containmentService = new SensitiveContentContainmentService(docRepo, {
        findByVersionId: async () => [],
      } as never);
      await containmentService.containDocument(
        {
          documentId: targetToContain.id.value,
          reasonCode: 'POST_INDEX_SENSITIVE_DISCOVERY',
          initiateDeletion: false,
        },
        adminUserA as never,
      );

      const postContainHits = await lexicalRepo.search(retrievalQuery);
      const postDocIds = new Set(postContainHits.map((h) => h.documentId));
      expect(postDocIds.has(targetToContain.id.value)).toBe(false);
    });

    it('enforces cross-tenant isolation on containment and retrieval', async () => {
      const docA = await seedDocumentWithChunk({
        tenantId: tenantA,
        title: 'Tenant A Operational Doc',
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
        chunkText: 'Tenant A confidential-free reception checklist.',
      });

      const containmentService = new SensitiveContentContainmentService(docRepo, {
        findByVersionId: async () => [],
      } as never);

      await expect(
        containmentService.containDocument({ documentId: docA.id.value }, {
          ...adminUserA,
          tenantId: tenantB,
        } as never),
      ).rejects.toThrow(NotFoundException);

      await expect(
        containmentService.containDocument({ documentId: docA.id.value }, ordinaryUserA as never),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('2. Real File Format Validation, Scanned PDF & Extraction Screening', () => {
    it('rejects spreadsheets (.xlsx), images (.png), malformed PDFs, and scanned PDFs (OCR_REQUIRED)', async () => {
      const validator = new DocumentContentValidatorService({
        maxFileSizeBytes: 10 * 1024 * 1024,
      } as never);

      // Spreadsheet (.xlsx)
      expect(() =>
        validator.validate({
          buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
          originalFileName: 'patients.xlsx',
          declaredMimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
      ).toThrow();

      // Image (.png)
      expect(() =>
        validator.validate({
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          originalFileName: 'scan.png',
          declaredMimeType: 'image/png',
        }),
      ).toThrow(UnsupportedDocumentFormatException);

      // Scanned / empty PDF fails closed with OCR_REQUIRED
      const pdfParser = new PdfParserAdapter();
      const minimalPdf = Buffer.from(
        '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      );
      await expect(
        pdfParser.parse({
          tenantId: tenantA,
          documentId: 'doc-scan-1',
          documentVersionId: 'ver-scan-1',
          buffer: minimalPdf,
          format: DocumentFormat.PDF,
        }),
      ).rejects.toThrow();
    });

    it('parses real TXT and Markdown files and quarantines synthetic clinical content before chunking', async () => {
      const txtParser = new PlainTextParserAdapter();
      const mdParser = new MarkdownParserAdapter();
      const detector = new SensitiveContentDetectorService();

      const clinicalMd = Buffer.from(
        '# Guia de Recepcion\n\n## Nota Clínica\nSubjetivo: Paciente refiere dolor cervical.\nObjetivo: Limitación funcional.\nEvaluación: Cervicalgia.\nPlan: Fisioterapia.\n',
        'utf8',
      );
      const parsedMd = await mdParser.parse({
        tenantId: tenantA,
        documentId: 'doc-md-1',
        documentVersionId: 'ver-md-1',
        buffer: clinicalMd,
        format: DocumentFormat.MARKDOWN,
      });
      const mdText = parsedMd.blocks.map((b) => b.text).join('\n');
      const mdScreening = await detector.screenContent({
        tenantId: tenantA,
        documentId: 'doc-md-1',
        title: 'Guia de Recepcion',
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: mdText,
      });
      expect(mdScreening.outcome).toBe('QUARANTINED');

      const cleanTxt = Buffer.from(
        'Procedimiento de apertura:\n1. Encender luces y revisar agenda del día en Kynergy.\n',
        'utf8',
      );
      const parsedTxt = await txtParser.parse({
        tenantId: tenantA,
        documentId: 'doc-txt-1',
        documentVersionId: 'ver-txt-1',
        buffer: cleanTxt,
        format: DocumentFormat.TXT,
      });
      const txtText = parsedTxt.blocks.map((b) => b.text).join('\n');
      const txtScreening = await detector.screenContent({
        tenantId: tenantA,
        documentId: 'doc-txt-1',
        title: 'Procedimiento de apertura',
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: txtText,
      });
      expect(txtScreening.outcome).toBe('APPROVED');

      // Ensure localStorage adapter works cleanly for test storage artifact check
      const stored = await localStorage.upload(
        tenantA,
        'knowledge_base',
        'clean.txt',
        cleanTxt,
        'text/plain',
      );
      expect(await localStorage.exists(tenantA, stored.key)).toBe(true);
    });
  });

  describe('3. Controlled Provider Boundary & Telemetry Instrumentation', () => {
    it('proves prohibited clinical prompts never reach retrieval/embedding or LLM providers and never leak into telemetry', async () => {
      const retrievalSpy = { execute: jest.fn() };
      const llmSpy = { generateGroundedAnswer: jest.fn() };
      const observability = new GenerationObservabilityService();
      const recordSpy = jest.spyOn(observability, 'recordGeneration');

      const orchestrator = new RAGOrchestratorService(
        retrievalSpy as never,
        { buildContext: jest.fn() } as never,
        llmSpy as never,
        undefined,
        undefined,
        observability,
        DEFAULT_AI_CONFIG,
        new ConversationPrivacyGuardService(),
      );

      const syntheticPhiPrompt =
        'Interpreta este expediente médico: Paciente Laura Demo, C.I.: 8877665-LP, Motivo de consulta: lumbalgia.';

      const result = await orchestrator.execute({
        query: syntheticPhiPrompt,
        authContext: {
          tenantId: tenantA,
          userId: ordinaryUserA.userId,
          roles: ordinaryUserA.roles,
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
        requestId: 'req-instr-1',
      });

      expect(result.grounded).toBe(false);
      expect(retrievalSpy.execute).not.toHaveBeenCalled();
      expect(llmSpy.generateGroundedAnswer).not.toHaveBeenCalled();

      const logPayload = JSON.stringify(recordSpy.mock.results[0]!.value);
      expect(logPayload).not.toContain('8877665-LP');
      expect(logPayload).not.toContain('Laura Demo');
    });
  });
});
