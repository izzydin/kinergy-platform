-- ==============================================================================
-- AI-OPTIONAL-PRO-05B.4.1 (RecurrenceSeries Enforce Migration)
--
-- Enforces at PostgreSQL level that:
--   - UNRESOLVED and RECONCILIATION_REQUIRED series MUST have tenant_id IS NULL
--   - VERIFIED and RECONCILED series MUST have non-null, non-blank tenant_id
--
-- Deploy ONLY after 20261224000000_add_recurrence_series_ownership_expand and
-- after any historical series reconciliation is completed.
-- ==============================================================================

ALTER TABLE "recurrence_series"
  ADD CONSTRAINT "chk_recurrence_series_ownership_tenant"
  CHECK (
    (
      "ownership_status" IN ('UNRESOLVED', 'RECONCILIATION_REQUIRED')
      AND "tenant_id" IS NULL
    )
    OR
    (
      "ownership_status" IN ('VERIFIED', 'RECONCILED')
      AND "tenant_id" IS NOT NULL
      AND btrim("tenant_id") <> ''
    )
  );
