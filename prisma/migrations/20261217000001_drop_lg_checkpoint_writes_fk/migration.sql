-- DropForeignKey (LangGraph putWrites can precede put() during supersteps)
ALTER TABLE "ai_langgraph_checkpoint_writes" DROP CONSTRAINT "ai_langgraph_checkpoint_writes_tenant_id_thread_id_checkpo_fkey";
