# AI-14.4.1 — Canary Isolation Architecture and Threat Analysis

**Document ID:** `AI-14-04-canary-isolation-design`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged; canary allowlist controls implemented in AI-14.4.2)  
**Implementation & Procedure:** [AI-14-canary-rollout-procedure.md](file:///c:/Projects/kinergy-platform/docs/operations/AI-14-canary-rollout-procedure.md), [ai-14-4-canary-controls.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts)  
**Related Register Items:** `PREREQ-CANARY-01`, `PREREQ-CANARY-02`, `PREREQ-VAL-01`

---

## 1. Executive Decision: Sufficiency of Existing Flag

**Decision:** **The existing environment-wide `AI_LANGGRAPH_ENABLED` flag is NOT sufficient on its own for a shared multi-tenant production canary.**

- **Verified Current Behavior:** `AI_LANGGRAPH_ENABLED` (`apps/api/src/ai/ai.module.ts:582-588`, `apps/api/src/ai/config/ai.config.ts:144`) is a single process-wide boolean on `AiConfiguration`. Neither `RAGTurnPipelineAdapter`, `SchedulingTurnRouterService`, nor `LangGraphRuntimeAdapter` checks `tenantId` or `actorId` when evaluating enablement.
- **Implication:** Setting `AI_LANGGRAPH_ENABLED=true` on a shared production API instance enables the scheduling agent for **all** tenants served by that process.
- **Required Minimal Canary Mechanism (Defense-in-Depth for AI-14.4.2):**
  1. **Deployment Isolation (Primary Boundary):** Run an isolated Canary API instance (`AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) separate from the general production API (`AI_LANGGRAPH_ENABLED=false`).
  2. **Server-Side Allowlist Gate (Secondary Defense-in-Depth):** Add optional server-side environment allowlists (`AI_LANGGRAPH_CANARY_TENANT_IDS` and `AI_LANGGRAPH_CANARY_USER_IDS`) evaluated exclusively against `TrustedAiContext` / `RAGTurnExecutionCommand.tenantId` & `actorContext.userId` inside `RAGTurnPipelineAdapter` and `SchedulingTurnRouterService`.

---

## 2. Intended Canary Population & Architecture Diagram

- **Canary Population:** Explicitly designated internal/pilot clinic tenant(s) (`tenantId` in `AI_LANGGRAPH_CANARY_TENANT_IDS`) and optionally restricted pilot staff accounts (`actorId` in `AI_LANGGRAPH_CANARY_USER_IDS`).
- **Non-Canary Population:** All other tenants and users remain on `AI_LANGGRAPH_ENABLED=false` (or fail the allowlist check), executing ordinary AI-08 RAG directly with zero LangGraph routing or checkpointing.

```mermaid
flowchart LR
    Client["Browser Client\n(JWT in memory)"] -->|"HTTPS /api/v1/*"| Ingress["Reverse Proxy / Ingress"]

    Ingress -->|"General Prod Traffic"| ProdAPI["Production API\n(AI_LANGGRAPH_ENABLED=false)"]
    Ingress -->|"Canary Cohort Traffic"| CanaryAPI["Canary API\n(AI_LANGGRAPH_ENABLED=true\nCANARY_TENANT_IDS=...)"]

    ProdAPI -->|"Direct AI-08 RAG"| RAG["RAGOrchestrator\n(No LangGraph)"]
    CanaryAPI -->|"1. TrustedAi JWT -> tenantId/actorId"| Gate{"Server-Side\nCanary Gate"}
    Gate -->|"Not in Allowlist"| RAG
    Gate -->|"In Allowlist"| Router["SchedulingTurnRouter\n+ LangGraphRuntime"]

    Router -->|"tenant_id scoped"| PG[("PostgreSQL 16\nai_langgraph_checkpoints\nai_scheduling_booking_operations\nappointments")]
    Router -->|"qwen3:4b"| Ollama["Ollama Inference\n(Dedicated or Rate-Bounded)"]
    RAG -->|"bge-m3 + qwen3:4b"| Ollama
```

---

## 3. Trust Boundaries & Server-Side Identity Derivation

1. **Identity Extraction (`TrustedAi` Decorator):** `apps/api/src/ai/conversation/decorators/trusted-ai-context.decorator.ts` extracts `actorId` (`user.id`), `tenantId` (`user.tenantId`), `roles`, and `permissions` solely from `AuthenticationGuard` / `RequestContext.currentIdentity()`. Client-supplied `X-Tenant-ID` headers, query params, and request body fields are ignored.
2. **Execution Context Freezing (`TrustedExecutionContextService`):** `apps/api/src/ai/agent/security/trusted-execution-context.service.ts` builds an `Object.freeze()` `TrustedGraphExecutionContext`, enforces conversation ownership, and revalidates actor permissions on every resume.
3. **Canary Gate Rule (AI-14.4.2):** Canary eligibility MUST be evaluated solely from `command.tenantId` and `command.actorContext.userId` (never from `userMessageMetadata`, headers, or frontend flags).
4. **Structured Action Guard:** `RAGTurnPipelineAdapter.executeTurn()` MUST check canary eligibility **before** dispatching `userMessageMetadata.schedulingAction` as well as before natural-language `inspectActiveWorkflow()` / `classifyTurn()`. Non-canary requests carrying `schedulingAction` fail closed (`SCHEDULING_UNAVAILABLE`) without touching `ai_langgraph_checkpoints`.

---

## 4. Isolation Requirements Across Tiers

| Tier                       | Isolation Requirement                                                                                                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **API Instances**          | Canary API runs as a separate process/deployment (`AI_LANGGRAPH_ENABLED=true`) from general production (`AI_LANGGRAPH_ENABLED=false`) so scheduling memory, single-flight thread locks, and `AiMetricsService` state are isolated.                                                                            |
| **Feature Configuration**  | `AI_LANGGRAPH_ENABLED`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, `AI_LANGGRAPH_CANARY_TENANT_IDS`, and `AI_LANGGRAPH_CANARY_USER_IDS` injected via server-side secret/config manager only; never exposed in `VITE_*` browser bundles.                                                                      |
| **PostgreSQL Checkpoints** | `PrismaLangGraphCheckpointerAdapter` scopes every `getTuple`, `list`, `put`, `putWrites`, and `deleteThread` by `(tenant_id, thread_id)`. `threadId` is derived server-side from `conversationId`, and `SchedulingConversationContinuityService` enforces `lastActorId === trustedContext.actorId` on resume. |
| **Appointment Operations** | `ai_scheduling_booking_operations` and `SchedulingToolBoundaryService` enforce `tenantId`, `facilityId` authorization, and `BookingIdempotencyPolicy` (`operationId` + `proposalHash`). No second source of truth is created.                                                                                 |
| **Metrics & Logs**         | Separate Prometheus `job` / `instance` labels for Canary API vs. Prod API (`ai-scheduling-dashboard.json`). Logs correlate via `x-correlation-id` with zero PII (`PROHIBITED_METRIC_LABELS` enforced).                                                                                                        |
| **Inference Capacity**     | Canary traffic must not starve production RAG on `qwen3:4b`. Either provision dedicated Canary Ollama capacity or enforce bounded concurrency (`AI_CHAT_MAX_CONCURRENT_REQUESTS`) so production RAG SLA is preserved.                                                                                         |

---

## 5. Threat Analysis

| Threat                                               | Attack / Failure Vector                                                                                                                        | Mitigation                                                                                                                                                            |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1: Client-Spoofed Canary Access**                 | Non-canary user sends forged `X-Tenant-ID`, `schedulingAction` metadata, or frontend flag to trigger LangGraph.                                | `TrustedAi` ignores client `tenantId`; server-side canary gate checks JWT-derived `tenantId`/`actorId` before both `STRUCTURED_ACTION` and NL routing.                |
| **T2: Cross-Tenant / Cross-Actor Checkpoint Resume** | Attacker guesses another tenant's or user's `conversationId` / `threadId`.                                                                     | `PrismaLangGraphCheckpointerAdapter` keys all queries by `tenant_id`; `TrustedExecutionContextService` verifies conversation ownership and `lastActorId === actorId`. |
| **T3: Non-Canary RAG Disruption**                    | `RAGTurnPipelineAdapter` runs `inspectActiveWorkflow()` + `classifyTurn()` on non-canary traffic, failing RAG when Ollama/checkpoints degrade. | Canary gate short-circuits non-canary traffic directly to `ragOrchestrator.execute()` (`AI-08` RAG) with zero LangGraph/checkpoint calls.                             |
| **T4: Inference Starvation Across Cohorts**          | Canary scheduling bursts saturate shared `qwen3:4b` instance, degrading production RAG.                                                        | Dedicated Canary Ollama endpoint or strict concurrency ceiling + `KynergySchedulingInferenceProviderUnavailable` / RAG P95 alerts.                                    |
| **T5: Misconfigured Allowlist Open-Wide**            | Operator sets `AI_LANGGRAPH_ENABLED=true` on shared API without allowlist.                                                                     | Documented fail-safe: require `AI_LANGGRAPH_CANARY_TENANT_IDS` on canary-scoped shared APIs; validate startup config in CI/CD and `env.validation.ts`.                |

---

## 6. Rollback Boundary

- **Canary Kill-Switch:** Set `AI_LANGGRAPH_ENABLED=false` on the Canary API (or route canary ingress back to Production API) and restart.
- **Blast Radius:** Zero impact on general production (`AI_LANGGRAPH_ENABLED=false`), zero destructive DB rollback, and all `appointments` and `ai_conversations` remain intact.

---

## 7. Implementation Requirements for AI-14.4.2

1. Add `AI_LANGGRAPH_CANARY_TENANT_IDS` and `AI_LANGGRAPH_CANARY_USER_IDS` (optional comma-separated strings) to `AiConfiguration`, `env.validation.ts`, and `AiModule.forRoot()`.
2. Implement `isSchedulingEnabledForContext({ tenantId, actorId })` on `SchedulingTurnRouterService` / `SchedulingConversationContinuityService` (keeping `isSchedulingEnabled()` backward-compatible for process-level checks).
3. Update `RAGTurnPipelineAdapter.executeTurn()` so **both** `STRUCTURED_ACTION` and NL turns evaluate `isSchedulingEnabledForContext({ tenantId: command.tenantId, actorId: command.actorContext.userId })`:
   - Non-canary NL turns bypass `inspectActiveWorkflow()` and `classifyTurn()` and execute ordinary AI-08 RAG directly.
   - Non-canary `STRUCTURED_ACTION` turns fail closed (`SCHEDULING_UNAVAILABLE`) without invoking LangGraph.
4. Add targeted security/isolation tests proving: allowlisted tenant succeeds, non-allowlisted tenant is routed to ordinary RAG (even with forged metadata/headers), and cross-tenant/cross-conversation checkpoints remain isolated.
