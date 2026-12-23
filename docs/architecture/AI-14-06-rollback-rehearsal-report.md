# AI-14.6.1 — Scheduling Agent Rollback and Recovery Rehearsal Report

**Document ID:** `AI-14-06-rollback-rehearsal-report`  
**Date:** 2026-12-22  
**Live Canary Rehearsal Status:** **`BLOCKED` (Approved Canary Environment Not Provisioned — `AI-14.5.1` Blocked)**  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Related Documents:**

- [AI-14-scheduling-agent-runbooks.md](file:///c:/Projects/kinergy-platform/docs/operations/AI-14-scheduling-agent-runbooks.md) (Runbook 5 & Runbook 7)
- [AI-14-canary-rollout-procedure.md](file:///c:/Projects/kinergy-platform/docs/operations/AI-14-canary-rollout-procedure.md)
- [AI-14-05-canary-smoke-validation.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-05-canary-smoke-validation.md) (`BLOCKED`)
- [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md) (`PREREQ-REC-01`)

---

## 1. Executive Summary

A live canary rollback and recovery rehearsal **could not be executed** because the approved isolated canary environment (`AI-14.5.1` / `PREREQ-INFRA-01` / `PREREQ-CANARY-01`) has not been provisioned. Per AI-14.6.1 rules, this report does **not** substitute local unit/staging runs for a live canary rehearsal; `PREREQ-REC-01` remains unverified (`OPEN` / blocked on `AI-14.5.1`).

---

## 2. Rollback Governance, Triggers & Ownership

| Element                       | Defined Control (Per `AI-14-scheduling-agent-runbooks.md` & `AI-13.11`)                                                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mandatory Abort Triggers**  | (1) Any confirmed duplicate booking in `appointments`; (2) `OUTCOME_UNKNOWN` spike (`KynergySchedulingOutcomeUnknownDetected`); (3) `EXTRACTION_TIMEOUT > 10%` (`KynergySchedulingExtractionTimeoutAbort`); (4) API 5xx `> 1%` or severe DB pool saturation.                    |
| **Decision Authority**        | _AI Operations / SRE_ on-call (authorized to execute immediate kill-switch `AI_LANGGRAPH_ENABLED=false` without waiting for change-board approval); _Platform / Infrastructure Lead_ & _Product / Security Owner_ notified for post-incident review and re-enablement sign-off. |
| **Communication Procedure**   | Announce canary abort in incident channel with UTC timestamp, triggering alert name, and `x-correlation-id` / `operation_id` (zero PII).                                                                                                                                        |
| **Recovery Responsibilities** | _AI Operations / SRE_: toggle `AI_LANGGRAPH_ENABLED=false`, restart Canary API, verify RAG & readiness. _DBA / Backend AI Engineering_: reconcile any `OUTCOME_UNKNOWN` rows in `ai_scheduling_booking_operations`.                                                             |

---

## 3. Approved Kill-Switch & Reconciliation Procedure (Ready for Rehearsal)

1. **Pre-Rehearsal Snapshot (Required in Canary):** Capture release commit/digest, `AI_LANGGRAPH_*` config, `appointments` count, `ai_scheduling_booking_operations` by `status`, `ai_conversations` / `ai_conversation_messages` counts, `ai_langgraph_checkpoints` count, and Prometheus/dashboard baseline.
2. **Execute Feature Disablement:** Set `AI_LANGGRAPH_ENABLED=false` in Canary API config and perform rolling restart (zero destructive DB rollback; no checkpoint or business data deleted).
3. **Verify Disablement & RAG Preservation:**
   - Confirm `GET /api/v1/health/readiness` → `200 OK`.
   - Confirm new NL turns execute AI-08 RAG directly (`RAGTurnPipelineAdapter` skips `inspectActiveWorkflow` and `classifyTurn`).
   - Confirm `userMessageMetadata.schedulingAction` fails closed (`SCHEDULING_UNAVAILABLE`).
   - Confirm stale checkpoints in `ai_langgraph_checkpoints` cannot revive pending operations while `AI_LANGGRAPH_ENABLED=false` (and expired operations reject with `EXPIRED` even if re-enabled later).
4. **Reconcile `OUTCOME_UNKNOWN` (Never Blindly Retry):**
   - Query `ai_scheduling_booking_operations` for `status = 'OUTCOME_UNKNOWN'`.
   - Cross-reference `appointments` by `appointment_id` (or `tenant_id` + slot + timestamp) to verify whether the mutation committed, and record the reconciliation outcome.
5. **Post-Rollback Hold:** Do **not** reactivate the canary automatically; re-enablement requires explicit recovery approval.

---

## 4. Code-Level Verification Already Observed (Not a Substitute for Live Canary Drill)

While live canary execution is `BLOCKED`, code-level behavior of the kill-switch and fail-closed guards was verified in this session's Jest suites:

- [ai-14-4-canary-controls.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts) (`PASS`): Confirmed `AI_LANGGRAPH_ENABLED=false` disables `LangGraphRuntimeAdapter.isEnabledForContext()`, routes NL turns directly to AI-08 RAG, and rejects `schedulingAction` with `SCHEDULING_UNAVAILABLE`.
- [ai-13-11-4-runtime-reliability.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/conversation/__tests__/ai-13-11-4-runtime-reliability.spec.ts) (`PASS`): Confirmed runtime fault containment and fail-closed behavior.

---

## 5. Blocking Gaps & Next Steps

- **Live Canary Rehearsal (`PREREQ-REC-01`):** Remains **`BLOCKED`** until `AI-14.5.1` deploys an isolated canary environment with Prometheus/Alertmanager and `/metrics` scraping (`PREREQ-OBS-01`).
- **Required Action:** Once `AI-14.5.1` is unblocked, execute Sections 3.1–3.5 in the live canary environment, record exact rollback duration, before/after DB counts, and runbook deviations, and update `PREREQ-REC-01` to `VERIFIED`.
