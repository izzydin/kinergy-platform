# AI-13 Final Gate — FG.3: Deployment Safety & Production-Readiness Assessment

**Date:** 2026-12-22  
**Git HEAD:** `34a901e02a1d858914bc5762c2468aba9b09ced1`  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (`apps/api/src/ai/config/ai.config.ts:144`, `.env` unset)  
**Final Recommendation:** **CONDITIONALLY READY** _(Codebase & isolated staging validated; production enablement conditioned on target-environment infrastructure, migration, and alerting verification.)_

---

## 1. Architectural Integrity Assessment

Code inspection and FG.2 test evidence confirm that the AI-13 scheduling system preserves all established DDD and Hexagonal Architecture boundaries:

- **Orchestration vs. Business Logic:** `SchedulingClarificationGraph` orchestrates conversational workflow transitions only; appointment availability (`SlotFinderEngine`), booking (`CreateAppointmentHandler`), rescheduling (`RescheduleAppointmentHandler`), cancellation (`CancelAppointmentHandler`), and domain invariants remain authoritative in `packages/core` and `apps/api/src/scheduling/`.
- **Persistence Isolation:** `0` direct `PrismaService` or `@prisma/client` imports exist in `apps/api/src/ai/agent/graphs/*.ts` or `apps/api/src/ai/agent/tools/*.ts`. All mutations execute through `SchedulingToolBoundaryService` → application handlers.
- **Identifier Separation:** `conversationId` (canonical Kynergy chat), `threadId` (LangGraph checkpoint continuity), `executionId` (single graph invocation), and `operationId` (`ai_scheduling_booking_operations` durable mutation lifecycle) remain strictly separated.
- **Routing Separation:** `RAGTurnPipelineAdapter` coordinates routing (`STRUCTURED_ACTION` → `SchedulingTurnRouterService`, NL classification → `SchedulingRoutingClassifierService`, `NON_SCHEDULING` → AI-08 RAG) without owning scheduling business rules.

---

## 2. Authorization & Operation-Safety Assessment

Verified across `ai-13-11-3-adversarial-security`, `r1-2..r1-5`, `r2-4`, `r3-4`, and `r3-5`:

- **Trusted Context:** `actorId`, `tenantId`, `facilityId`, `roles`, and `permissions` originate exclusively from authenticated backend context (`TrustedAiContext` / `TrustedGraphExecutionContext`). LLM output and frontend metadata cannot override actor, tenant, or facility scope.
- **Role Distinction:** Staff actor (`usr-demo-reception-001` / `owner@kinergy.platform`), appointment beneficiary (`clientRef`), and assigned professional (`professionalRef`) remain distinct.
- **Operation Binding & Idempotency:** `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, and `REJECT_OPERATION` validate against active workflow state, `operationId` + `proposalHash`, TTL (`EXPIRED` rejection), and `BookingIdempotencyPolicy` / `ai_scheduling_booking_operations`. Duplicate `CONFIRM_OPERATION` replays are idempotent; concurrent same-slot confirmations allow **at most 1** booking (`r3-5`).
- **Checkpoint Resume Security:** `SchedulingConversationContinuityService` enforces conversation ownership, current actor permissions, and `lastActorId === trustedContext.actorId` on resume.

---

## 3. Feature-Flag & Rollout Assessment

- **Flag Evaluation:** `AI_LANGGRAPH_ENABLED` defaults to `false` (`apps/api/src/ai/config/ai.config.ts:144`) and is checked consistently across `RAGTurnPipelineAdapter.executeTurn`, `SchedulingTurnRouterService.isSchedulingEnabled()`, `SchedulingConversationContinuityService.isWorkflowEnabled()`, and `LangGraphExecutionService`.
- **Fallback Behavior:** When `AI_LANGGRAPH_ENABLED=false`, all chat turns execute directly through AI-08 RAG (`IGenerateGroundedAnswerUseCase`) with zero LangGraph invocation.
- **Rollout Scope Limitation:** `AI_LANGGRAPH_ENABLED` is an **environment/process-level boolean flag** (no per-tenant or per-facility toggle exists). Enabling it in a shared multi-tenant API deployment activates scheduling for all tenants served by that process; controlled tenant-scoped rollout requires an isolated canary deployment/container unless a per-tenant flag is added separately.

---

## 4. Observability & Operational Monitoring Assessment

- **Implemented Coverage (`AiMetricsService` / `StructuredAiLoggerService` / `AiTracingService`):**
  - Routing decisions, intent extraction latency/errors, `ai_scheduling_graph_executions_total` & `ai_scheduling_graph_duration_ms`, tool calls, operation outcomes, `x-correlation-id` propagation, and `ai_scheduling_security_events`.
  - Verified no credentials, JWTs, or unredacted sensitive payloads in logs/metrics.
- **Operational Blind Spots (Documented):**
  - `PrismaService` does not expose internal connection-acquisition wait-queue metrics (`pg_stat_activity` must be scraped externally).
  - `OllamaChatToolLLMAdapter` uses `stream: false` (`format: schema`), so streaming TTFT is not emitted for structured extraction.
  - External Prometheus scraping + Alertmanager rules must be wired in production to alert on `ROUTING_CLASSIFICATION_FAILED`, `EXTRACTION_TIMEOUT`, `OUTCOME_UNKNOWN`, and Postgres pool saturation.

---

## 5. Failure-Handling & Rollback Assessment

| Failure Mode                                | Verified System Behavior                                                                                                                                | Operator Response / Reconciliation                                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Ollama unavailable / `20s` timeout**      | Throws `LLMProviderUnavailableException` / `ProviderTimeoutException`; router fails closed (`FAILED`), no silent RAG fallback, no false booking success | Check Ollama service/GPU; safe to retry read/clarification turns                                                                          |
| **PostgreSQL / Checkpointer unavailable**   | `PrismaLangGraphCheckpointerAdapter.checkHealth()` returns `{ isHealthy: false }`                                                                       | Restore DB connectivity; do not retry unverified mutations blindly                                                                        |
| **Backend restart mid-workflow**            | Checkpoint in `ai_langgraph_checkpoints` resumes cleanly on next turn with fresh auth check                                                             | Automatic on next user turn                                                                                                               |
| **Expired / Duplicate `CONFIRM_OPERATION`** | Expired → `EXPIRED` rejection; Duplicate → idempotent replay (0 extra appointments)                                                                     | None required                                                                                                                             |
| **`OUTCOME_UNKNOWN` (crash during commit)** | Marked `OUTCOME_UNKNOWN` in `ai_scheduling_booking_operations`; UI displays reconcilable state                                                          | Inspect `ai_scheduling_booking_operations` vs `appointments` by `operation_id` / `correlation_id`                                         |
| **Emergency Rollback**                      | Set `AI_LANGGRAPH_ENABLED=false` and restart API                                                                                                        | Disables LangGraph immediately without data loss or destructive DB rollback; existing `appointments` and `ai_conversations` remain intact |

---

## 6. Production Infrastructure Readiness Checklist

| Requirement                              | Staging Evidence (R3.1–R3.5)                                                                      | Production Gap / Action Required                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **PostgreSQL + `pgvector` + Migrations** | Verified on `kinergy-demo-postgres` (`:5433`, `max_connections=100`, peak `24` idle / `1` active) | Apply all Prisma migrations (including `20261217*` and `20261218*`) on production DB; note `docker-compose.staging.yml` `:5434` was behind and needs migration alignment |
| **Checkpointer Provider**                | `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` verified                                               | Mandatory in `NODE_ENV=production` (`memory` is rejected)                                                                                                                |
| **Ollama & GPU/VRAM**                    | `qwen3:4b` (`3033 MB`) + `bge-m3` (`657 MB`) on `RTX 3060 Ti` (`8192 MiB`, `~2.9 GB` free)        | Provision dedicated production GPU/Ollama capacity; staging `N<=3` is **not** a production capacity guarantee                                                            |
| **Backend RAM & Concurrency**            | Workstation free RAM dipped to `133 MB` under co-located load                                     | Provision dedicated API memory (`>= 4 GB` container/host headroom) and keep `AI_CHAT_MAX_CONCURRENT=1` per `8 GB` GPU                                                    |
| **Monitoring, Secrets & Backups**        | `AiMetricsService` Prometheus endpoint + `x-correlation-id` verified                              | Wire production Prometheus alerts, secret manager, TLS, and automated `pg_dump` backups                                                                                  |

---

## 7. Controlled Deployment & Rollback Procedure

1. **Deploy Verified Code** (`34a901e0`+) with `AI_LANGGRAPH_ENABLED=false`.
2. **Verify Non-Destructive Migrations:** Run `prisma migrate status` and `prisma migrate deploy` (confirm `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, `ai_scheduling_booking_operations`).
3. **Verify Infrastructure & Health:** Confirm `/api/v1/health` (`connected`), `/api/v1/ai/health` (`OPERATIONAL`), and `qwen3:4b` + `bge-m3:latest` warm in Ollama.
4. **Controlled Enablement:** Set `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` in an isolated canary/staging environment first.
5. **Monitor Rollout:** Watch `ai_scheduling_graph_executions_total`, `EXTRACTION_TIMEOUT`, `OUTCOME_UNKNOWN`, HTTP `429`/`5xx`, and `pg_stat_activity`.
6. **Rollback Criteria & Execution:** If `OUTCOME_UNKNOWN` spikes, duplicate bookings occur, or `qwen3:4b` timeout rate degrades chat SLA, set `AI_LANGGRAPH_ENABLED=false` and restart API (no destructive DB rollback; reconcile any `OUTCOME_UNKNOWN` rows in `ai_scheduling_booking_operations`).

---

## 8. Production Blockers, Residual Risks & Final Decision

- **Resolved Deployment Conditions (`GAP-13.11-01` + `DEF-13.11.2-01`, `GAP-13.11-02`, `GAP-13.11-03`):** All three original AI-13.11 gaps are **RESOLVED** in code and validated in isolated staging.
- **Mandatory Blockers Before Production `AI_LANGGRAPH_ENABLED=true`:**
  1. Verify target production PostgreSQL migrations, dedicated GPU/Ollama capacity, and `NODE_ENV=production` `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`.
  2. Wire production Prometheus scraping & alerts for `ROUTING_CLASSIFICATION_FAILED`, `EXTRACTION_TIMEOUT`, `OUTCOME_UNKNOWN`, and DB pool usage.
  3. Define canary/rollout boundary (since `AI_LANGGRAPH_ENABLED` is process-wide, not per-tenant).
- **Residual Non-Blocking Risks:**
  - `DEF-FG2-01`: Local `qwen3:4b` (`4B`) exhibits occasional `EXTRACTION_SCHEMA_VALIDATION_FAILED` on terse Spanish phrasing (`2/4` in `r3-3` vs `3/3` in `r3-5` with explicit phrasing); fails closed cleanly without RAG fallback.
  - Low-severity UX polish from R3.4 (`"Conocimiento insuficiente"` banner under scheduling cards; `Nueva Conversación` composer draft retention).

**Final Production-Readiness Recommendation:** **CONDITIONALLY READY**  
Safe to deploy to production immediately with `AI_LANGGRAPH_ENABLED=false`. Controlled production enablement (`AI_LANGGRAPH_ENABLED=true`) is authorized **only** after completing the production infrastructure, migration, alerting, and canary-scope conditions in Sections 6–8.
