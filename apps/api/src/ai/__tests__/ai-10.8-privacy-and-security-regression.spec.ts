import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
  DocumentFormat,
  DocumentLifecycleStatus,
  IndexGenerationStatus,
  KnowledgeDocument,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { LocalStorageAdapter } from '../../platform/storage/adapters/local-storage.adapter';
import { DeletionOrchestrationService } from '../services/deletion-orchestration.service';
import { TempFileStorageService } from '../services/temp-file-storage.service';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../services/retrieval/secure-semantic-search.service';

describe('AI-10.8-09: Privacy Canary, Hybrid/Rerank Exclusion & Audit Independence', () => {
  const tenantId = 'tenant-privacy-1';
  const userId = 'owner-1';
  const canaryMarker = 'SYNTHETIC_CANARY_MARKER_9F4A2C_DO_NOT_RETAIN';
  const adminUser = {
    userId,
    tenantId,
    roles: ['Owner'],
    permissions: ['ai.documents.manage', 'ai.knowledge.query'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  } as any;

  let tempStorageRoot: string;
  let tempScratchRoot: string;
  let localStorage: LocalStorageAdapter;
  let tempFileStorage: TempFileStorageService;

  beforeEach(async () => {
    tempStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-priv-store-'));
    tempScratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kinergy-priv-scratch-'));
    localStorage = new LocalStorageAdapter({
      provider: 'local',
      localRoot: tempStorageRoot,
      signedUrlExpirationSeconds: 300,
      maxFileSizeBytes: 10 * 1024 * 1024,
    } as any);
    tempFileStorage = new TempFileStorageService({ scratchRoot: tempScratchRoot, maxAgeMs: 1 });
  });

  afterEach(async () => {
    await fs.rm(tempStorageRoot, { recursive: true, force: true });
    await fs.rm(tempScratchRoot, { recursive: true, force: true });
  });

  async function directoryContainsMarker(dir: string, marker: string): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (await directoryContainsMarker(full, marker)) return true;
      } else if (entry.isFile()) {
        const content = await fs.readFile(full, 'utf8').catch(() => '');
        if (content.includes(marker)) return true;
      }
    }
    return false;
  }

  it('scrubs synthetic canary marker from all disk, chunk, vector, and citation stores while preserving content-free AI-10.7 audit history', async () => {
    const payload = Buffer.from(`Protocol header. ${canaryMarker} end of protocol.`, 'utf8');
    const uploaded = await localStorage.upload(
      tenantId,
      'knowledge_base',
      'canary.txt',
      payload,
      'text/plain',
    );

    const doc = KnowledgeDocument.create({
      title: 'Canary Privacy Document',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'canary.txt',
        mimeType: DocumentFormat.TXT,
        fileSize: payload.length,
        checksum: 'f'.repeat(64),
        storageKey: uploaded.key,
      },
    });
    const v1 = doc.getCurrentVersion()!;
    doc.activateVersion(v1.id);

    // Write processing manifest and temp scratch containing canary
    await localStorage.upload(
      tenantId,
      'knowledge_base',
      `processing-result-${doc.id.value}-${v1.id}.json`,
      Buffer.from(JSON.stringify({ snippet: canaryMarker })),
      'application/json',
    );
    const scratchDir = await tempFileStorage.createIsolatedTempDir(tenantId);
    await tempFileStorage.writeTempFile(scratchDir, payload, 'txt');
    await new Promise((r) => setTimeout(r, 15));

    expect(await directoryContainsMarker(tempStorageRoot, canaryMarker)).toBe(true);
    expect(await directoryContainsMarker(tempScratchRoot, canaryMarker)).toBe(true);

    // Simulated persistent stores
    const chunksStore = new Map<string, string>([['chunk-1', `Chunk text: ${canaryMarker}`]]);
    const vectorsStore = new Map<string, number[]>([['vec-1', [0.1, 0.2]]]);
    let citationExcerpt = `Excerpt: ${canaryMarker}`;
    let messageSources: any[] = [{ documentId: doc.id.value, excerpt: canaryMarker }];
    const auditLog: Array<{ eventType: string; metadata: Record<string, unknown> }> = [];
    const deletionJobs = new Map<string, DocumentDeletionJob>();

    const prismaMock = {
      documentVersion: { count: jest.fn(async () => 0) },
      documentEmbedding: { count: jest.fn(async () => vectorsStore.size) },
      knowledgeChunk: {
        count: jest.fn(async () => chunksStore.size),
        deleteMany: jest.fn(async () => {
          const n = chunksStore.size;
          chunksStore.clear();
          return { count: n };
        }),
      },
      aiConversationCitation: {
        updateMany: jest.fn(async ({ data }: any) => {
          citationExcerpt = data.excerpt;
          return { count: 1 };
        }),
      },
      aiConversationMessage: {
        findMany: jest.fn(async () => [{ id: 'm1', sources: messageSources }]),
        update: jest.fn(async ({ data }: any) => {
          messageSources = data.sources;
          return { id: 'm1' };
        }),
      },
    } as any;

    const orchestration = new DeletionOrchestrationService(
      { findById: jest.fn(async () => doc), save: jest.fn(async (d) => d) } as any,
      {
        save: jest.fn(async (j: DocumentDeletionJob) => {
          deletionJobs.set(j.id, j);
          return j;
        }),
        findById: jest.fn(async (_t: string, id: string) => deletionJobs.get(id) ?? null),
        findActiveByDocumentId: jest.fn(async () => {
          for (const j of deletionJobs.values()) {
            if (j.status !== DocumentDeletionJobStatus.COMPLETED) return j;
          }
          return null;
        }),
        findLatestByDocumentId: jest.fn(async () => null),
      } as any,
      { findByDocumentId: jest.fn(async () => []), save: jest.fn() } as any,
      localStorage,
      undefined,
      {
        cleanupDocumentVectors: jest.fn(async () => {
          const n = vectorsStore.size;
          vectorsStore.clear();
          return { tenantId, documentId: doc.id.value, cancelledJobs: 0, deletedVectors: n };
        }),
      } as any,
      undefined,
      prismaMock,
      {
        recordIndependent: jest.fn(async (ev: any) => {
          auditLog.push({ eventType: ev.eventType, metadata: ev.metadata });
          return ev;
        }),
      } as any,
      tempFileStorage,
    );

    const req = await orchestration.requestDeletion(doc.id.value, adminUser);
    const job = await orchestration.executeDeletionJob(req.operationId, tenantId);

    expect(job.status).toBe(DocumentDeletionJobStatus.COMPLETED);
    expect(doc.lifecycleStatus).toBe(DocumentLifecycleStatus.DELETED);

    // Privacy scan: zero occurrences of canaryMarker anywhere on disk or in DB stores
    expect(await directoryContainsMarker(tempStorageRoot, canaryMarker)).toBe(false);
    expect(await directoryContainsMarker(tempScratchRoot, canaryMarker)).toBe(false);
    expect(chunksStore.size).toBe(0);
    expect(vectorsStore.size).toBe(0);
    expect(citationExcerpt).not.toContain(canaryMarker);
    expect(JSON.stringify(messageSources)).not.toContain(canaryMarker);

    // Audit independence: audit events are preserved and contain ZERO document content
    expect(auditLog.map((a) => a.eventType)).toEqual([
      'DOCUMENT_DELETION_REQUESTED',
      'DOCUMENT_DELETION_ACCEPTED',
      'DOCUMENT_DELETED',
      'DOCUMENT_DELETION_COMPLETED',
    ]);
    expect(JSON.stringify(auditLog)).not.toContain(canaryMarker);
  });

  it('excludes deleted documents from HYBRID + RRF + Reranking search', async () => {
    const doc = KnowledgeDocument.create({
      title: 'Hybrid Target',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'hybrid.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'e'.repeat(64),
        storageKey: `tenants/${tenantId}/knowledge_base/hybrid.pdf`,
      },
    });
    const v1 = doc.getCurrentVersion()!;
    doc.activateVersion(v1.id);

    const staleChunk = RetrievedChunk.create({
      id: 'emb-1',
      chunkId: 'chunk-1',
      documentId: doc.id.value,
      documentVersionId: v1.id,
      indexGenerationId: 'gen-1',
      similarity: SimilarityScore.create(0.95),
      distance: 0.05,
      content: 'Deleted hybrid content',
      tokenCount: 10,
      provenance: RetrievalProvenance.create({
        documentId: doc.id.value,
        documentVersionId: v1.id,
        documentTitle: doc.title,
        chunkSequence: 1,
        documentVersionNumber: 1,
        originalFileName: 'hybrid.pdf',
        mimeType: 'application/pdf',
      }),
    });

    // Soft-delete the document
    doc.softDelete(userId);

    const docRepo = { findById: jest.fn(async () => doc) } as any;
    const searchService = new SecureSemanticSearchService(
      {
        generateQueryEmbedding: jest.fn(async () => ({
          vector: { values: new Array(1024).fill(0.01) },
          modelName: 'bge-m3:latest',
          durationMs: 1,
        })),
      } as any,
      {
        search: jest.fn(async () => [staleChunk]),
        countMatches: jest.fn(async () => 1),
      } as any,
      {
        findActiveByTenantId: jest.fn(async () => ({
          id: { value: 'gen-1' },
          status: IndexGenerationStatus.ACTIVE,
          profile: { profileId: 'bge-m3', modelName: 'bge-m3:latest' },
        })),
      } as unknown as any,
      new RetrievalSecurityPolicyService(docRepo),
      undefined,
      undefined,
      {
        search: jest.fn(async () => [staleChunk]),
        countMatches: jest.fn(async () => 1),
      } as any,
      {
        rerank: jest.fn(async (_q: string, cands: any[]) => cands),
      } as any,
    );

    const result = await searchService.execute({
      query: 'hybrid content',
      searchMode: RetrievalSearchMode.HYBRID,
      authContext: adminUser,
    });

    expect(result.chunks).toHaveLength(0);
  });
});
