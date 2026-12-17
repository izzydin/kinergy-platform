-- CreateTable
CREATE TABLE "ai_langgraph_checkpoints" (
    "tenant_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128) NOT NULL,
    "checkpoint_ns" VARCHAR(255) NOT NULL DEFAULT '',
    "checkpoint_id" VARCHAR(128) NOT NULL,
    "parent_checkpoint_id" VARCHAR(128),
    "type" VARCHAR(64) NOT NULL,
    "checkpoint" BYTEA NOT NULL,
    "metadata" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_langgraph_checkpoints_pkey" PRIMARY KEY ("tenant_id","thread_id","checkpoint_ns","checkpoint_id")
);

-- CreateTable
CREATE TABLE "ai_langgraph_checkpoint_writes" (
    "tenant_id" VARCHAR(128) NOT NULL,
    "thread_id" VARCHAR(128) NOT NULL,
    "checkpoint_ns" VARCHAR(255) NOT NULL DEFAULT '',
    "checkpoint_id" VARCHAR(128) NOT NULL,
    "task_id" VARCHAR(128) NOT NULL,
    "idx" INTEGER NOT NULL,
    "channel" VARCHAR(128) NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "value" BYTEA NOT NULL,
    "task_path" VARCHAR(512) NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_langgraph_checkpoint_writes_pkey" PRIMARY KEY ("tenant_id","thread_id","checkpoint_ns","checkpoint_id","task_id","idx")
);

-- CreateIndex
CREATE INDEX "idx_lg_cp_lookup" ON "ai_langgraph_checkpoints"("tenant_id", "thread_id", "checkpoint_ns", "checkpoint_id" DESC);

-- CreateIndex
CREATE INDEX "idx_lg_cp_writes_sort" ON "ai_langgraph_checkpoint_writes"("tenant_id", "thread_id", "checkpoint_ns", "checkpoint_id", "task_path", "task_id", "idx");

-- AddForeignKey
ALTER TABLE "ai_langgraph_checkpoint_writes" ADD CONSTRAINT "ai_langgraph_checkpoint_writes_tenant_id_thread_id_checkpo_fkey" FOREIGN KEY ("tenant_id", "thread_id", "checkpoint_ns", "checkpoint_id") REFERENCES "ai_langgraph_checkpoints"("tenant_id", "thread_id", "checkpoint_ns", "checkpoint_id") ON DELETE CASCADE ON UPDATE CASCADE;
