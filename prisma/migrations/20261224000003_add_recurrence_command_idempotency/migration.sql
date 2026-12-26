-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.4.5.3 — Recurrence Command Idempotency Migration
--
-- 1. Introduces RecurrenceCommandOperationType and
--    RecurrenceCommandIdempotencyStatus enums.
-- 2. Creates recurrence_command_idempotency table scoped by
--    (tenant_id, operation_type, idempotency_key).
-- 3. Stores deterministic request_fingerprint, status, and result_json for
--    atomic replay and concurrency protection inside SchedulingUnitOfWork.
-- ==============================================================================

BEGIN;

CREATE TYPE "RecurrenceCommandOperationType" AS ENUM (
  'CREATE_RECURRENCE_SERIES',
  'EDIT_FUTURE_OCCURRENCES'
);

CREATE TYPE "RecurrenceCommandIdempotencyStatus" AS ENUM (
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'OUTCOME_UNKNOWN'
);

CREATE TABLE "recurrence_command_idempotency" (
  "id" TEXT NOT NULL,
  "tenant_id" VARCHAR(128) NOT NULL,
  "operation_type" "RecurrenceCommandOperationType" NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "request_fingerprint" VARCHAR(128) NOT NULL,
  "status" "RecurrenceCommandIdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
  "result_json" JSONB,
  "error_code" VARCHAR(64),
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "completed_at" TIMESTAMPTZ(3),
  CONSTRAINT "recurrence_command_idempotency_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "uq_recurrence_cmd_idempotency_scope"
  ON "recurrence_command_idempotency"("tenant_id", "operation_type", "idempotency_key");

CREATE INDEX "idx_recurrence_cmd_idem_tenant_status"
  ON "recurrence_command_idempotency"("tenant_id", "status", "created_at");

COMMIT;
