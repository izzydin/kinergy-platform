-- AI-11.8.6: Alert Notification Delivery Attempt persistence

CREATE TYPE "AiAlertDeliveryStatus" AS ENUM ('PENDING', 'SENT', 'RETRYABLE_FAILED', 'TERMINAL_FAILED', 'SUPPRESSED');

CREATE TABLE "ai_alert_notification_attempts" (
  "id" TEXT NOT NULL,
  "transition_id" TEXT NOT NULL,
  "alert_instance_id" TEXT NOT NULL,
  "rule_id" VARCHAR(64) NOT NULL,
  "channel" VARCHAR(32) NOT NULL,
  "status" "AiAlertDeliveryStatus" NOT NULL,
  "attempt_count" INTEGER NOT NULL DEFAULT 1,
  "max_attempts" INTEGER NOT NULL DEFAULT 3,
  "error_category" VARCHAR(64),
  "next_retry_at" TIMESTAMPTZ(3),
  "sent_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_alert_notification_attempts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "uq_ai_alert_notif_transition_channel"
  ON "ai_alert_notification_attempts" ("transition_id", "channel");
CREATE INDEX "idx_ai_alert_notif_retry"
  ON "ai_alert_notification_attempts" ("status", "next_retry_at");
CREATE INDEX "idx_ai_alert_notif_instance"
  ON "ai_alert_notification_attempts" ("alert_instance_id");
