CREATE TABLE IF NOT EXISTS "ai_scheduling_booking_operations" (
    "operation_id" VARCHAR(128) NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "tenant_id" VARCHAR(128) NOT NULL,
    "facility_id" VARCHAR(128),
    "actor_id" VARCHAR(128) NOT NULL,
    "conversation_id" VARCHAR(128) NOT NULL,
    "proposal_hash" VARCHAR(128) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "appointment_id" VARCHAR(128),
    "appointment_status" VARCHAR(32),
    "error_code" VARCHAR(64),
    "message" TEXT,
    "snapshot_json" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_scheduling_booking_operations_pkey" PRIMARY KEY ("operation_id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_scheduling_booking_operations_idempotency_key_key"
    ON "ai_scheduling_booking_operations"("idempotency_key");

CREATE INDEX IF NOT EXISTS "idx_ai_bk_op_tenant_conv"
    ON "ai_scheduling_booking_operations"("tenant_id", "conversation_id");

CREATE INDEX IF NOT EXISTS "idx_ai_bk_op_tenant_status"
    ON "ai_scheduling_booking_operations"("tenant_id", "status");
