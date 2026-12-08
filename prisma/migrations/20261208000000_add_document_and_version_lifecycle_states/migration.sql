-- Milestone AI-10.8-04: Document Lifecycle and Version Governance

CREATE TYPE "DocumentLifecycleStatus" AS ENUM (
  'ACTIVE',
  'ARCHIVED',
  'DELETION_PENDING',
  'DELETION_IN_PROGRESS',
  'DELETION_FAILED',
  'DELETED'
);

CREATE TYPE "DocumentVersionStatus" AS ENUM (
  'PENDING',
  'ACTIVE',
  'INACTIVE',
  'DELETED'
);

ALTER TABLE "knowledge_documents"
  ADD COLUMN IF NOT EXISTS "lifecycle_status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS "active_version_id" TEXT,
  ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMP(3);

-- Backfill lifecycle_status for existing soft-deleted documents
UPDATE "knowledge_documents"
SET "lifecycle_status" = 'DELETION_PENDING'
WHERE "deleted_at" IS NOT NULL AND "lifecycle_status" = 'ACTIVE';

-- Backfill active_version_id for existing active documents whose current version is READY
UPDATE "knowledge_documents" kd
SET "active_version_id" = kd."current_version_id"
WHERE kd."deleted_at" IS NULL
  AND kd."current_version_id" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "ingestion_jobs" ij
    WHERE ij."document_version_id" = kd."current_version_id"
      AND ij."status" = 'READY'
  );

ALTER TABLE "document_versions"
  ADD COLUMN IF NOT EXISTS "status" "DocumentVersionStatus" NOT NULL DEFAULT 'ACTIVE';

-- Enforce at most one ACTIVE version per document at the database level
CREATE UNIQUE INDEX IF NOT EXISTS "uq_document_single_active_version"
  ON "document_versions"("document_id")
  WHERE "status" = 'ACTIVE';

CREATE INDEX IF NOT EXISTS "knowledge_documents_tenant_id_lifecycle_status_idx"
  ON "knowledge_documents"("tenant_id", "lifecycle_status");

CREATE INDEX IF NOT EXISTS "document_versions_document_id_status_idx"
  ON "document_versions"("document_id", "status");
