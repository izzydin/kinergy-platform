import { PrismaClient } from '@prisma/client';
import { ExtractedDocumentReference } from '../../../../domain/services/document-reference-extractor';
import { VisibilityScope } from '../../../../domain/enums/visibility-scope.enum';
import {
  IDocumentReferenceResolverPort,
  ResolvedDocumentReference,
} from '../../../../ports/outbound/document-reference-resolver.port';

interface RawResolvedDocumentRow {
  id: string;
  title: string;
  lifecycle_status: string;
  approval_status: string;
  visibility_scope: string;
  active_version_id: string | null;
  latest_job_status: string | null;
  version_number: number | null;
  original_file_name: string | null;
  chunk_count: number;
  active_embedding_count: number;
}

/**
 * Authoritative PostgreSQL/Prisma implementation of IDocumentReferenceResolverPort.
 * Enforces strict tenant isolation (`tenant_id = $1 AND deleted_at IS NULL`) and
 * inspects document approval, visibility scope, ingestion status, active revision,
 * chunks, and active index-generation embeddings.
 */
export class PrismaDocumentReferenceResolver implements IDocumentReferenceResolverPort {
  constructor(private readonly prisma: PrismaClient) {}

  public async resolveByReference(
    tenantId: string,
    reference: ExtractedDocumentReference,
    allowedVisibilityScopes: readonly VisibilityScope[],
  ): Promise<ResolvedDocumentReference> {
    const cleanTenantId = tenantId.trim();
    if (!cleanTenantId) {
      return { reference, status: 'NOT_FOUND' };
    }

    const row = await this.findCandidateDocument(cleanTenantId, reference);
    if (!row) {
      return { reference, status: 'NOT_FOUND' };
    }

    const isAllowedScope = allowedVisibilityScopes.includes(
      row.visibility_scope as VisibilityScope,
    );
    const isActiveApproved =
      row.lifecycle_status === 'ACTIVE' && row.approval_status === 'APPROVED_FOR_RAG';

    if (!isAllowedScope || !isActiveApproved) {
      return {
        reference,
        status: 'INACCESSIBLE',
        documentId: row.id,
      };
    }

    if (row.active_version_id && row.chunk_count > 0 && row.active_embedding_count > 0) {
      return {
        reference,
        status: 'INDEXED',
        documentId: row.id,
        activeVersionId: row.active_version_id,
        title: row.title,
        originalFileName: row.original_file_name,
        visibilityScope: row.visibility_scope as VisibilityScope,
        versionNumber: row.version_number,
        chunkCount: row.chunk_count,
      };
    }

    if (row.active_version_id && row.chunk_count === 0) {
      if (row.latest_job_status === 'FAILED' || row.latest_job_status === 'CANCELLED') {
        return {
          reference,
          status: 'INDEXING_FAILED',
          documentId: row.id,
          title: row.title,
        };
      }
      if (
        row.latest_job_status === 'UPLOADED' ||
        row.latest_job_status === 'VALIDATING' ||
        row.latest_job_status === 'PROCESSING' ||
        row.latest_job_status === 'CHUNKING' ||
        row.latest_job_status === 'INDEXING'
      ) {
        return {
          reference,
          status: 'PROCESSING',
          documentId: row.id,
          title: row.title,
        };
      }
      return {
        reference,
        status: 'NO_CONTENT',
        documentId: row.id,
        activeVersionId: row.active_version_id,
        title: row.title,
        originalFileName: row.original_file_name,
        chunkCount: 0,
      };
    }

    if (row.latest_job_status === 'FAILED' || row.latest_job_status === 'CANCELLED') {
      return {
        reference,
        status: 'INDEXING_FAILED',
        documentId: row.id,
        title: row.title,
      };
    }

    if (
      row.latest_job_status === 'UPLOADED' ||
      row.latest_job_status === 'VALIDATING' ||
      row.latest_job_status === 'PROCESSING' ||
      row.latest_job_status === 'CHUNKING' ||
      row.latest_job_status === 'INDEXING'
    ) {
      return {
        reference,
        status: 'PROCESSING',
        documentId: row.id,
        title: row.title,
      };
    }

    return {
      reference,
      status: 'NO_CONTENT',
      documentId: row.id,
      activeVersionId: row.active_version_id,
      title: row.title,
      originalFileName: row.original_file_name,
      chunkCount: row.chunk_count,
    };
  }

  private async findCandidateDocument(
    tenantId: string,
    reference: ExtractedDocumentReference,
  ): Promise<RawResolvedDocumentRow | null> {
    let matchPredicate: string;
    if (reference.kind === 'UUID') {
      matchPredicate = `kd."id" = $2`;
    } else if (reference.kind === 'FILENAME') {
      matchPredicate = `EXISTS (
        SELECT 1 FROM "document_versions" dv_match
        WHERE dv_match."document_id" = kd."id"
          AND LOWER(dv_match."original_file_name") = LOWER($2)
      )`;
    } else {
      matchPredicate = `(
        LOWER(kd."title") LIKE '%' || LOWER($2) || '%'
        OR EXISTS (
          SELECT 1 FROM "document_versions" dv_match
          WHERE dv_match."document_id" = kd."id"
            AND LOWER(dv_match."original_file_name") LIKE '%' || LOWER($2) || '%'
        )
        OR EXISTS (
          SELECT 1 FROM "knowledge_chunks" kc_match
          WHERE kc_match."document_id" = kd."id"
            AND kc_match."tenant_id" = $1
            AND kc_match."content" ILIKE '%' || $2 || '%'
        )
      )`;
    }

    const sql = `
      SELECT
        kd."id" AS "id",
        kd."title" AS "title",
        kd."lifecycle_status"::text AS "lifecycle_status",
        kd."approval_status"::text AS "approval_status",
        kd."visibility_scope"::text AS "visibility_scope",
        kd."active_version_id" AS "active_version_id",
        (
          SELECT ij."status"::text
          FROM "ingestion_jobs" ij
          WHERE ij."document_id" = kd."id" AND ij."tenant_id" = $1
          ORDER BY ij."created_at" DESC
          LIMIT 1
        ) AS "latest_job_status",
        dv."version_number" AS "version_number",
        dv."original_file_name" AS "original_file_name",
        COALESCE((
          SELECT COUNT(*)::int
          FROM "knowledge_chunks" kc
          WHERE kc."document_id" = kd."id"
            AND kc."tenant_id" = $1
            AND (kd."active_version_id" IS NULL OR kc."document_version_id" = kd."active_version_id")
        ), 0) AS "chunk_count",
        COALESCE((
          SELECT COUNT(*)::int
          FROM "document_embeddings" de
          JOIN "index_generations" ig ON ig."id" = de."index_generation_id"
          WHERE de."document_id" = kd."id"
            AND ig."tenant_id" = $1
            AND ig."status" = 'ACTIVE'
            AND (kd."active_version_id" IS NULL OR de."document_version_id" = kd."active_version_id")
        ), 0) AS "active_embedding_count"
      FROM "knowledge_documents" kd
      LEFT JOIN "document_versions" dv ON dv."id" = COALESCE(kd."active_version_id", kd."current_version_id")
      WHERE kd."tenant_id" = $1
        AND kd."deleted_at" IS NULL
        AND ${matchPredicate}
      ORDER BY (kd."active_version_id" IS NOT NULL) DESC, kd."created_at" DESC
      LIMIT 1
    `;

    const rows = await this.prisma.$queryRawUnsafe<RawResolvedDocumentRow[]>(
      sql,
      tenantId,
      reference.normalized,
    );
    return rows[0] ?? null;
  }
}
