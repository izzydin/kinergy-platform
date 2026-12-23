# AI-14.3.1 — Production Prometheus Metrics and Alerting Design

**Document ID:** `AI-14-03-alerting-design`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Prometheus Rules File:** [ai-scheduling-alerts.yml](file:///c:/Projects/kinergy-platform/infrastructure/observability/prometheus/ai-scheduling-alerts.yml)  
**Validation Test Suite:** [ai-14-3-scheduling-alerts.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/observability/__tests__/ai-14-3-scheduling-alerts.spec.ts)  
**Related Register Items:** `PREREQ-OBS-01`, `PREREQ-OBS-02`, `PREREQ-OBS-03`, `PREREQ-OBS-04`

---

## 1. Metric Inventory, Cardinality & Instrumentation Audit

All scheduling, inference, and database metrics are defined in [ai-metrics.types.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/observability/ai-metrics.types.ts) and recorded via [AiMetricsService](file:///c:/Projects/kinergy-platform/apps/api/src/ai/observability/ai-metrics.service.ts). `PROHIBITED_METRIC_LABELS` (`ai-metrics.types.ts:89-121`) strictly blocks `tenant_id`, `user_id`, `conversation_id`, `correlation_id`, `request_id`, and raw prompt/error text.

| Metric Name                            | Type        | Allowed Labels                                                   | Purpose                                                                                                              |
| -------------------------------------- | ----------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ai_scheduling_graph_executions_total` | `counter`   | `graph_id`, `disposition`, `status`                              | Graph execution counts (`COMPLETED` / `FAILED`)                                                                      |
| `ai_scheduling_graph_duration_ms`      | `histogram` | `graph_id`, `disposition`, `status`                              | Graph orchestration & checkpoint latency                                                                             |
| `ai_scheduling_operations_total`       | `counter`   | `operation_type`, `outcome`                                      | Authoritative `BOOK`/`RESCHEDULE`/`CANCEL` outcomes (`CREATED`, `OUTCOME_UNKNOWN`, `SLOT_CONFLICT`, `EXPIRED`, etc.) |
| `ai_scheduling_security_events_total`  | `counter`   | `boundary`, `reason_code`                                        | Auth, ownership, and tool-limit denials                                                                              |
| `ai_provider_timeouts_total`           | `counter`   | `provider`, `role`, `operation`                                  | `EXTRACTION_TIMEOUT` (`operation="scheduling.extraction"`)                                                           |
| `ai_requests_failed_total`             | `counter`   | `operation`, `provider`, `model`, `error_category`, `error_code` | `DEF-FG2-01` (`EXTRACTION_SCHEMA_VALIDATION_FAILED`) & `scheduling.routing` errors                                   |
| `ai_provider_availability`             | `gauge`     | `provider`, `model`, `role`                                      | Ollama `chat` / `embedding` availability (`1` or `0`)                                                                |
| `ai_db_connectivity`                   | `gauge`     | `component`                                                      | PostgreSQL `SELECT 1` probe (`1` or `0`)                                                                             |
| `ai_db_connections_active`             | `gauge`     | `state`                                                          | `pg_stat_activity` connection counts by state                                                                        |

### Minimal Instrumentation Refinement Applied

- **Graph Failure Recording (`SchedulingConversationContinuityService`):** Previously, `SchedulingConversationContinuityService` (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts:360-384`) only called `recordSchedulingGraphExecution()` on returned graph results. Added `recordSchedulingGraphExecution({ graphId, disposition: 'FAILED', status: 'FAILED', durationMs })` in its `catch` block so unhandled runtime errors, timeouts, and PostgreSQL checkpoint persistence failures are always observable in `ai_scheduling_graph_executions_total{status="FAILED"}`.

---

## 2. Known Observability Blind Spots (Documented, Not Approximated)

1. **No HTTP `/metrics` Scrape Endpoint Yet (`PREREQ-OBS-01`):** `AiMetricsService.renderPrometheusMetrics()` renders Prometheus text format in-memory, but no NestJS controller route currently exposes `/metrics` for external Prometheus scraping. Exposing this endpoint (secured for internal/Prometheus network scraping) remains a prerequisite before live scraping.
2. **Prisma Internal Wait-Queue Unavailable:** `PrismaService` does not expose internal connection-acquisition wait-queue depth or wait time. `ai_db_connections_active` reflects `pg_stat_activity` states, not Prisma client-side queuing.
3. **Streaming TTFT Unavailable for Structured Extraction:** `OllamaChatToolLLMAdapter` uses `stream: false` (`format: schema`), so `ai_time_to_first_token_ms` is not emitted for scheduling intent extraction or routing classification.

---

## 3. Alert Rules Summary (`ai-scheduling-alerts.yml`)

Thresholds not established by AI-13.11 or `deployment-runbook.md` are marked **`PROPOSED`** and require operational approval prior to enforcement.

| Alert Name                                         | Severity   | Condition (`expr`)                                                                                                                                    | Window / `for` | Status                                  | Required Operator Response                                                                                                |
| -------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `KynergySchedulingOutcomeUnknownDetected`          | `critical` | `increase(ai_scheduling_operations_total{outcome="OUTCOME_UNKNOWN"}[5m]) > 0`                                                                         | `5m` / `0m`    | **Established** (AI-13.11 abort)        | Reconcile `ai_scheduling_booking_operations` vs `appointments` by `operation_id` & `correlation_id`; rollback if spiking. |
| `KynergySchedulingExtractionTimeoutAbort`          | `critical` | `rate(ai_provider_timeouts_total{operation="scheduling.extraction"}[10m]) / clamp_min(rate(ai_scheduling_graph_executions_total[10m]), 0.001) > 0.10` | `10m` / `5m`   | **Established** (AI-13.11 `>10%` abort) | Inspect Ollama GPU/queue health; set `AI_LANGGRAPH_ENABLED=false` and restart API if SLA degrades.                        |
| `KynergySchedulingGraphExecutionFailureRateHigh`   | `critical` | `rate(ai_scheduling_graph_executions_total{status="FAILED"}[5m]) / clamp_min(..., 0.001) > 0.05`                                                      | `5m` / `5m`    | **`PROPOSED`**                          | Check API logs via `x-correlation-id`, check `ai_langgraph_checkpoints` DB health.                                        |
| `KynergySchedulingRoutingClassificationFailure`    | `critical` | `increase(ai_requests_failed_total{operation="scheduling.routing"}[5m]) > 3`                                                                          | `5m` / `5m`    | **`PROPOSED`**                          | Verify `qwen3:4b` & checkpointer health; rollback to `AI_LANGGRAPH_ENABLED=false` to restore RAG isolation.               |
| `KynergySchedulingSecurityBoundaryDenials`         | `critical` | `increase(ai_scheduling_security_events_total[5m]) > 0`                                                                                               | `5m` / `0m`    | **Established**                         | Audit `SecurityAuditService` events by `boundary` & `reason_code`.                                                        |
| `KynergySchedulingInferenceProviderUnavailable`    | `critical` | `ai_provider_availability{role="chat"} == 0`                                                                                                          | Instant / `1m` | **Established**                         | Check Ollama service, GPU, and TLS/network connectivity.                                                                  |
| `KynergySchedulingDatabaseConnectivityLost`        | `critical` | `ai_db_connectivity == 0`                                                                                                                             | Instant / `1m` | **Established**                         | Check PostgreSQL primary health and `kinergy_app` connectivity.                                                           |
| `KynergySchedulingExtractionSchemaValidationSpike` | `warning`  | `rate(ai_requests_failed_total{operation="scheduling.extraction",error_category="EXTRACTION_SCHEMA_VALIDATION_FAILED"}[15m]) / ... > 0.05`            | `15m` / `10m`  | **`PROPOSED`** (`DEF-FG2-01`)           | Track `qwen3:4b` terse-Spanish schema failures; verify quantization/context config.                                       |
| `KynergySchedulingSlotConflictSpike`               | `warning`  | `increase(ai_scheduling_operations_total{outcome="SLOT_CONFLICT"}[15m]) > 5`                                                                          | `15m` / `5m`   | **`PROPOSED`**                          | Verify `SlotFinderEngine` freshness and confirm zero duplicate bookings.                                                  |
| `KynergySchedulingDatabasePoolSaturation`          | `warning`  | `sum(ai_db_connections_active) > 60`                                                                                                                  | Instant / `5m` | **`PROPOSED`** (assumes `100` max)      | Inspect `pg_stat_activity` and replica `connection_limit`.                                                                |
| `KynergySchedulingGraphLatencyP95High`             | `warning`  | `histogram_quantile(0.95, sum(rate(ai_scheduling_graph_duration_ms_bucket[10m])) by (le)) > 15000`                                                    | `10m` / `10m`  | **`PROPOSED`**                          | Check Ollama queue depth, GPU util, and checkpoint latency.                                                               |

---

## 4. Validation & Test Evidence

- **Automated Validation (`ai-14-3-scheduling-alerts.spec.ts`):**
  - Verifies all 11 rules in `infrastructure/observability/prometheus/ai-scheduling-alerts.yml` contain required severity, `for` duration, impact, and response annotations.
  - Validates that every metric and label selector in every PromQL expression matches `AI_METRIC_NAMES` and `AI_METRIC_DEFINITIONS.allowedLabels` with zero `PROHIBITED_METRIC_LABELS`.
  - Exercises synthetic firing conditions (`OUTCOME_UNKNOWN`, `SLOT_CONFLICT`, `FAILED` graph execution, `EXTRACTION_TIMEOUT`, `EXTRACTION_SCHEMA_VALIDATION_FAILED`, `ROUTING_ERROR`, `TOOL_LIMIT_EXCEEDED`, `ai_provider_availability=0`, `ai_db_connectivity=0`, `ai_db_connections_active=65`) and recovery (`ai_provider_availability=1`, `ai_db_connectivity=1`, `ai_db_connections_active=10`) via `AiMetricsService.renderPrometheusMetrics()`.
