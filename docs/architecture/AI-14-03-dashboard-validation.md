# AI-14.3.2 — Scheduling Agent Dashboard Validation Report

**Document ID:** `AI-14-03-dashboard-validation`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Dashboard Artifact:** [ai-scheduling-dashboard.json](file:///c:/Projects/kinergy-platform/infrastructure/observability/grafana/ai-scheduling-dashboard.json)  
**Runbooks Artifact:** [AI-14-scheduling-agent-runbooks.md](file:///c:/Projects/kinergy-platform/docs/operations/AI-14-scheduling-agent-runbooks.md)  
**Validation Suite:** [ai-14-3-dashboard-validation.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/observability/__tests__/ai-14-3-dashboard-validation.spec.ts)

---

## 1. Dashboard & Access Control Summary

- **Grafana Dashboard (`kinergy-ai-scheduling-ops`):** Read-only (`editable: false`), `30s` refresh, `now-1h` default time range, and template variables `job`, `instance`, and `environment` to separate canary vs. non-canary Prometheus scrape targets.
- **In-App Operational Endpoints:** `GET /api/v1/ai/monitoring/overview`, `GET /api/v1/ai/monitoring/alerts`, and `GET /api/v1/ai/health/operational` remain protected by `AuthenticationGuard`, `AuthorizationGuard`, and `@RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)` (Owner-only audit scope; zero PII exposed).
- **Zero-PII Guarantee:** All PromQL panels and runbook queries avoid patient names, user IDs, conversation IDs, and raw prompts (`PROHIBITED_METRIC_LABELS` enforced).

---

## 2. Panel Coverage & Missing Signal Disclosures

| Panel # | Title                                            | PromQL Metric(s)                                                                               | Unit      | Notes / Limitations                               |
| ------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------- |
| 1       | Graph Execution Volume & Outcome Distribution    | `ai_scheduling_graph_executions_total`                                                         | `reqps`   | Partitioned by `status`, `disposition`            |
| 2       | Graph Execution Latency (P50 / P95)              | `ai_scheduling_graph_duration_ms_bucket`                                                       | `ms`      | Orchestration + checkpoint duration               |
| 3       | Scheduling Business Operation Outcomes           | `ai_scheduling_operations_total`                                                               | `short`   | `BOOK`, `RESCHEDULE`, `CANCEL`                    |
| 4       | `OUTCOME_UNKNOWN` Events                         | `ai_scheduling_operations_total{outcome="OUTCOME_UNKNOWN"}`                                    | `short`   | AI-13.11 abort signal                             |
| 5       | Extraction Failures & Timeouts (`DEF-FG2-01`)    | `ai_requests_failed_total`, `ai_provider_timeouts_total`                                       | `short`   | `operation="scheduling.extraction"`               |
| 6       | Graph / Checkpoint Failures & Security Denials   | `ai_scheduling_graph_executions_total{status="FAILED"}`, `ai_scheduling_security_events_total` | `short`   | Zero PII                                          |
| 7       | PostgreSQL Connectivity & Active Connections     | `ai_db_connectivity`, `ai_db_connections_active`                                               | `short`   | Prisma internal wait-queue **unavailable**        |
| 8       | Inference Service Availability & GPU Utilization | `ai_provider_availability`, `ai_resource_gpu_utilization`                                      | `percent` | GPU util requires `AI_GPU_TELEMETRY_ENABLED=true` |
| 9       | Ordinary RAG Health Alongside Scheduling Traffic | `ai_generation_duration_ms_bucket`, `ai_requests_failed_total`                                 | `ms`      | Tracks `rag.*` + `scheduling.routing`             |

**Explicitly Missing Signals (Not Approximated):**

- **Prisma Internal Wait-Queue:** Not instrumented by `PrismaService`; Panel 7 displays `pg_stat_activity` states only.
- **Structured Extraction TTFT:** `OllamaChatToolLLMAdapter` uses `stream: false`, so TTFT is unavailable for extraction/routing.
- **Live `/metrics` Scrape Endpoint (`PREREQ-OBS-01`):** Must be exposed and scraped in target production before Grafana panels populate live data.

---

## 3. Automated Validation Evidence

Executed `pnpm nx test api --testFile="ai-14-3-dashboard-validation|ai-14-3-scheduling-alerts"`:

- **`2/2` test suites passed (`7/7` tests, `0` failed, `0` skipped)** confirming:
  - All 9 panels have valid units, time-range controls, and canary/non-canary template variables.
  - All PromQL metric names and labels match `AI_METRIC_NAMES` / `AI_METRIC_DEFINITIONS.allowedLabels` with zero `PROHIBITED_METRIC_LABELS`.
  - Every critical AI-14.3.1 alert maps to an actionable runbook in `AI-14-scheduling-agent-runbooks.md`.
  - Controlled test events emit all dashboard-queried Prometheus series via `AiMetricsService.renderPrometheusMetrics()`.
