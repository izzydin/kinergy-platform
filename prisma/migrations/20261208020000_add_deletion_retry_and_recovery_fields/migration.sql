-- Milestone AI-10.8-08: Deletion Retry, Reconciliation, and Recovery Extensions (Part 1: Enum & Columns)

ALTER TYPE "DocumentDeletionJobStatus" ADD VALUE IF NOT EXISTS 'RETRY_PENDING';
ALTER TYPE "DocumentDeletionJobStatus" ADD VALUE IF NOT EXISTS 'MANUAL_INTERVENTION_REQUIRED';

ALTER TABLE "document_deletion_jobs"
  ADD COLUMN IF NOT EXISTS "failure_classification" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "last_attempt_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "next_retry_at" TIMESTAMP(3);

DROP INDEX IF EXISTS "document_deletion_jobs_status_idx";
CREATE INDEX IF NOT EXISTS "document_deletion_jobs_status_next_retry_at_idx"
  ON "document_deletion_jobs"("status", "next_retry_at");
