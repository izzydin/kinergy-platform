-- AI-11.8.5: Operational Alert Evaluation Engine persistence tables

CREATE TYPE "AiAlertState" AS ENUM ('INACTIVE', 'PENDING', 'FIRING', 'ACKNOWLEDGED', 'RESOLVED', 'SUPPRESSED');
CREATE TYPE "AiAlertSeverity" AS ENUM ('INFO', 'WARNING', 'ERROR', 'CRITICAL');

CREATE TABLE "ai_alert_instances" (
  "id" TEXT NOT NULL,
  "rule_id" VARCHAR(64) NOT NULL,
  "fingerprint" VARCHAR(128) NOT NULL,
  "state" "AiAlertState" NOT NULL DEFAULT 'INACTIVE',
  "severity" "AiAlertSeverity" NOT NULL,
  "consecutive_breaches" INTEGER NOT NULL DEFAULT 0,
  "consecutive_healthy" INTEGER NOT NULL DEFAULT 0,
  "reopen_count" INTEGER NOT NULL DEFAULT 0,
  "summary" VARCHAR(512) NOT NULL,
  "last_observed_value" VARCHAR(128),
  "last_evaluation_status" VARCHAR(48) NOT NULL DEFAULT 'OK',
  "last_evaluated_at" TIMESTAMPTZ(3),
  "fired_at" TIMESTAMPTZ(3),
  "acknowledged_at" TIMESTAMPTZ(3),
  "acknowledged_by" VARCHAR(128),
  "resolved_at" TIMESTAMPTZ(3),
  "last_notified_at" TIMESTAMPTZ(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_alert_instances_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_ai_alert_fingerprint" ON "ai_alert_instances" ("fingerprint");
CREATE INDEX "idx_ai_alert_rule_state" ON "ai_alert_instances" ("rule_id", "state");
CREATE INDEX "idx_ai_alert_state_updated" ON "ai_alert_instances" ("state", "updated_at" DESC);

-- Guarantee at most one active (non-resolved/non-inactive) incident per fingerprint
CREATE UNIQUE INDEX "uq_ai_alert_active_fingerprint"
  ON "ai_alert_instances" ("fingerprint")
  WHERE "state" IN ('PENDING', 'FIRING', 'ACKNOWLEDGED');

CREATE TABLE "ai_alert_transitions" (
  "id" TEXT NOT NULL,
  "alert_instance_id" TEXT NOT NULL,
  "rule_id" VARCHAR(64) NOT NULL,
  "fingerprint" VARCHAR(128) NOT NULL,
  "from_state" "AiAlertState" NOT NULL,
  "to_state" "AiAlertState" NOT NULL,
  "severity" "AiAlertSeverity" NOT NULL,
  "reason_code" VARCHAR(64) NOT NULL,
  "summary" VARCHAR(512) NOT NULL,
  "notify_eligible" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_alert_transitions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_alert_transitions_alert_instance_id_fkey"
    FOREIGN KEY ("alert_instance_id") REFERENCES "ai_alert_instances" ("id") ON DELETE CASCADE
);

CREATE INDEX "idx_ai_alert_trans_instance" ON "ai_alert_transitions" ("alert_instance_id", "created_at" DESC);
CREATE INDEX "idx_ai_alert_trans_fp" ON "ai_alert_transitions" ("fingerprint", "created_at" DESC);

CREATE TABLE "ai_alert_evaluator_leases" (
  "lease_key" VARCHAR(64) NOT NULL,
  "owner_id" VARCHAR(128) NOT NULL,
  "acquired_at" TIMESTAMPTZ(3) NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ai_alert_evaluator_leases_pkey" PRIMARY KEY ("lease_key")
);
