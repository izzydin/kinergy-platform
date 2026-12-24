-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.1 (Migration B — Enforce)
-- Restricted Legacy Appointment Ownership Boundary (Option C)
--
-- Enforces at PostgreSQL level that:
--   - UNRESOLVED appointments MUST have tenant_id IS NULL
--   - VERIFIED / RECONCILED appointments MUST have non-empty tenant_id
--
-- Deploy ONLY after Migration A and after tenant-scoped application writers
-- are deployed and legacy writers are drained.
-- ==============================================================================

ALTER TABLE "appointments"
  ADD CONSTRAINT "chk_appointments_ownership_tenant"
  CHECK (
    ("ownership_status" = 'UNRESOLVED' AND "tenant_id" IS NULL)
    OR
    ("ownership_status" IN ('VERIFIED', 'RECONCILED') AND "tenant_id" IS NOT NULL AND btrim("tenant_id") <> '')
  );
