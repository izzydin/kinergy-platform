-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.4.4.1 — Recurrence Occurrence Uniqueness Migration
--
-- 1. Executes atomically inside an explicit PostgreSQL transaction.
-- 2. Portable across all environments (no hardcoded row counts, IDs, or tenants).
-- 3. Fails closed before DDL if duplicate non-null (series_id, occurrence_index)
--    groups exist or if any series-linked appointment has NULL occurrence_index.
-- 4. Creates ordinary PostgreSQL unique index (NULLS DISTINCT by default)
--    compatible with Prisma @@unique([seriesId, occurrenceIndex]).
-- 5. Enforces CHECK ("series_id" IS NULL OR "occurrence_index" IS NOT NULL)
--    while preserving standalone appointments where both columns are NULL.
-- 6. Locking note: CREATE UNIQUE INDEX (non-concurrent) acquires SHARE lock and
--    ALTER TABLE ... ADD CONSTRAINT acquires ACCESS EXCLUSIVE lock briefly on
--    appointments during the migration transaction.
-- ==============================================================================

BEGIN;

DO $$
DECLARE
  v_duplicate_group_count INTEGER;
  v_null_occurrence_count INTEGER;
BEGIN
  SELECT COUNT(*)::INTEGER
  INTO v_duplicate_group_count
  FROM (
    SELECT "series_id", "occurrence_index"
    FROM "appointments"
    WHERE "series_id" IS NOT NULL
      AND "occurrence_index" IS NOT NULL
    GROUP BY "series_id", "occurrence_index"
    HAVING COUNT(*) > 1
  ) dup;

  IF v_duplicate_group_count > 0 THEN
    RAISE EXCEPTION 'Aborting recurrence occurrence uniqueness migration: % duplicate (series_id, occurrence_index) group(s) exist in appointments.',
      v_duplicate_group_count;
  END IF;

  SELECT COUNT(*)::INTEGER
  INTO v_null_occurrence_count
  FROM "appointments"
  WHERE "series_id" IS NOT NULL
    AND "occurrence_index" IS NULL;

  IF v_null_occurrence_count > 0 THEN
    RAISE EXCEPTION 'Aborting recurrence occurrence uniqueness migration: % series-linked appointment(s) have NULL occurrence_index.',
      v_null_occurrence_count;
  END IF;
END $$;

CREATE UNIQUE INDEX "appointments_series_id_occurrence_index_key"
  ON "appointments"("series_id", "occurrence_index");

ALTER TABLE "appointments"
  ADD CONSTRAINT "chk_appointments_series_occurrence_index"
  CHECK ("series_id" IS NULL OR "occurrence_index" IS NOT NULL);

COMMIT;
