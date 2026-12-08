-- Milestone AI-10.8-05: Secure Document Deletion Orchestration

CREATE TYPE "DocumentDeletionJobStatus" AS ENUM (
  'ACCEPTED',
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'PARTIAL_FAILED'
);

ALTER TABLE "knowledge_documents"
  ADD COLUMN IF NOT EXISTS "legal_hold" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "hold_reason" TEXT;

CREATE TABLE IF NOT EXISTS "document_deletion_jobs" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "requested_by" TEXT NOT NULL,
  "correlation_id" VARCHAR(128) NOT NULL,
  "status" "DocumentDeletionJobStatus" NOT NULL DEFAULT 'ACCEPTED',
  "deletion_scope" VARCHAR(64) NOT NULL DEFAULT 'FULL_DOCUMENT',
  "target_version_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "vectors_cleaned" BOOLEAN NOT NULL DEFAULT false,
  "chunks_cleaned" BOOLEAN NOT NULL DEFAULT false,
  "storage_cleaned" BOOLEAN NOT NULL DEFAULT false,
  "citations_redacted" BOOLEAN NOT NULL DEFAULT false,
  "last_error_code" VARCHAR(100),
  "last_error_message" TEXT,
  "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at" TIMESTAMP(3),
  "completed_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "document_deletion_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "document_deletion_jobs_tenant_id_document_id_idx"
  ON "document_deletion_jobs"("tenant_id", "document_id");

CREATE INDEX IF NOT EXISTS "document_deletion_jobs_status_idx"
  ON "document_deletion_jobs"("status");

-- Idempotency guarantee: at most one non-completed deletion job per document per tenant
CREATE UNIQUE INDEX IF NOT EXISTS "uq_active_deletion_job_per_doc"
  ON "document_deletion_jobs"("tenant_id", "document_id")
  WHERE "status" IN ('ACCEPTED', 'IN_PROGRESS', 'FAILED', 'PARTIAL_FAILED');
