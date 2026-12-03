-- CreateEnum
CREATE TYPE "SecurityAuditActorType" AS ENUM ('USER', 'ADMIN', 'WORKER', 'SYSTEM', 'ANONYMOUS');

-- CreateEnum
CREATE TYPE "SecurityAuditOutcome" AS ENUM ('SUCCESS', 'DENIED', 'REJECTED', 'FAILED');

-- CreateEnum
CREATE TYPE "SecurityAuditSourceChannel" AS ENUM ('API', 'WORKER', 'SYSTEM');

-- CreateTable
CREATE TABLE "security_audit_events" (
    "id" UUID NOT NULL,
    "event_type" VARCHAR(80) NOT NULL,
    "schema_version" VARCHAR(16) NOT NULL DEFAULT '1.0',
    "timestamp" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "category" VARCHAR(48) NOT NULL,
    "actor_type" "SecurityAuditActorType" NOT NULL,
    "actor_id" VARCHAR(128),
    "actor_roles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "tenant_id" VARCHAR(128),
    "resource_type" VARCHAR(64) NOT NULL,
    "resource_id" VARCHAR(255) NOT NULL,
    "outcome" "SecurityAuditOutcome" NOT NULL,
    "reason_code" VARCHAR(96) NOT NULL,
    "correlation_id" VARCHAR(128) NOT NULL,
    "request_id" VARCHAR(128),
    "source_channel" "SecurityAuditSourceChannel" NOT NULL,
    "ip_address" VARCHAR(45),
    "user_agent" VARCHAR(256),
    "metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "security_audit_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_sec_audit_actor_consistency" CHECK (
        ("actor_type" <> 'ANONYMOUS' OR "actor_id" IS NULL)
        AND ("actor_type" NOT IN ('USER', 'ADMIN') OR ("actor_id" IS NOT NULL AND length(btrim("actor_id")) > 0))
    ),
    CONSTRAINT "chk_sec_audit_nonempty_fields" CHECK (
        length(btrim("event_type")) > 0
        AND length(btrim("schema_version")) > 0
        AND length(btrim("category")) > 0
        AND length(btrim("resource_type")) > 0
        AND length(btrim("resource_id")) > 0
        AND length(btrim("reason_code")) > 0
        AND length(btrim("correlation_id")) > 0
    )
);

-- CreateIndex
CREATE INDEX "idx_sec_audit_tenant_ts" ON "security_audit_events"("tenant_id", "timestamp" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "idx_sec_audit_tenant_type_ts" ON "security_audit_events"("tenant_id", "event_type", "timestamp" DESC);

-- CreateIndex
CREATE INDEX "idx_sec_audit_tenant_actor_ts" ON "security_audit_events"("tenant_id", "actor_id", "timestamp" DESC);

-- CreateIndex
CREATE INDEX "idx_sec_audit_tenant_resource_ts" ON "security_audit_events"("tenant_id", "resource_type", "resource_id", "timestamp" DESC);

-- CreateIndex
CREATE INDEX "idx_sec_audit_correlation" ON "security_audit_events"("correlation_id");

-- Enforce append-only privileges for application runtime role when present
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kinergy_app') THEN
    REVOKE UPDATE, DELETE ON "security_audit_events" FROM kinergy_app;
  END IF;
END
$$;
