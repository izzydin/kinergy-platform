# ADR-001: Kynergy Intelligence Administrative Monitoring Dashboard

- **Status:** `ACCEPTED_WITH_LIMITATIONS`
- **Date:** 2026-12-09
- **Milestone:** AI-11.7.2 (Architecture Decision Only — No Implementation)
- **Audit Basis:** [AI-11.7-MONITORING-READINESS-AUDIT.md](file:///c:/Projects/kinergy-platform/docs/ai/observability/AI-11.7-MONITORING-READINESS-AUDIT.md)

---

## 1. Context

Based on AI-11.7.1, Kynergy already implements 60 bounded AI metrics in `AiMetricsRegistry`, `GET /ai/health/operational` (`AiHealthService`), and `GET /api/v1/ai/knowledge/ingestion/operational` (`IngestionOperationalReportService`), **but has no Prometheus, Grafana, OpenTelemetry Collector, or time-series database (TSDB)** deployed in `docker-compose*.yml` or `package.json`.

We must decide whether to extend an external monitoring platform or implement a dedicated Kynergy administrative dashboard inside the existing NestJS + React application.

---

## 2. Alternatives Considered

### Option A — Extend an Existing Monitoring Platform (Prometheus + Grafana)

- **Pros:** Native TSDB retention, PromQL time-range queries, mature alerting/visualization.
- **Cons:** Neither Prometheus nor Grafana exists in the repository today. Deploying them adds 2+ containers, requires duplicating or federating Kynergy's tenant-scoped RBAC (`ai.conversations.audit`, `ai.documents.manage`), cannot natively render Kynergy's multi-dimension `AiOperationalHealthReport` or tenant-scoped ingestion diagnostics without custom exporters, and increases local dev/demo footprint.
- **Verdict:** **Rejected for AI-11.7** (deployment complexity and RBAC duplication outweigh current value; `AiMetricsService.renderPrometheusMetrics()` remains available for future optional scraping).

### Option B — Dedicated Kynergy Administrative Dashboard (Selected)

- **Pros:** Reuses existing NestJS RBAC (`AuthenticationGuard`, `AuthorizationGuard`), `AiHealthService`, `IngestionOperationalReportService`, `AiMetricsService`, `IntelligenceLayout`, and `@kinergy-platform/ui`. Zero new containers, zero second metrics database, strict tenant isolation and privacy sanitization.
- **Cons / Limitations:** `AiMetricsRegistry` is process-local in-memory without timestamps, so RAG request/retrieval/generation/token metrics reflect **current process cumulative totals & histogram distributions** rather than multi-day time-series curves. Only ingestion job counts (`IngestionOperationalReportService`) support DB-backed `1h | 24h | 7d` windows today.
- **Verdict:** **`ACCEPTED_WITH_LIMITATIONS`**.

### Option C — Hybrid Architecture (Prometheus/Grafana + Kynergy Operational Summary)

- **Pros:** Combines long-term TSDB retention with in-app operational summary.
- **Cons:** Introduces external platform maintenance and duplicate visualization surfaces when no Prometheus/Grafana stack is currently deployed.
- **Verdict:** **Deferred** until multi-node production requires external TSDB retention.

---

## 3. Evaluation Matrix (Summary)

| Criterion                           | Option A (External Platform)         | Option B (Dedicated Dashboard)                       | Option C (Hybrid) |
| ----------------------------------- | ------------------------------------ | ---------------------------------------------------- | ----------------- |
| Reuse of existing infrastructure    | Low (must deploy Prometheus/Grafana) | **High** (reuses NestJS, React, AI-11.4–11.6)        | Medium            |
| RBAC & tenant isolation             | Complex (external SSO/proxy sync)    | **Native** (`ai.conversations.audit`, `tenantId`)    | Complex           |
| Historical time-series reporting    | **High** (TSDB)                      | Limited (DB-backed ingestion windows; in-memory RAG) | High              |
| Deployment & maintenance simplicity | Low (+2 containers)                  | **High** (0 new containers)                          | Low               |
| Avoidance of duplicated telemetry   | Medium                               | **High** (`AiMetricsService` single source of truth) | Medium            |

---

## 4. Consequences & Limitations

- **No Second Metrics DB:** All metrics remain owned by `AiMetricsService` / `AiMetricsRegistry` and existing PostgreSQL ingestion tables.
- **Explicit Historical Limitation:** The dashboard must clearly label process-local cumulative RAG metrics vs. DB-windowed ingestion metrics (`1h | 24h | 7d`) and must **not** fabricate time-series history.
- **Future Compatibility:** Exposing `GET /metrics` via `AiMetricsService.renderPrometheusMetrics()` remains non-breaking if Option C is adopted later.
