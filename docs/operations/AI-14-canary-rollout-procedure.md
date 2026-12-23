# AI-14.4.2 — Canary Rollout & Disablement Procedure

**Document ID:** `AI-14-canary-rollout-procedure`  
**Date:** 2026-12-22  
**Global Default (`AI_LANGGRAPH_ENABLED`):** **`false`**  
**Architecture Reference:** [AI-14-04-canary-isolation-design.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-04-canary-isolation-design.md)

---

## 1. Configuration Reference (Secrets Omitted)

### 1.1 General Production API (Non-Canary)

```env
NODE_ENV=production
AI_ENABLED=true
AI_LANGGRAPH_ENABLED=false
LANGGRAPH_CHECKPOINTER_PROVIDER=postgres
```

### 1.2 Isolated Canary API (Pilot Tenant / Account Cohort)

```env
NODE_ENV=production
AI_ENABLED=true
AI_LANGGRAPH_ENABLED=true
LANGGRAPH_CHECKPOINTER_PROVIDER=postgres
AI_LANGGRAPH_RECURSION_LIMIT=10
AI_LANGGRAPH_EXECUTION_TIMEOUT_MS=25000
AI_LANGGRAPH_CANARY_TENANT_IDS=<pilot-tenant-uuid-1>
# Optional further restriction to specific pilot staff user IDs:
AI_LANGGRAPH_CANARY_USER_IDS=<pilot-user-uuid-1>,<pilot-user-uuid-2>
```

> [!IMPORTANT]
>
> - `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` is **mandatory** in `NODE_ENV=production` (`memory` is rejected at startup by `env.validation.ts`, `ai.module.ts`, and `agent-runtime.module.ts`).
> - Wildcard `*` in `AI_LANGGRAPH_CANARY_TENANT_IDS` or `AI_LANGGRAPH_CANARY_USER_IDS` is **rejected** at startup.
> - Canary eligibility is evaluated strictly from server-side `TrustedAiContext` (`tenantId` and `actorId`), never from client headers or request metadata.

---

## 2. Enabling the Canary

1. **Verify Prerequisites:** Confirm `PREREQ-INFRA-*`, `PREREQ-DB-*`, and `PREREQ-OBS-*` in `AI-14-production-prerequisite-register.md` are `VERIFIED`.
2. **Apply Canary Config:** Set `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, and `AI_LANGGRAPH_CANARY_TENANT_IDS` (and optional `AI_LANGGRAPH_CANARY_USER_IDS`) in the Canary API secret/env manager.
3. **Restart Canary API:** Perform rolling restart of Canary API instances (general production API remains at `AI_LANGGRAPH_ENABLED=false`).
4. **Verify Health & Isolation:**
   - Probe `GET /api/v1/health/readiness` → `200 OK` (`database: "ready"`).
   - Probe `GET /api/v1/ai/health/operational` (`ai.conversations.audit`) → `OPERATIONAL`, `postgres` checkpointer healthy.
   - Verify a non-allowlisted tenant turn routes to ordinary AI-08 RAG without LangGraph execution.

---

## 3. Inspecting Canary State

- **Grafana Dashboard:** Filter [ai-scheduling-dashboard.json](file:///c:/Projects/kinergy-platform/infrastructure/observability/grafana/ai-scheduling-dashboard.json) by the Canary `job` / `instance`.
- **In-App Overview:** `GET /api/v1/ai/monitoring/overview` and `GET /api/v1/ai/monitoring/alerts` (requires `ai.conversations.audit`).
- **Database Integrity:** Inspect `ai_scheduling_booking_operations` for `OUTCOME_UNKNOWN == 0` and verify `appointments` has zero duplicate bookings.

---

## 4. Disabling / Rolling Back the Canary (Zero Data Loss)

1. Set `AI_LANGGRAPH_ENABLED=false` (or clear `AI_LANGGRAPH_CANARY_TENANT_IDS`) in the Canary API configuration.
2. Restart the Canary API replicas.
3. **Data Preservation:** Disabling `AI_LANGGRAPH_ENABLED` immediately blocks new LangGraph scheduling executions while preserving all `appointments`, `ai_conversations`, `ai_conversation_messages`, and `ai_langgraph_checkpoints` rows.
4. If any `OUTCOME_UNKNOWN` rows exist in `ai_scheduling_booking_operations`, reconcile per **Runbook 5** in [AI-14-scheduling-agent-runbooks.md](file:///c:/Projects/kinergy-platform/docs/operations/AI-14-scheduling-agent-runbooks.md).
