# AI-14.3.2 — Kynergy Scheduling Agent Operational Runbooks

**Document ID:** `AI-14-scheduling-agent-runbooks`  
**Date:** 2026-12-22  
**Scope:** Production & Canary operations for Kynergy's LangGraph Scheduling Agent (`AI_LANGGRAPH_ENABLED`).  
**Companion Artifacts:**

- Alert Rules: [ai-scheduling-alerts.yml](file:///c:/Projects/kinergy-platform/infrastructure/observability/prometheus/ai-scheduling-alerts.yml)
- Dashboard: [ai-scheduling-dashboard.json](file:///c:/Projects/kinergy-platform/infrastructure/observability/grafana/ai-scheduling-dashboard.json)
- Alerting Design: [AI-14-03-alerting-design.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-03-alerting-design.md)

> [!IMPORTANT]
> **Zero-PII Rule:** Never paste patient names, clinical notes, JWTs, or raw prompts into incident tickets or logs. Correlate all investigations using `x-correlation-id`, `execution_id`, and `operation_id`.

---

## Runbook 1: Extraction Failures (`DEF-FG2-01` & `EXTRACTION_TIMEOUT`)

- **Linked Alerts:** `KynergySchedulingExtractionTimeoutAbort`, `KynergySchedulingExtractionSchemaValidationSpike`
- **Detection:** `ai_provider_timeouts_total{operation="scheduling.extraction"}` exceeds `10%` of graph executions (`5m`) OR `ai_requests_failed_total{error_category="EXTRACTION_SCHEMA_VALIDATION_FAILED"}` exceeds `5%` (`10m`).
- **Impact Assessment:** Scheduling turns fail closed with a retryable message; no false bookings occur and ordinary RAG is not invoked as fallback.
- **Immediate Containment:** If `EXTRACTION_TIMEOUT > 10%` persists and degrades clinic SLA, execute **Runbook 7 (Canary Abort & Feature Disablement)**.
- **Investigation:**
  1. Check `ai_provider_availability{role="chat"}` and Ollama queue/GPU utilization on Dashboard Panel 5 & Panel 8.
  2. Search API JSON logs by `errorCategory="EXTRACTION_TIMEOUT"` or `EXTRACTION_SCHEMA_VALIDATION_FAILED` using `x-correlation-id`.
  3. Verify `AI_CHAT_MODEL=qwen3:4b`, `AI_CHAT_CONTEXT_WINDOW=4096`, and `AI_OLLAMA_REQUEST_TIMEOUT_MS=30000`.
- **Recovery:** Restore Ollama capacity/warmth (`AI_OLLAMA_KEEP_ALIVE`), confirm timeout rate drops below `2%` (`PROPOSED`), and verify test turn succeeds.
- **Escalation:** Escalate to _AI Operations / SRE_ and _Backend AI Engineering_ if `EXTRACTION_SCHEMA_VALIDATION_FAILED` (`DEF-FG2-01`) spikes without Ollama saturation.
- **Post-Incident Evidence:** Capture Prometheus time-series screenshot, anonymized `x-correlation-id` log sample, and model digest (`ollama list`).

---

## Runbook 2: Inference Outage or Overload

- **Linked Alerts:** `KynergySchedulingInferenceProviderUnavailable`, `KynergySchedulingRoutingClassificationFailure`
- **Detection:** `ai_provider_availability{role="chat"} == 0` (`1m`) or `ai_requests_failed_total{operation="scheduling.routing"} > 3` (`5m`).
- **Impact Assessment:** **High.** While `AI_LANGGRAPH_ENABLED=true`, routing failures block **both** scheduling and ordinary RAG turns in `AiConversation`. Non-AI core endpoints remain unaffected.
- **Immediate Containment:** If Ollama cannot be restored within 5 minutes, execute **Runbook 7** (`AI_LANGGRAPH_ENABLED=false`) to immediately restore ordinary RAG isolation if RAG is served by another healthy instance, or communicate AI maintenance mode.
- **Investigation:**
  1. Probe `GET /api/v1/ai/health/operational` (`ai.conversations.audit` permission).
  2. Verify Ollama process health, GPU VRAM/OOM state, and network/TLS reachability from `api` to `AI_OLLAMA_BASE_URL`.
- **Recovery:** Restart/recover Ollama service, verify `qwen3:4b` and `bge-m3:latest` are loaded, confirm `ai_provider_availability == 1`.
- **Escalation:** _Platform / Infrastructure Lead_ (GPU/host) + _AI Operations / SRE_.
- **Post-Incident Evidence:** `/api/v1/ai/health/operational` snapshot, Ollama logs, and recovery timestamp.

---

## Runbook 3: Database / Checkpoint Persistence Failures

- **Linked Alerts:** `KynergySchedulingDatabaseConnectivityLost`, `KynergySchedulingGraphExecutionFailureRateHigh`
- **Detection:** `ai_db_connectivity == 0` (`1m`) or `ai_scheduling_graph_executions_total{status="FAILED"} > 5%` (`5m`).
- **Impact Assessment:** Total DB loss impacts all platform services; checkpoint-specific failures (`ROUTING_INSPECTION_FAILED`, `42501` permission denied) block scheduling and NL routing while `AI_LANGGRAPH_ENABLED=true`.
- **Immediate Containment:** If failures are isolated to `ai_langgraph_checkpoints` (e.g., missing migration or `kinergy_app` permission error) while core DB is healthy, execute **Runbook 7** (`AI_LANGGRAPH_ENABLED=false`).
- **Investigation:**
  1. Probe `GET /api/v1/health/readiness` (`503` indicates primary DB unreachable).
  2. Inspect API logs for `PrismaLangGraphCheckpointerAdapter` errors (`42501` permission denied, `P2021` missing table, or connection timeout).
  3. Verify `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` and `prisma migrate status`.
- **Recovery:** Restore DB connectivity or grant `kinergy_app` DML on `ai_langgraph_*`; verify `ai_db_connectivity == 1`.
- **Escalation:** _Database Administrator / SRE_.
- **Post-Incident Evidence:** `pg_stat_activity` snapshot, `prisma migrate status` output, and readiness probe recovery log.

---

## Runbook 4: Duplicate-Booking & Security Boundary Alerts

- **Linked Alerts:** `KynergySchedulingSlotConflictSpike`, `KynergySchedulingSecurityBoundaryDenials`
- **Detection:** `ai_scheduling_security_events_total > 0` (`0m`) or `ai_scheduling_operations_total{outcome="SLOT_CONFLICT"} > 5` (`15m`).
- **Impact Assessment:** `SLOT_CONFLICT` indicates double-booking prevention is actively blocking colliding slots. Security events indicate unauthorized actor resume, cross-tenant probe, or tool-loop breach.
- **Immediate Containment:** If any **actual duplicate appointment** is confirmed in `appointments`, immediately execute **Runbook 7** (`AI_LANGGRAPH_ENABLED=false`).
- **Investigation:**
  1. Query `SecurityAuditService` events and API logs for `boundary` and `reason_code`.
  2. Verify `appointments` has at most `1` active booking per slot/practitioner/room.
- **Recovery:** Confirm `BookingIdempotencyPolicy` and `appointments` integrity; block/revoke compromised actor if malicious.
- **Escalation:** _Product / Security Owner_ + _Backend AI Engineering_.
- **Post-Incident Evidence:** Anonymized `SecurityAuditService` export and `appointments` uniqueness verification.

---

## Runbook 5: `OUTCOME_UNKNOWN` Investigation & Reconciliation

- **Linked Alert:** `KynergySchedulingOutcomeUnknownDetected` (AI-13.11 abort condition)
- **Detection:** `increase(ai_scheduling_operations_total{outcome="OUTCOME_UNKNOWN"}[5m]) > 0` (`0m`).
- **Impact Assessment:** **Critical.** An appointment mutation timed out or crashed mid-commit; the database may have committed the appointment while the user received an uncertain response.
- **Immediate Containment:** If `OUTCOME_UNKNOWN` recurs (`> 1` event or systemic DB latency), execute **Runbook 7** (`AI_LANGGRAPH_ENABLED=false`).
- **Investigation & Reconciliation:**
  1. Query `ai_scheduling_booking_operations` where `status = 'OUTCOME_UNKNOWN'` to retrieve `operation_id`, `tenant_id`, `conversation_id`, `appointment_id`, and `updated_at`.
  2. Cross-reference `appointments` by `appointment_id` (or slot + `tenant_id` + timestamp) to determine whether the mutation committed.
  3. Update the `ai_scheduling_booking_operations` reconciliation record and notify clinic staff if manual calendar confirmation is needed.
- **Recovery:** Confirm `OUTCOME_UNKNOWN` backlog returns to `0` (`PREREQ-OBS-04`).
- **Escalation:** _AI Operations / SRE_ + _Database Administrator / SRE_.
- **Post-Incident Evidence:** Reconciled `operation_id` list (redacted of PII) and root-cause latency trace.

---

## Runbook 6: Elevated Latency & Resource Saturation

- **Linked Alerts:** `KynergySchedulingGraphLatencyP95High`, `KynergySchedulingDatabasePoolSaturation`
- **Detection:** Graph P95 `> 15,000 ms` (`10m`) or `sum(ai_db_connections_active) > 60` (`5m`).
- **Impact Assessment:** Approaching `25,000 ms` LangGraph timeout, `30,000 ms` Ollama timeout, or `60,000 ms` Nginx `proxy_read_timeout`; DB pool saturation threatens core non-AI APIs.
- **Immediate Containment:** Shed load or disable LangGraph (`AI_LANGGRAPH_ENABLED=false`) if DB connections approach `max_connections` or P95 breaches `25,000 ms`.
- **Investigation:**
  1. Inspect Dashboard Panel 2 (Graph P50/P95), Panel 7 (`ai_db_connections_active` by `state`), Panel 8 (GPU util), and Panel 9 (RAG P95).
  2. Note: Prisma internal wait-queue is not instrumented; inspect `pg_stat_activity` directly on PostgreSQL.
- **Recovery:** Scale inference/DB pool headroom or tune `connection_limit` per replica.
- **Escalation:** _Platform / Infrastructure Lead_ + _Database Administrator / SRE_.
- **Post-Incident Evidence:** Dashboard export + `pg_stat_activity` summary.

---

## Runbook 7: Canary Abort & Feature Disablement (Kill-Switch)

- **Trigger:** Any duplicate booking, `OUTCOME_UNKNOWN` spike, `EXTRACTION_TIMEOUT > 10%`, or severe P1 degradation.
- **Detection:** Critical alert firing on canary `job` / `instance`.
- **Immediate Containment (Zero Data Loss):**
  1. Set `AI_LANGGRAPH_ENABLED=false` in the target environment's configuration / secret manager.
  2. Perform a rolling restart of the API replicas.
  3. **Do NOT** run destructive DB rollbacks; `appointments`, `ai_conversations`, and `ai_langgraph_checkpoints` remain intact.
- **Verification of Recovery:**
  1. Confirm `GET /api/v1/health/readiness` returns `200 OK`.
  2. Send a non-scheduling RAG turn and confirm `RAGTurnPipelineAdapter` executes AI-08 RAG directly without LangGraph routing.
  3. Reconcile any `OUTCOME_UNKNOWN` rows per **Runbook 5**.
- **Escalation:** Notify _Release Engineering_, _AI Operations / SRE_, and _Product / Security Owner_.
- **Post-Incident Evidence:** Timestamped config change record, API restart log, and post-rollback smoke check.
