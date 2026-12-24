-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.4.3-R3.1 (Migration A — Expand, Portable)
-- Restricted Legacy Appointment Ownership Boundary (Option C)
--
-- 1. Executes atomically inside an explicit PostgreSQL transaction.
-- 2. Portable across empty, development, staging, and production databases
--    (no hardcoded row counts, appointment IDs, user IDs, or tenant IDs).
-- 3. Adds LegacyOwnershipStatus enum, nullable tenant_id, non-null
--    ownership_status (default VERIFIED), and nullable legacy_practitioner_label.
-- 4. Backfills VERIFIED rows strictly via authoritative evidence:
--      appointments.therapist_id -> users.id with non-empty users.tenant_id.
--    Preserves all other rows as UNRESOLVED with tenant_id = NULL and
--    legacy_practitioner_label = therapist_id without modifying therapist_id,
--    treatment_sessions, sales, payments, or receipts.
-- 5. Does NOT add chk_appointments_ownership_tenant (deferred to Migration B).
-- ==============================================================================

BEGIN;

CREATE TYPE "LegacyOwnershipStatus" AS ENUM ('VERIFIED', 'UNRESOLVED', 'RECONCILED');

ALTER TABLE "appointments"
  ADD COLUMN "tenant_id" TEXT,
  ADD COLUMN "ownership_status" "LegacyOwnershipStatus" NOT NULL DEFAULT 'VERIFIED',
  ADD COLUMN "legacy_practitioner_label" TEXT;

CREATE INDEX "appointments_tenant_id_ownership_status_start_time_end_time_idx"
  ON "appointments"("tenant_id", "ownership_status", "start_time", "end_time");

DO $$
DECLARE
  v_total_before INTEGER;
  v_total_after INTEGER;
  v_post_verified_count INTEGER;
  v_post_unresolved_count INTEGER;
  v_invalid_post_backfill_count INTEGER;
BEGIN
  -- 1. Record pre-backfill appointment row count
  SELECT COUNT(*)::INTEGER
  INTO v_total_before
  FROM "appointments";

  -- 2. Classify appointments with authoritative user->tenant evidence as VERIFIED
  UPDATE "appointments" a
  SET
    "tenant_id" = u."tenant_id",
    "ownership_status" = 'VERIFIED',
    "legacy_practitioner_label" = NULL
  FROM "users" u
  WHERE a."therapist_id" = u."id"
    AND u."tenant_id" IS NOT NULL
    AND btrim(u."tenant_id") <> '';

  -- 3. Preserve appointments without authoritative tenant evidence as UNRESOLVED
  UPDATE "appointments" a
  SET
    "tenant_id" = NULL,
    "ownership_status" = 'UNRESOLVED',
    "legacy_practitioner_label" = a."therapist_id"
  WHERE NOT EXISTS (
    SELECT 1
    FROM "users" u
    WHERE u."id" = a."therapist_id"
      AND u."tenant_id" IS NOT NULL
      AND btrim(u."tenant_id") <> ''
  );

  -- 4. Portable post-backfill invariant assertions
  SELECT
    COUNT(*)::INTEGER,
    COUNT(*) FILTER (
      WHERE "ownership_status" = 'VERIFIED'
        AND "tenant_id" IS NOT NULL
        AND btrim("tenant_id") <> ''
        AND "legacy_practitioner_label" IS NULL
    )::INTEGER,
    COUNT(*) FILTER (
      WHERE "ownership_status" = 'UNRESOLVED'
        AND "tenant_id" IS NULL
        AND "legacy_practitioner_label" IS NOT DISTINCT FROM "therapist_id"
    )::INTEGER,
    COUNT(*) FILTER (
      WHERE ("ownership_status" = 'VERIFIED' AND ("tenant_id" IS NULL OR btrim("tenant_id") = '' OR "legacy_practitioner_label" IS NOT NULL))
         OR ("ownership_status" = 'UNRESOLVED' AND ("tenant_id" IS NOT NULL OR "legacy_practitioner_label" IS DISTINCT FROM "therapist_id"))
         OR ("ownership_status" = 'RECONCILED')
    )::INTEGER
  INTO
    v_total_after,
    v_post_verified_count,
    v_post_unresolved_count,
    v_invalid_post_backfill_count
  FROM "appointments";

  IF v_total_after <> v_total_before THEN
    RAISE EXCEPTION 'Aborting PRO-05B Expand: appointment row count changed during backfill (before=%, after=%).',
      v_total_before, v_total_after;
  END IF;

  IF (v_post_verified_count + v_post_unresolved_count) <> v_total_after OR v_invalid_post_backfill_count > 0 THEN
    RAISE EXCEPTION 'Aborting PRO-05B Expand: post-backfill invariant failure (total=%, verified=%, unresolved=%, invalid=%).',
      v_total_after, v_post_verified_count, v_post_unresolved_count, v_invalid_post_backfill_count;
  END IF;
END $$;

COMMIT;
