-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.4.1 (RecurrenceSeries Expand Migration)
--
-- 1. Executes atomically inside an explicit PostgreSQL transaction.
-- 2. Introduces RecurrenceOwnershipStatus enum with four states:
--      VERIFIED, UNRESOLVED, RECONCILED, RECONCILIATION_REQUIRED.
-- 3. Adds nullable tenant_id, non-null fail-closed ownership_status
--    (DEFAULT 'UNRESOLVED'), and nullable audit-only created_by.
-- 4. Adds tenant-scoped composite indexes on recurrence_series.
-- 5. Preserves all existing recurrence_series rows as UNRESOLVED with
--    tenant_id = NULL without inferring ownership from clients, rooms, or
--    child appointments, and without altering appointments/treatment_sessions.
-- 6. Does NOT add chk_recurrence_series_ownership_tenant (deferred to
--    20261224000001_enforce_recurrence_series_ownership_check).
-- ==============================================================================

BEGIN;

CREATE TYPE "RecurrenceOwnershipStatus" AS ENUM (
  'VERIFIED',
  'UNRESOLVED',
  'RECONCILED',
  'RECONCILIATION_REQUIRED'
);

ALTER TABLE "recurrence_series"
  ADD COLUMN "tenant_id" TEXT,
  ADD COLUMN "ownership_status" "RecurrenceOwnershipStatus" NOT NULL DEFAULT 'UNRESOLVED',
  ADD COLUMN "created_by" TEXT;

CREATE INDEX "recurrence_series_tenant_id_ownership_status_status_idx"
  ON "recurrence_series"("tenant_id", "ownership_status", "status");

CREATE INDEX "recurrence_series_tenant_id_client_id_status_idx"
  ON "recurrence_series"("tenant_id", "client_id", "status");

DO $$
DECLARE
  v_invalid_historical_count INTEGER;
BEGIN
  -- Defensive post-expand invariant check: all pre-existing rows must remain
  -- fail-closed as UNRESOLVED with tenant_id IS NULL and created_by IS NULL.
  SELECT COUNT(*)::INTEGER
  INTO v_invalid_historical_count
  FROM "recurrence_series"
  WHERE "ownership_status" <> 'UNRESOLVED'
     OR "tenant_id" IS NOT NULL
     OR "created_by" IS NOT NULL;

  IF v_invalid_historical_count > 0 THEN
    RAISE EXCEPTION 'Aborting PRO-05B.4.1 Expand: % recurrence_series row(s) violated fail-closed historical defaults.', v_invalid_historical_count;
  END IF;
END $$;

COMMIT;
