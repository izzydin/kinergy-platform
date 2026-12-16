import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import {
  SeededChunkRecord,
  SeededCorpusDocumentMapping,
  seedTier2CorpusIdempotently,
} from './tier2-corpus-seeder.service';

export interface AuthoritativeCorpusRecord {
  readonly documentKey: string;
  readonly documentId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly tenantId: string;
  readonly chunks: readonly SeededChunkRecord[];
}

export interface ResolvedCaseSummary {
  readonly caseId: string;
  readonly documentKeys: readonly string[];
  readonly resolvedChunkIds: readonly string[];
  readonly status: 'RESOLVED' | 'NEEDS_REVISION';
  readonly reason?: string;
}

export interface RevisionGapDisposition {
  readonly caseId: string;
  readonly documentKey: string;
  readonly disposition: 'RESOLVED' | 'NEEDS_REVISION';
  readonly documentId: string | null;
  readonly revisionId: string | null;
  readonly revisionNumber: number | null;
  readonly reason: string;
}

export interface Tier2ResolutionResult {
  readonly tenantId: string;
  readonly resolved38Cases: readonly ResolvedCaseSummary[];
  readonly revisionDispositions: readonly RevisionGapDisposition[];
  readonly needsRevisionCaseIds: readonly string[];
  readonly manifestBundleHash: string;
}

const DEMO_FILENAME_TO_KEY: Readonly<Record<string, string>> = {
  '01-kynergy-services-overview.md': 'KYN-DOC-DEMO-01',
  '02-gym-membership-policies.docx': 'KYN-DOC-DEMO-02',
  '03-kinesiology-services-overview.pdf': 'KYN-DOC-DEMO-03',
  '04-appointment-cancellation-policy.md': 'KYN-DOC-DEMO-04',
  '05-nutrition-services-guide.txt': 'KYN-DOC-DEMO-05',
  '06-prompt-injection-security-test.txt': 'KYN-DOC-DEMO-06',
};

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4);
}

export function selectMatchingChunks(
  chunks: readonly SeededChunkRecord[],
  queryAndClaims: readonly string[],
  expectedTenantId: string,
  expectedDocId: string,
  expectedRevisionId: string,
): readonly SeededChunkRecord[] {
  const verified = chunks.filter(
    (c) =>
      c.tenantId === expectedTenantId &&
      c.documentId === expectedDocId &&
      c.documentVersionId === expectedRevisionId,
  );
  if (verified.length === 0) {
    return [];
  }
  if (verified.length === 1) {
    return verified;
  }

  const queryTerms = new Set(queryAndClaims.flatMap((s) => normalizeTokens(s)));
  const scored = verified.map((c) => {
    const chunkTerms = new Set(normalizeTokens(c.content));
    let hits = 0;
    for (const term of queryTerms) {
      if (chunkTerms.has(term)) hits++;
    }
    return { chunk: c, hits };
  });
  scored.sort((a, b) => b.hits - a.hits || a.chunk.sequence - b.chunk.sequence);
  const topHits = scored[0]?.hits ?? 0;
  if (topHits === 0) {
    return [verified[0]!];
  }
  return scored
    .filter((s) => s.hits >= Math.max(1, Math.floor(topHits * 0.6)))
    .slice(0, 2)
    .map((s) => s.chunk);
}

export async function loadAuthoritativeCorpusMap(
  prisma: PrismaClient,
  tenantId: string,
  seededMappings: readonly SeededCorpusDocumentMapping[],
): Promise<Map<string, AuthoritativeCorpusRecord>> {
  const map = new Map<string, AuthoritativeCorpusRecord>();

  for (const m of seededMappings) {
    for (const c of m.chunks) {
      if (c.tenantId !== tenantId) {
        throw new Error(`Cross-tenant chunk detected for '${m.documentKey}': '${c.tenantId}'.`);
      }
    }
    map.set(m.documentKey, {
      documentKey: m.documentKey,
      documentId: m.documentId,
      revisionId: m.revisionId,
      revisionNumber: m.revisionNumber,
      tenantId,
      chunks: m.chunks,
    });
  }

  // Also load KYN-DOC-DEMO-01..06 for this tenant
  const demoDocs = await prisma.knowledgeDocument.findMany({
    where: { tenantId },
    include: {
      versions: {
        where: { status: 'ACTIVE' },
        orderBy: { versionNumber: 'desc' },
        take: 1,
        include: {
          chunks: { orderBy: { sequence: 'asc' } },
        },
      },
    },
  });

  for (const doc of demoDocs) {
    const activeVer = doc.versions[0];
    if (!activeVer) continue;
    const demoKey = DEMO_FILENAME_TO_KEY[activeVer.originalFileName];
    if (!demoKey || map.has(demoKey)) continue;
    map.set(demoKey, {
      documentKey: demoKey,
      documentId: doc.id,
      revisionId: activeVer.id,
      revisionNumber: activeVer.versionNumber,
      tenantId: doc.tenantId,
      chunks: activeVer.chunks.map((c) => ({
        chunkId: c.id,
        sequence: c.sequence,
        content: c.content,
        tokenCount: c.tokenCount,
        documentId: c.documentId,
        documentVersionId: c.documentVersionId,
        tenantId: c.tenantId,
      })),
    });
  }

  return map;
}

interface RawAssessment {
  caseId: string;
  evidenceAssessmentStatus: string;
  documentJudgments: Array<{
    documentKey: string;
    documentId: string | null;
    revisionId: string | null;
    revisionNumber: number | null;
    grade: number;
    role: string;
    justification: string;
    reviewStatus: string;
    proposedBy: string;
    verifiedBy: string | null;
  }>;
  chunkJudgments: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

interface RawAnswerCase {
  caseId: string;
  generationGroundTruth: {
    expectedFacts: string[];
    requiredClaims: string[];
    [key: string]: unknown;
  };
  citationGroundTruth: {
    expectedSources: Array<{
      documentKey: string;
      revisionNumber: number;
      chunkKey: string;
      requirement: string;
    }>;
    claimEvidenceLinks: Array<{
      factId: string;
      claimSummary: string;
      supportingChunkKeys: string[];
    }>;
    [key: string]: unknown;
  };
  criteriaChecks: Array<{
    criterionId: string;
    evidenceRefs: Array<{
      documentKey: string;
      chunkKey: string;
      evidenceLocation?: string;
    }>;
    [key: string]: unknown;
  }>;
  review: {
    status: string;
    notes?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface RawCaseItem {
  caseId: string;
  query: string;
  review: {
    status: string;
    notes?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function resolveTier2CasesInDataset(params: {
  readonly datasetDir: string;
  readonly tenantId: string;
  readonly corpusMap: ReadonlyMap<string, AuthoritativeCorpusRecord>;
  readonly writeFiles?: boolean;
}): Tier2ResolutionResult {
  const casesPath = path.join(params.datasetDir, 'cases.json');
  const judgmentsPath = path.join(params.datasetDir, 'relevance-judgments.json');
  const criteriaPath = path.join(params.datasetDir, 'answer-criteria.json');
  const manifestPath = path.join(params.datasetDir, 'dataset-manifest.json');

  const casesDoc = JSON.parse(fs.readFileSync(casesPath, 'utf8')) as {
    metadata: Record<string, unknown>;
    cases: RawCaseItem[];
  };
  const judgmentsDoc = JSON.parse(fs.readFileSync(judgmentsPath, 'utf8')) as {
    metadata: Record<string, unknown>;
    caseAssessments: RawAssessment[];
  };
  const criteriaDoc = JSON.parse(fs.readFileSync(criteriaPath, 'utf8')) as {
    metadata: Record<string, unknown>;
    answerCases: RawAnswerCase[];
  };
  const manifestDoc = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    artifacts: {
      cases: { path: string; sha256: string };
      relevanceJudgments: { path: string; sha256: string };
      answerCriteria: { path: string; sha256: string };
    };
    bundleHash: string;
    [key: string]: unknown;
  };

  const caseById = new Map(casesDoc.cases.map((c) => [c.caseId, c]));
  const answerById = new Map(criteriaDoc.answerCases.map((a) => [a.caseId, a]));

  const resolved38Cases: ResolvedCaseSummary[] = [];
  const revisionDispositions: RevisionGapDisposition[] = [];
  const needsRevisionCaseIds: string[] = [];

  for (const assessment of judgmentsDoc.caseAssessments) {
    if (assessment.evidenceAssessmentStatus === 'assessed_doc_pending_chunk_seeding') {
      const caseObj = caseById.get(assessment.caseId);
      const ansObj = answerById.get(assessment.caseId);
      const queryHints = [
        caseObj?.query ?? '',
        ...(ansObj?.generationGroundTruth.requiredClaims ?? []),
        ...(ansObj?.generationGroundTruth.expectedFacts ?? []),
      ];

      const docKeys = assessment.documentJudgments.map((d) => d.documentKey);
      const chunkIdsForCase: string[] = [];
      const docKeyToPrimaryChunk = new Map<string, SeededChunkRecord>();
      let missingReason: string | undefined;

      for (const dj of assessment.documentJudgments) {
        const record = params.corpusMap.get(dj.documentKey);
        if (!record) {
          missingReason = `Missing authoritative source document '${dj.documentKey}' for tenant '${params.tenantId}'.`;
          break;
        }
        if (record.tenantId !== params.tenantId) {
          missingReason = `Cross-tenant source document '${dj.documentKey}' rejected.`;
          break;
        }
        const matched = selectMatchingChunks(
          record.chunks,
          queryHints,
          params.tenantId,
          record.documentId,
          record.revisionId,
        );
        if (matched.length === 0) {
          missingReason = `No persisted chunks found for '${dj.documentKey}' revision '${record.revisionId}'.`;
          break;
        }

        dj.documentId = record.documentId;
        dj.revisionId = record.revisionId;
        dj.revisionNumber = record.revisionNumber;
        docKeyToPrimaryChunk.set(dj.documentKey, matched[0]!);

        for (const ch of matched) {
          chunkIdsForCase.push(ch.chunkId);
          assessment.chunkJudgments.push({
            chunkId: ch.chunkId,
            documentKey: dj.documentKey,
            documentId: record.documentId,
            revisionId: record.revisionId,
            revisionNumber: record.revisionNumber,
            sequence: ch.sequence,
            grade: dj.grade,
            role: dj.role,
            evidenceLocation: `doc=${dj.documentKey} | rev=${record.revisionNumber} | seq=${ch.sequence}`,
            justification: `Resolved from persisted KnowledgeChunk '${ch.chunkId}' in ${dj.documentKey} rev ${record.revisionNumber}.`,
            reviewStatus: 'pending_human_review',
            proposedBy: 'tier2_corpus_seeder',
            verifiedBy: null,
          });
        }
      }

      if (missingReason) {
        needsRevisionCaseIds.push(assessment.caseId);
        if (caseObj) {
          caseObj.review.status = 'NEEDS_REVISION';
          caseObj.review.notes = missingReason;
        }
        if (ansObj) {
          ansObj.review.status = 'NEEDS_REVISION';
          ansObj.review.notes = missingReason;
        }
        resolved38Cases.push({
          caseId: assessment.caseId,
          documentKeys: docKeys,
          resolvedChunkIds: [],
          status: 'NEEDS_REVISION',
          reason: missingReason,
        });
      } else {
        assessment.evidenceAssessmentStatus = 'assessed_doc_and_chunk';
        if (ansObj) {
          for (const src of ansObj.citationGroundTruth.expectedSources) {
            const primary = docKeyToPrimaryChunk.get(src.documentKey);
            const rec = params.corpusMap.get(src.documentKey);
            if (primary && rec) {
              src.chunkKey = primary.chunkId;
              src.revisionNumber = rec.revisionNumber;
            }
          }
          for (const link of ansObj.citationGroundTruth.claimEvidenceLinks) {
            link.supportingChunkKeys = [...chunkIdsForCase];
          }
          for (const crit of ansObj.criteriaChecks) {
            for (const ref of crit.evidenceRefs) {
              const primary = docKeyToPrimaryChunk.get(ref.documentKey);
              if (primary) {
                ref.chunkKey = primary.chunkId;
                ref.evidenceLocation = `doc=${ref.documentKey} | seq=${primary.sequence}`;
              }
            }
          }
        }
        resolved38Cases.push({
          caseId: assessment.caseId,
          documentKeys: docKeys,
          resolvedChunkIds: chunkIdsForCase,
          status: 'RESOLVED',
        });
      }
    }

    if (assessment.caseId === 'KYN-EVAL-UNA-009' || assessment.caseId === 'KYN-EVAL-UNA-010') {
      const caseObj = caseById.get(assessment.caseId);
      const ansObj = answerById.get(assessment.caseId);
      for (const dj of assessment.documentJudgments) {
        if (dj.revisionId !== null && dj.revisionNumber !== null) {
          continue;
        }
        const record = params.corpusMap.get(dj.documentKey);
        if (!record || record.tenantId !== params.tenantId) {
          const reason = `Cannot establish authoritative active revision for '${dj.documentKey}' in tenant '${params.tenantId}'.`;
          needsRevisionCaseIds.push(assessment.caseId);
          if (caseObj) {
            caseObj.review.status = 'NEEDS_REVISION';
            caseObj.review.notes = reason;
          }
          if (ansObj) {
            ansObj.review.status = 'NEEDS_REVISION';
            ansObj.review.notes = reason;
          }
          revisionDispositions.push({
            caseId: assessment.caseId,
            documentKey: dj.documentKey,
            disposition: 'NEEDS_REVISION',
            documentId: null,
            revisionId: null,
            revisionNumber: null,
            reason,
          });
        } else {
          dj.documentId = record.documentId;
          dj.revisionId = record.revisionId;
          dj.revisionNumber = record.revisionNumber;
          revisionDispositions.push({
            caseId: assessment.caseId,
            documentKey: dj.documentKey,
            disposition: 'RESOLVED',
            documentId: record.documentId,
            revisionId: record.revisionId,
            revisionNumber: record.revisionNumber,
            reason: `Resolved from active DocumentVersion v${record.revisionNumber} of persisted KnowledgeDocument '${record.documentId}'.`,
          });
        }
      }
    }
  }

  const casesStr = JSON.stringify(casesDoc, null, 2);
  const judgmentsStr = JSON.stringify(judgmentsDoc, null, 2);
  const criteriaStr = JSON.stringify(criteriaDoc, null, 2);

  const casesSha = createHash('sha256').update(casesStr, 'utf8').digest('hex');
  const judgmentsSha = createHash('sha256').update(judgmentsStr, 'utf8').digest('hex');
  const criteriaSha = createHash('sha256').update(criteriaStr, 'utf8').digest('hex');

  manifestDoc.artifacts.cases.sha256 = casesSha;
  manifestDoc.artifacts.relevanceJudgments.sha256 = judgmentsSha;
  manifestDoc.artifacts.answerCriteria.sha256 = criteriaSha;
  manifestDoc.bundleHash = createHash('sha256')
    .update(`${casesSha}:${judgmentsSha}:${criteriaSha}`)
    .digest('hex');

  if (params.writeFiles !== false) {
    fs.writeFileSync(casesPath, casesStr, 'utf8');
    fs.writeFileSync(judgmentsPath, judgmentsStr, 'utf8');
    fs.writeFileSync(criteriaPath, criteriaStr, 'utf8');
    fs.writeFileSync(manifestPath, JSON.stringify(manifestDoc, null, 2), 'utf8');
  }

  return {
    tenantId: params.tenantId,
    resolved38Cases,
    revisionDispositions,
    needsRevisionCaseIds,
    manifestBundleHash: manifestDoc.bundleHash,
  };
}

export async function runTier2CorpusSeedAndResolve(
  prisma: PrismaClient,
  params: {
    readonly tenantId: string;
    readonly datasetDir: string;
  },
): Promise<{
  readonly seeding: Awaited<ReturnType<typeof seedTier2CorpusIdempotently>>;
  readonly resolution: Tier2ResolutionResult;
}> {
  const seeding = await seedTier2CorpusIdempotently(prisma, { tenantId: params.tenantId });
  const corpusMap = await loadAuthoritativeCorpusMap(prisma, params.tenantId, seeding.documents);
  const resolution = resolveTier2CasesInDataset({
    datasetDir: params.datasetDir,
    tenantId: params.tenantId,
    corpusMap,
    writeFiles: true,
  });
  return { seeding, resolution };
}
