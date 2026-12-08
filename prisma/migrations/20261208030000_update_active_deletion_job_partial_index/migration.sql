-- Milestone AI-10.8-08: Deletion Retry, Reconciliation, and Recovery Extensions (Part 2: Partial Unique Index)

DROP INDEX IF EXISTS "uq_active_deletion_job_per_doc";
CREATE UNIQUE INDEX IF NOT EXISTS "uq_active_deletion_job_per_doc"
  ON "document_deletion_jobs"("tenant_id", "document_id")
  WHERE "status" IN (
    'ACCEPTED',
    'IN_PROGRESS',
    'RETRY_PENDING',
    'FAILED',
    'PARTIAL_FAILED',
    'MANUAL_INTERVENTION_REQUIRED'
  );
