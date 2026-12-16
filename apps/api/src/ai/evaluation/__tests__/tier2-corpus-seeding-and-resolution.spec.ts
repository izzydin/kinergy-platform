import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import {
  AuthoritativeCorpusRecord,
  loadAuthoritativeCorpusMap,
  resolveTier2CasesInDataset,
  selectMatchingChunks,
} from '../tier2-dataset-resolver';
import { seedTier2CorpusIdempotently } from '../tier2-corpus-seeder.service';

describe('AI-12.4 PROMPT 1: Tier-2 Corpus Seeding & Revision Gap Resolution', () => {
  jest.setTimeout(60_000);

  const realDatasetDir = path.resolve(__dirname, '../datasets/kynergy-eval-v1');

  function makeTempDatasetCopy(): string {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-tier2-test-'));
    for (const file of [
      'cases.json',
      'relevance-judgments.json',
      'answer-criteria.json',
      'dataset-manifest.json',
    ]) {
      fs.copyFileSync(path.join(realDatasetDir, file), path.join(tmpDir, file));
    }
    return tmpDir;
  }

  it('verifies idempotent Tier-2 DB seeding (eval-01..11) and resolves pending cases against real DB chunks without mutating 1.0.0', async () => {
    const prisma = new PrismaClient();
    const tmpDir = makeTempDatasetCopy();
    try {
      const firstSeed = await seedTier2CorpusIdempotently(prisma, {
        tenantId: 'tenant-kinergy-main',
      });
      const secondSeed = await seedTier2CorpusIdempotently(prisma, {
        tenantId: 'tenant-kinergy-main',
      });

      expect(firstSeed.totalCorpusDocuments).toBe(11);
      expect(secondSeed.newlySeededDocuments).toBe(0);
      expect(secondSeed.alreadyPresentDocuments).toBe(11);
      expect(secondSeed.totalPersistedChunks).toBe(firstSeed.totalPersistedChunks);

      // Reset KYN-EVAL-POL-013 & KYN-EVAL-UNA-009 in temp copy to verify resolution against real DB corpusMap
      const judgmentsPath = path.join(tmpDir, 'relevance-judgments.json');
      const jDoc = JSON.parse(fs.readFileSync(judgmentsPath, 'utf8')) as {
        caseAssessments: Array<{
          caseId: string;
          evidenceAssessmentStatus: string;
          documentJudgments: Array<{
            documentKey: string;
            documentId: string | null;
            revisionId: string | null;
            revisionNumber: number | null;
          }>;
          chunkJudgments: unknown[];
        }>;
      };
      const pol13 = jDoc.caseAssessments.find((a) => a.caseId === 'KYN-EVAL-POL-013')!;
      pol13.evidenceAssessmentStatus = 'assessed_doc_pending_chunk_seeding';
      pol13.chunkJudgments = [];
      const una09 = jDoc.caseAssessments.find((a) => a.caseId === 'KYN-EVAL-UNA-009')!;
      const una09Eval10 = una09.documentJudgments.find(
        (d) => d.documentKey === 'eval-10-long-doc',
      )!;
      una09Eval10.documentId = null;
      una09Eval10.revisionId = null;
      una09Eval10.revisionNumber = null;
      fs.writeFileSync(judgmentsPath, JSON.stringify(jDoc, null, 2), 'utf8');

      const corpusMap = await loadAuthoritativeCorpusMap(
        prisma,
        'tenant-kinergy-main',
        secondSeed.documents,
      );
      const resolution = resolveTier2CasesInDataset({
        datasetDir: tmpDir,
        tenantId: 'tenant-kinergy-main',
        corpusMap,
        writeFiles: true,
      });

      expect(resolution.resolved38Cases).toHaveLength(1);
      expect(resolution.resolved38Cases[0]?.status).toBe('RESOLVED');
      expect(resolution.revisionDispositions).toHaveLength(1);
      expect(resolution.revisionDispositions[0]?.disposition).toBe('RESOLVED');
      expect(resolution.needsRevisionCaseIds).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await prisma.$disconnect();
    }
  });

  it('rejects cross-tenant chunks and enforces tenant/document/revision ownership in selectMatchingChunks', () => {
    const selected = selectMatchingChunks(
      [
        {
          chunkId: 'chunk-foreign-tenant',
          sequence: 1,
          content: 'Política de membresía mensual',
          tokenCount: 10,
          documentId: 'doc-1',
          documentVersionId: 'ver-1',
          tenantId: 'tenant-other',
        },
        {
          chunkId: 'chunk-wrong-rev',
          sequence: 2,
          content: 'Política de membresía mensual',
          tokenCount: 10,
          documentId: 'doc-1',
          documentVersionId: 'ver-old',
          tenantId: 'tenant-kinergy-main',
        },
        {
          chunkId: 'chunk-valid',
          sequence: 3,
          content: 'Política de membresía mensual',
          tokenCount: 10,
          documentId: 'doc-1',
          documentVersionId: 'ver-1',
          tenantId: 'tenant-kinergy-main',
        },
      ],
      ['membresía mensual'],
      'tenant-kinergy-main',
      'doc-1',
      'ver-1',
    );
    expect(selected.map((c) => c.chunkId)).toEqual(['chunk-valid']);
  });

  it('classifies cases as NEEDS_REVISION when source documents, revisions, or chunks are missing or cross-tenant', () => {
    const tmpDir = makeTempDatasetCopy();
    try {
      // Force one case back to pending_chunk_seeding and UNA-009 back to null revision on temp copy
      const judgmentsPath = path.join(tmpDir, 'relevance-judgments.json');
      const jDoc = JSON.parse(fs.readFileSync(judgmentsPath, 'utf8')) as {
        caseAssessments: Array<{
          caseId: string;
          evidenceAssessmentStatus: string;
          documentJudgments: Array<{
            documentKey: string;
            documentId: string | null;
            revisionId: string | null;
            revisionNumber: number | null;
          }>;
          chunkJudgments: unknown[];
        }>;
      };
      const pol13 = jDoc.caseAssessments.find((a) => a.caseId === 'KYN-EVAL-POL-013')!;
      pol13.evidenceAssessmentStatus = 'assessed_doc_pending_chunk_seeding';
      pol13.chunkJudgments = [];

      const una09 = jDoc.caseAssessments.find((a) => a.caseId === 'KYN-EVAL-UNA-009')!;
      const una09Eval10 = una09.documentJudgments.find(
        (d) => d.documentKey === 'eval-10-long-doc',
      )!;
      una09Eval10.documentId = null;
      una09Eval10.revisionId = null;
      una09Eval10.revisionNumber = null;

      fs.writeFileSync(judgmentsPath, JSON.stringify(jDoc, null, 2), 'utf8');

      // Empty corpusMap -> missing source docs/revisions must result in NEEDS_REVISION (never fabricated)
      const emptyCorpus = new Map<string, AuthoritativeCorpusRecord>();
      const res = resolveTier2CasesInDataset({
        datasetDir: tmpDir,
        tenantId: 'tenant-kinergy-main',
        corpusMap: emptyCorpus,
        writeFiles: true,
      });

      expect(res.needsRevisionCaseIds).toContain('KYN-EVAL-POL-013');
      expect(res.needsRevisionCaseIds).toContain('KYN-EVAL-UNA-009');
      expect(
        res.revisionDispositions.find((r) => r.caseId === 'KYN-EVAL-UNA-009')?.disposition,
      ).toBe('NEEDS_REVISION');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
