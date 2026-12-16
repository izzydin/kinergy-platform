import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';

export type TechnicalValidationStatus =
  'TECHNICALLY_VALID' | 'TECHNICALLY_INVALID' | 'NEEDS_REVISION';

export interface PreflightCaseRecord {
  readonly batchNumber: number;
  readonly caseId: string;
  readonly primaryCategory: string;
  readonly category: string;
  readonly partition: string;
  readonly language: string;
  readonly expectedAnswerability: string;
  readonly description: string;
  readonly expectedAnswer: string;
  readonly groundTruthEvidence: readonly string[];
  readonly sourceDocuments: readonly {
    readonly documentKey: string;
    readonly documentId: string | null;
    readonly revisionId: string | null;
    readonly revisionNumber: number | null;
    readonly grade: number;
  }[];
  readonly chunkReferences: readonly {
    readonly chunkId: string;
    readonly documentKey: string;
    readonly revisionNumber: number;
    readonly grade: number;
  }[];
  readonly evaluationCriteria: readonly string[];
  readonly currentReviewStatus: string;
  readonly technicalValidationStatus: TechnicalValidationStatus;
  readonly issues: readonly string[];
}

export interface PreflightReport {
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly bundleHash: string;
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly totalCases: number;
  readonly uniqueCaseIds: number;
  readonly duplicateCaseIds: readonly string[];
  readonly technicallyValidCount: number;
  readonly technicallyInvalidCount: number;
  readonly needsRevisionCount: number;
  readonly cases: readonly PreflightCaseRecord[];
}

export interface AuthoritativeDbChunk {
  readonly id: string;
  readonly tenantId: string;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly sequence: number;
}

export interface AuthoritativeDbVersion {
  readonly id: string;
  readonly documentId: string;
  readonly versionNumber: number;
  readonly status: string;
}

export interface AuthoritativeDbDoc {
  readonly id: string;
  readonly tenantId: string;
  readonly title: string;
  readonly lifecycleStatus: string;
}

export interface PreflightDbSnapshot {
  readonly docsById: ReadonlyMap<string, AuthoritativeDbDoc>;
  readonly versionsById: ReadonlyMap<string, AuthoritativeDbVersion>;
  readonly chunksById: ReadonlyMap<string, AuthoritativeDbChunk>;
}

export async function loadPreflightDbSnapshot(
  prisma: PrismaClient,
  tenantId: string,
): Promise<PreflightDbSnapshot> {
  const docs = await prisma.knowledgeDocument.findMany({
    where: { tenantId },
    select: { id: true, tenantId: true, title: true, lifecycleStatus: true },
  });
  const versions = await prisma.documentVersion.findMany({
    where: { document: { tenantId } },
    select: { id: true, documentId: true, versionNumber: true, status: true },
  });
  const chunks = await prisma.knowledgeChunk.findMany({
    where: { tenantId },
    select: {
      id: true,
      tenantId: true,
      documentId: true,
      documentVersionId: true,
      sequence: true,
    },
  });

  return {
    docsById: new Map(docs.map((d) => [d.id, d])),
    versionsById: new Map(versions.map((v) => [v.id, v])),
    chunksById: new Map(chunks.map((c) => [c.id, c])),
  };
}

interface RawCase {
  caseId?: string;
  primaryCategory?: string;
  category?: string;
  partition?: string;
  language?: string;
  expectedAnswerability?: string;
  query?: string;
  review?: { status?: string };
}

interface RawAssessment {
  caseId: string;
  corpusTier?: string;
  evidenceAssessmentStatus?: string;
  documentJudgments?: Array<{
    documentKey: string;
    documentId: string | null;
    revisionId: string | null;
    revisionNumber: number | null;
    grade: number;
  }>;
  chunkJudgments?: Array<{
    chunkId: string;
    documentKey: string;
    documentId: string | null;
    revisionId: string | null;
    revisionNumber: number;
    grade: number;
    justification?: string;
  }>;
}

interface RawAnswerCase {
  caseId: string;
  answerability?: { status?: string; abstentionExpected?: boolean };
  generationGroundTruth?: {
    referenceSummary?: string;
    evaluationCriteria?: string[];
    requiredClaims?: string[];
  };
  citationGroundTruth?: {
    expectedSources?: Array<{
      documentKey: string;
      revisionNumber: number;
      chunkKey: string;
    }>;
  };
}

export function runDeterministicPreflight(params: {
  readonly datasetDir: string;
  readonly tenantId: string;
  readonly dbSnapshot?: PreflightDbSnapshot;
}): PreflightReport {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(params.datasetDir, 'dataset-manifest.json'), 'utf8'),
  ) as { datasetId: string; version: string; bundleHash: string };
  const cases = (
    JSON.parse(fs.readFileSync(path.join(params.datasetDir, 'cases.json'), 'utf8')) as {
      cases: RawCase[];
    }
  ).cases;
  const assessments = (
    JSON.parse(
      fs.readFileSync(path.join(params.datasetDir, 'relevance-judgments.json'), 'utf8'),
    ) as { caseAssessments: RawAssessment[] }
  ).caseAssessments;
  const answers = (
    JSON.parse(fs.readFileSync(path.join(params.datasetDir, 'answer-criteria.json'), 'utf8')) as {
      answerCases: RawAnswerCase[];
    }
  ).answerCases;

  const seenIds = new Set<string>();
  const duplicateCaseIds: string[] = [];
  for (const c of cases) {
    if (c.caseId) {
      if (seenIds.has(c.caseId)) duplicateCaseIds.push(c.caseId);
      seenIds.add(c.caseId);
    }
  }

  const assessmentByCase = new Map(assessments.map((a) => [a.caseId, a]));
  const answerByCase = new Map(answers.map((a) => [a.caseId, a]));

  let technicallyValidCount = 0;
  let technicallyInvalidCount = 0;
  let needsRevisionCount = 0;
  const records: PreflightCaseRecord[] = [];

  cases.forEach((c, idx) => {
    const caseId = c.caseId ?? `MISSING_ID_${idx}`;
    const rel = assessmentByCase.get(caseId);
    const ans = answerByCase.get(caseId);
    const invalidIssues: string[] = [];
    const revisionIssues: string[] = [];

    // 1. Required fields
    if (
      !c.caseId ||
      !c.query?.trim() ||
      !c.primaryCategory ||
      !c.language ||
      !c.partition ||
      !c.expectedAnswerability
    ) {
      invalidIssues.push('missing_required_case_fields');
    }
    // 9. Duplicate IDs
    if (duplicateCaseIds.includes(caseId)) {
      invalidIssues.push('duplicate_case_id');
    }

    // 7 & 8. Ground-truth & evaluation criteria consistency
    const criteria = ans?.generationGroundTruth?.evaluationCriteria ?? [];
    const referenceSummary = ans?.generationGroundTruth?.referenceSummary ?? '';
    if (!ans || criteria.length === 0 || !referenceSummary.trim()) {
      invalidIssues.push('missing_evaluation_criteria_or_reference_summary');
    }
    if (ans?.answerability && c.expectedAnswerability) {
      const expAbstain = c.expectedAnswerability === 'unanswerable';
      if (expAbstain !== Boolean(ans.answerability.abstentionExpected)) {
        invalidIssues.push('conflicting_answerability_and_abstention_flag');
      }
    }

    const docJudgments = rel?.documentJudgments ?? [];
    const chunkJudgments = rel?.chunkJudgments ?? [];
    const isControlled = rel?.corpusTier === 'controlled';

    if (rel?.evidenceAssessmentStatus === 'assessed_doc_pending_chunk_seeding') {
      revisionIssues.push('assessed_doc_pending_chunk_seeding');
    }

    // 2, 3, 6. Source document, revision validity, tenant consistency
    for (const dj of docJudgments) {
      if (dj.documentId === null || dj.revisionId === null || dj.revisionNumber === null) {
        revisionIssues.push(`missing_document_or_revision_ref:${dj.documentKey}`);
        continue;
      }
      if (!isControlled && params.dbSnapshot) {
        const dbDoc = params.dbSnapshot.docsById.get(dj.documentId);
        if (!dbDoc) {
          invalidIssues.push(`orphaned_document_id:${dj.documentKey}`);
        } else if (dbDoc.tenantId !== params.tenantId) {
          invalidIssues.push(`cross_tenant_document:${dj.documentKey}`);
        }
        const dbVer = params.dbSnapshot.versionsById.get(dj.revisionId);
        if (!dbVer) {
          invalidIssues.push(`orphaned_revision_id:${dj.documentKey}`);
        } else if (
          dbVer.documentId !== dj.documentId ||
          dbVer.versionNumber !== dj.revisionNumber
        ) {
          invalidIssues.push(`revision_document_mismatch:${dj.documentKey}`);
        }
      }
    }

    // 4, 5, 6, 10. Chunk existence, chunk-to-doc, tenant consistency, expectedSources
    for (const cj of chunkJudgments) {
      if (!cj.chunkId || !cj.documentId || !cj.revisionId) {
        invalidIssues.push(`incomplete_chunk_judgment:${cj.documentKey}`);
        continue;
      }
      if (!isControlled && params.dbSnapshot) {
        const dbChunk = params.dbSnapshot.chunksById.get(cj.chunkId);
        if (!dbChunk) {
          invalidIssues.push(`orphaned_chunk_id:${cj.chunkId}`);
        } else {
          if (dbChunk.tenantId !== params.tenantId) {
            invalidIssues.push(`cross_tenant_chunk:${cj.chunkId}`);
          }
          if (dbChunk.documentId !== cj.documentId || dbChunk.documentVersionId !== cj.revisionId) {
            invalidIssues.push(`chunk_document_or_revision_mismatch:${cj.chunkId}`);
          }
        }
      }
    }

    for (const es of ans?.citationGroundTruth?.expectedSources ?? []) {
      if (es.chunkKey.startsWith('pending_chunk_seeding:')) {
        revisionIssues.push(`unresolved_expected_source:${es.documentKey}`);
      } else if (
        !isControlled &&
        params.dbSnapshot &&
        !params.dbSnapshot.chunksById.has(es.chunkKey)
      ) {
        invalidIssues.push(`orphaned_expected_source_chunk:${es.chunkKey}`);
      }
    }

    if (
      c.expectedAnswerability === 'answerable' &&
      docJudgments.filter((d) => d.grade >= 2).length === 0
    ) {
      invalidIssues.push('answerable_missing_relevant_evidence');
    }

    let status: TechnicalValidationStatus = 'TECHNICALLY_VALID';
    if (invalidIssues.length > 0) {
      status = 'TECHNICALLY_INVALID';
      technicallyInvalidCount++;
    } else if (revisionIssues.length > 0) {
      status = 'NEEDS_REVISION';
      needsRevisionCount++;
    } else {
      technicallyValidCount++;
    }

    records.push({
      batchNumber: Math.floor(idx / 10) + 1,
      caseId,
      primaryCategory: c.primaryCategory ?? 'unknown',
      category: c.category ?? 'unknown',
      partition: c.partition ?? 'unknown',
      language: c.language ?? 'unknown',
      expectedAnswerability: c.expectedAnswerability ?? 'unknown',
      description: c.query ?? '',
      expectedAnswer: referenceSummary,
      groundTruthEvidence: chunkJudgments.map(
        (ch) =>
          `${ch.documentKey} rev=${ch.revisionNumber} chunk=${ch.chunkId} (grade=${ch.grade})`,
      ),
      sourceDocuments: docJudgments.map((d) => ({
        documentKey: d.documentKey,
        documentId: d.documentId,
        revisionId: d.revisionId,
        revisionNumber: d.revisionNumber,
        grade: d.grade,
      })),
      chunkReferences: chunkJudgments.map((ch) => ({
        chunkId: ch.chunkId,
        documentKey: ch.documentKey,
        revisionNumber: ch.revisionNumber,
        grade: ch.grade,
      })),
      evaluationCriteria: criteria,
      currentReviewStatus: c.review?.status ?? 'draft',
      technicalValidationStatus: status,
      issues: [...invalidIssues, ...revisionIssues],
    });
  });

  return {
    datasetId: manifest.datasetId,
    datasetVersion: manifest.version,
    bundleHash: manifest.bundleHash,
    tenantId: params.tenantId,
    generatedAt: new Date().toISOString(),
    totalCases: records.length,
    uniqueCaseIds: seenIds.size,
    duplicateCaseIds,
    technicallyValidCount,
    technicallyInvalidCount,
    needsRevisionCount,
    cases: records,
  };
}
