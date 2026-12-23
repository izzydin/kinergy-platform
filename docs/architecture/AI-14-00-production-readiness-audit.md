# AI-14.0.1 — Production Deployment Architecture Audit

**Document ID:** `AI-14-00-production-readiness-audit`  
**Date:** 2026-12-22  
**Audit Scope:** Repository-grounded audit of Kynergy's current deployment architecture, configuration paths, AI-13.11 risk traceability, and production readiness gaps prior to AI-14 implementation.  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged; audit only)  
**Blocking Risk:** `RISK-PROD-01` (Production enablement of `AI_LANGGRAPH_ENABLED=true` remains blocked)  
**Prerequisite Register:** [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md) (`AI-14.0.2`)  
**Final Readiness Decision:** [AI-14-final-production-readiness-and-enablement-decision.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-final-production-readiness-and-enablement-decision.md) (`AI-14.7.1` — **`NO-GO`**)

---

## 1. Executive Summary

AI-13.11 was **CONDITIONALLY ACCEPTED** (`docs/architecture/AI-13-11-final-acceptance-report.md`): all three original gaps (`GAP-13.11-01`, `GAP-13.11-02`, `GAP-13.11-03`) were resolved in application code and validated in isolated local staging. Deployment of the codebase with `AI_LANGGRAPH_ENABLED=false` is approved, while enabling `AI_LANGGRAPH_ENABLED=true` in production remains gated by `RISK-PROD-01`.

This audit establishes what is **verified in the repository** versus what is **local-only, unimplemented, or unverified** for production:

1. **No Cloud/Cluster IaC in Repository:** `infrastructure/deployment/` contains container build and ingress definitions (`Dockerfile.api`, `Dockerfile.web`, `nginx.conf`), while `docker-compose.production.yml` is explicitly a **local production container verification** file. No Terraform, Kubernetes, Helm, or cloud-provider manifests exist in the repository.
2. **Container Compose Gaps for AI/LangGraph:** `docker-compose.production.yml` does not pass `AI_LANGGRAPH_ENABLED`, `LANGGRAPH_CHECKPOINTER_PROVIDER`, `AI_OLLAMA_BASE_URL`, `AI_LLM_PROVIDER`, `AI_EMBEDDING_PROVIDER`, `AI_CHAT_MODEL`, or `AI_EMBEDDING_MODEL` to the `api` service, and its optional `ollama` service (`profiles: ["ai"]`) has no GPU device reservation.
3. **Prometheus Scrape Endpoint Gap:** `AiMetricsService.renderPrometheusMetrics()` (`apps/api/src/ai/observability/ai-metrics.service.ts:915`) renders Prometheus text format in-memory, but **no NestJS controller exposes a `/metrics` HTTP endpoint**, and no Prometheus or Alertmanager service is provisioned in the compose files.
4. **Process-Wide Feature Flag:** `AI_LANGGRAPH_ENABLED` is a global process-level boolean (`AiConfiguration.langgraphEnabled`). **No per-tenant, per-facility, or per-user scoping exists.**
5. **External Migration Requirement:** `Dockerfile.api` does not copy `prisma/` into the runtime image; `deployment-runbook.md` mandates running `prisma migrate deploy` externally as `kinergy_migrator` before deploying API replicas.

---

## 2. Current-State Architecture & Deployment Flow

### 2.1 Intended Production Topology (Verified from Repo)

Based on `docs/operations/environment-architecture.md`, `docs/operations/deployment-runbook.md`, `infrastructure/deployment/docker/*`, and `docker-compose.production.yml`:

```
[ Browser / Untrusted Client ]
              │ (HTTPS / TLS 1.3 — external TLS termination unverified in repo)
              ▼
    [ Nginx Unprivileged (:8080) ]  (infrastructure/deployment/docker/nginx.conf)
       ├── (/*)     ──► Static React 18 / Vite SPA (/usr/share/nginx/html)
       ├── (/healthz) ► 200 "healthy\n"
       └── (/api/*) ──► [ NestJS 10 API (:3000/api/v1) ]  (Dockerfile.api)
                             │
            ┌────────────────┼────────────────────────────┐
            ▼ (TCP 5432)     ▼ (HTTPS 443)                ▼ (HTTP/HTTPS 11434)
    [ PostgreSQL 16 ]  [ Cloudflare R2 / S3 ]     [ Ollama Inference Service ]
    (pgvector:pg16)    (STORAGE_PROVIDER=s3)      (qwen3:4b + bge-m3:latest)
```

### 2.2 Component-by-Component Verified Facts

| Tier                      | Verified Repository Implementation                                                                                                                                                                                          | Evidence / References                                                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Frontend Hosting**      | React 18 + Vite SPA built in `Dockerfile.web` with `VITE_API_BASE_URL=/api/v1`, `VITE_ENABLE_MSW=false`, served by `nginxinc/nginx-unprivileged:1.27-alpine-slim` (UID 101, port `8080`).                                   | `infrastructure/deployment/docker/Dockerfile.web`, `infrastructure/deployment/docker/nginx.conf`                                                                     |
| **API Hosting**           | NestJS 10 on `node:24.12.0-bookworm-slim` (UID 1000, port `3000`, `tini` PID 1, `read_only: true` in prod compose). Healthcheck probes `GET /api/v1/health`.                                                                | `infrastructure/deployment/docker/Dockerfile.api`, `docker-compose.production.yml`                                                                                   |
| **Reverse Proxy**         | `nginx.conf` proxies `/api` to `http://api:3000` with `proxy_connect_timeout 5s`, `proxy_send_timeout 30s`, `proxy_read_timeout 60s`, `client_max_body_size 10m`.                                                           | `infrastructure/deployment/docker/nginx.conf:63-95`                                                                                                                  |
| **PostgreSQL & Roles**    | `pgvector/pgvector:pg16` with `uuid-ossp`, `pgcrypto`, `pg_trgm`, `vector` extensions. Least-privilege roles: `kinergy_migrator` (DDL+DML) and `kinergy_app` (DML only, `REVOKE CREATE ON SCHEMA public`).                  | `infrastructure/docker/init-prod-roles.sql`, `docs/operations/environment-architecture.md`                                                                           |
| **Migrations**            | `Dockerfile.api` does **not** include `prisma/` in the final `runner` stage. Migrations must run out-of-band as `kinergy_migrator` (`pnpm prisma migrate deploy`) prior to API rollout.                                     | `infrastructure/deployment/docker/Dockerfile.api:64-101`, `docs/operations/deployment-runbook.md:14-16`                                                              |
| **LangGraph Checkpoints** | Durable tables `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, and `ai_scheduling_booking_operations` managed via `PrismaLangGraphCheckpointerAdapter` and `PrismaSchedulingBookingOperationStoreAdapter`.    | `prisma/schema.prisma:1599`, `prisma/migrations/20261217*`, `prisma/migrations/20261218*`, `apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts` |
| **LLM & Embeddings**      | `OllamaLLMAdapter`, `OllamaChatToolLLMAdapter`, and `OllamaEmbeddingAdapter` connect to `AI_OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`). Chat model `qwen3:4b`; embedding model `bge-m3:latest` (`1024` dims).      | `apps/api/src/ai/ai.module.ts:624-682`, `apps/api/src/ai/config/ai.config.ts:75-97`, `apps/api/src/config/env.validation.ts:106-135`                                 |
| **Object Storage**        | `STORAGE_PROVIDER=s3` (Cloudflare R2 / AWS S3) required with bucket + credentials in production; `local` fallback uses `./.storage`.                                                                                        | `apps/api/src/config/env.validation.ts:242-254`, `docs/operations/environment-architecture.md`                                                                       |
| **CI/CD Pipeline**        | GitHub Actions `.github/workflows/ci.yml` validates migrations, `init-staging-roles.sql`, `docker compose ... config -q`, `pnpm test:a11y`, and `pnpm validate` on `main`. No CD/deploy job exists in `.github/workflows/`. | `.github/workflows/ci.yml`                                                                                                                                           |

### 2.3 Observability, Logging & Secrets

- **Metrics & Alerting:**
  - `AiMetricsService` (`apps/api/src/ai/observability/ai-metrics.service.ts`) records LangGraph execution counts/durations (`ai_scheduling_graph_executions_total`, `ai_scheduling_graph_duration_ms`), operation outcomes (`ai_scheduling_operations_total`), security events (`ai_scheduling_security_events`), and RAG/Ollama telemetry.
  - `AiMetricsService.renderPrometheusMetrics()` exists (`line 915`), **but no NestJS controller exposes a `/metrics` scrape endpoint**.
  - In-app operational endpoints exist behind RBAC (`PERMISSIONS.AI.CONVERSATIONS_AUDIT`): `GET /api/v1/ai/monitoring/overview` (`AiMonitoringController`), `GET /api/v1/ai/monitoring/alerts` (`AiAlertingController`), and `GET /api/v1/ai/health/operational` (`AiHealthController`).
  - `SignedWebhookAlertChannelAdapter` supports outbound signed webhook alerts when `AI_ALERT_WEBHOOK_URL` and `AI_ALERT_WEBHOOK_SECRET` are configured (`apps/api/src/config/env.validation.ts:116-117`).
- **Logging & Tracing:** `AiHttpTracingMiddleware` propagates `x-correlation-id` across AI controllers (`apps/api/src/ai/ai.module.ts:192-204`); `StructuredAiLoggerService` and `GlobalExceptionFilter` emit single-line JSON logs with secret/JWT/DSN redaction.
- **Secrets & Startup Validation (`SEC-03`):** `AppModule` runs `validateEnv` (`apps/api/src/config/env.validation.ts`) via `ConfigModule.forRoot()`. When `NODE_ENV=production`:
  - Rejects `DATABASE_URL` containing `localhost`, `127.0.0.1`, or known placeholder passwords.
  - Rejects placeholder `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` and wildcard `CORS_ORIGINS=*`.
  - Requires `AI_PREVIEW_TOKEN_SECRET` (>= 32 chars) if `AI_ENABLED=true`.
  - Requires `AI_OLLAMA_BASE_URL` to use `https:` for any hostname not in `['localhost', '127.0.0.1', '::1', 'ollama']` if `AI_ENABLED=true`.
  - Requires `AI_EMBEDDING_DIMENSIONS === 1024` if `AI_ENABLED=true`.

---

## 3. Configuration Path Trace: `AI_LANGGRAPH_ENABLED` & `LANGGRAPH_CHECKPOINTER_PROVIDER`

### 3.1 `AI_LANGGRAPH_ENABLED` Evaluation Path

1. **Startup Validation (`apps/api/src/config/env.validation.ts`):** `AI_LANGGRAPH_ENABLED` (as well as `AI_LANGGRAPH_RECURSION_LIMIT` and `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS`) is **not** declared in `envSchema`; `validateEnv` passes without validating it.
2. **Configuration Factory (`apps/api/src/ai/ai.module.ts:582-588`):** `AiModule.forRoot()` reads `AI_LANGGRAPH_ENABLED` from `ConfigService` with default `DEFAULT_AI_CONFIG.langgraphEnabled` (`false` at `apps/api/src/ai/config/ai.config.ts:144`). `'false'` or `false` resolves to `false`; any other truthy value resolves to `true`.
3. **Runtime Gate (`apps/api/src/ai/agent/adapters/langgraph-runtime.adapter.ts:32-34`):**
   ```ts
   public isEnabled(): boolean {
     return Boolean(this.config.enabled && this.config.langgraphEnabled);
   }
   ```
   **Both** `AI_ENABLED=true` and `AI_LANGGRAPH_ENABLED=true` are required for LangGraph to be active.
4. **Execution & Routing Call Chain:**
   - `LangGraphExecutionService.isEnabled()` (`apps/api/src/ai/agent/services/langgraph-execution.service.ts:69-71`) delegates to `this.runtime.isEnabled()`.
   - `SchedulingConversationContinuityService.isWorkflowEnabled()` (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts:113-115`) delegates to `this.executionPort.isEnabled()`.
   - `SchedulingTurnRouterService.isSchedulingEnabled()` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts:48-50`) delegates to `this.continuityService.isWorkflowEnabled()`.
   - `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:64-68`):
     - For natural-language turns, checks `this.schedulingTurnRouter.isSchedulingEnabled()`. When `false`, skips scheduling classification and executes ordinary AI-08 RAG (`IGenerateGroundedAnswerUseCase`).
     - Note: If a caller explicitly sends `userMessageMetadata.schedulingAction` while `AI_LANGGRAPH_ENABLED=false`, `RAGTurnPipelineAdapter` routes to `SchedulingTurnRouterService.executeSchedulingTurn()`, which fails closed via `LangGraphExecutionService.execute()` (`InvalidGraphExecutionConfigException`).

### 3.2 `LANGGRAPH_CHECKPOINTER_PROVIDER` Evaluation Path

1. **Startup Validation (`apps/api/src/config/env.validation.ts:108, 297-304`):** Optional enum `'memory' | 'postgres'`. When `AI_ENABLED=true` and `NODE_ENV=production`, setting `'memory'` fails startup validation.
2. **Configuration Factory (`apps/api/src/ai/ai.module.ts:601-620`):**
   - Rejects values other than `'memory'` or `'postgres'`.
   - Rejects `'memory'` when `NODE_ENV === 'production'`.
   - Defaults to `'postgres'` when `NODE_ENV === 'production'` and the variable is unset; otherwise defaults to `'memory'` (`DEFAULT_AI_CONFIG.langgraphCheckpointerProvider`).
3. **Provider Factory (`apps/api/src/ai/agent/agent-runtime.module.ts:63-85`):** `createCheckpointerProvider()` enforces the same `NODE_ENV === 'production'` guard against `'memory'` and requires `PrismaService` when `'postgres'` is selected, returning `PrismaLangGraphCheckpointerAdapter`.

### 3.3 Feature-Flag Scope Analysis

- **Current Scope:** **Environment / process-wide only.** `AI_LANGGRAPH_ENABLED` is a single boolean on `AiConfiguration` (`AI_CONFIG_TOKEN`) evaluated identically for all requests in the NestJS process.
- **No Tenant / Facility / User Isolation:** Neither `RAGTurnPipelineAdapter`, `SchedulingTurnRouterService`, nor `LangGraphRuntimeAdapter` consults `tenantId`, `facilityId`, or `userId` when evaluating whether LangGraph is enabled.
- **Operational Implication:** Enabling `AI_LANGGRAPH_ENABLED=true` on a shared multi-tenant API deployment activates the scheduling agent for **every tenant** served by that deployment. Canary rollout requires an isolated API instance/deployment with its own environment variables unless a tenant-scoped flag mechanism is built.

---

## 4. Local-Only Assumptions from AI-13.11 (Not Portable to Production)

The following AI-13.11 staging conditions were local-only and **must not** be extrapolated to production:

1. **Single-Workstation GPU/VRAM Capacity (`RTX 3060 Ti`, 8192 MiB):** Staging ran `qwen3:4b` (`3033 MB`) + `bge-m3:latest` (`657 MB`) on a local `RTX 3060 Ti` (`~2.9–3.0 GB` free VRAM) with `AI_CHAT_MAX_CONCURRENT_REQUESTS=1`. Production concurrency, multi-tenant load, and latency SLAs cannot be inferred from this hardware.
2. **Small-Sample Benchmarks (`N <= 3`):** AI-13.11 `r3-5` latencies (e.g., `9.5s` availability, `12.45s` rescheduling, `20.5s` RAG) are medians over `N <= 3` runs without P90/P95 tail distribution, and workstation free RAM dipped to `133 MB` under co-located load.
3. **Host/Loopback Service Topology:** Staging ran React (`:4200`) → NestJS (`:3000`) → Docker Postgres (`127.0.0.1:5433`, `kinergy_dev`) → Host Ollama (`127.0.0.1:11434`). Production uses container/VPC networking, TLS, and non-loopback `DATABASE_URL` (`SEC-03`).
4. **Staging Compose Migration Drift:** AI-13.11 noted that `docker-compose.staging.yml` (`:5434`) had migrations behind `kinergy_dev` (`:5433`).
5. **No External Scrape / Alerting Pipeline:** AI-13.11 verified `AiMetricsService.renderPrometheusMetrics()` in integration tests, not live Prometheus scraping or Alertmanager routing.
6. **Nginx Timeout vs. Inference Latency:** `nginx.conf` sets `proxy_read_timeout 60s` and `proxy_send_timeout 30s`; while sufficient for `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS=25000` and `AI_OLLAMA_REQUEST_TIMEOUT_MS=30000`, cold model loads or queued requests under `AI_CHAT_MAX_CONCURRENT_REQUESTS=1` could approach or exceed `30s–60s` if not sized and warmed.

---

## 5. AI-13.11 Risk & Defect Traceability

| ID                                | Status in AI-13.11                                 | Audit Verification & Production Impact                                                                                                                                                                                                         |
| --------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GAP-13.11-01` + `DEF-13.11.2-01` | Resolved in code & local staging                   | Structured actions & Spanish NL confirmations verified; does not block deployment with `AI_LANGGRAPH_ENABLED=false`.                                                                                                                           |
| `GAP-13.11-02`                    | Resolved in code & local staging                   | NL routing & RAG isolation verified; relies on `qwen3:4b` availability and `AI_LANGGRAPH_ENABLED=true`.                                                                                                                                        |
| `GAP-13.11-03`                    | Resolved in local staging                          | Real Postgres + Ollama + browser verified locally; **staging infrastructure does not prove production capacity** (Section 4).                                                                                                                  |
| `RISK-PROD-01`                    | **Active Blocker** for `AI_LANGGRAPH_ENABLED=true` | Confirmed by this audit: missing production hosting/IaC definitions, unprovisioned `/metrics` scrape endpoint + Alertmanager rules, unverified prod DB migration/pool state, unverified prod GPU/Ollama capacity, and process-wide flag scope. |
| `DEF-FG2-01`                      | Open (Medium, non-blocking)                        | `qwen3:4b` (`4B`) occasionally fails schema validation (`EXTRACTION_SCHEMA_VALIDATION_FAILED`) on terse Spanish phrasing; fails closed without RAG fallback. Requires production monitoring/alerting once enabled.                             |
| `DEF-FG1-02/03`                   | Open (Low, UX)                                     | Non-blocking UI polish (`"Conocimiento insuficiente"` banner under scheduling cards; `Nueva Conversación` retains draft text).                                                                                                                 |

---

## 6. Production Dependency Inventory

| Dependency                                         | Required Production State                                                                                                                                           | Current Repo / Verification Status                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Container Runtime / Orchestrator**               | Managed container host or Kubernetes/ECS/Compose host running `api` + `web`                                                                                         | **Unverified** — only `Dockerfile.api`, `Dockerfile.web`, `nginx.conf`, and local `docker-compose.production.yml` exist. |
| **PostgreSQL 16 + `pgvector`**                     | Managed/dedicated cluster, `pgvector` + `pg_trgm` + `pgcrypto` + `uuid-ossp`, `kinergy_migrator` + `kinergy_app` roles, TLS, backups                                | **Unverified** — `init-prod-roles.sql` exists; prod host, SSL mode, `max_connections`, and migration state unknown.      |
| **Prisma Migrations (`20261217*`, `20261218*`)**   | Applied via `kinergy_migrator` before API rollout                                                                                                                   | **Unverified** on target production DB.                                                                                  |
| **Ollama Inference (`qwen3:4b`, `bge-m3:latest`)** | Dedicated GPU host/service reachable from `api` (HTTPS if non-internal host), models pre-pulled & warmed                                                            | **Unverified** — `docker-compose.production.yml` has no GPU reservation and omits Ollama env vars from `api`.            |
| **Object Storage (`STORAGE_PROVIDER=s3`)**         | Cloudflare R2 / S3 private bucket + credentials                                                                                                                     | **Unverified** in target production environment.                                                                         |
| **Prometheus & Alertmanager**                      | `/metrics` HTTP endpoint (or alternative exporter) + scrape job + alert rules for `OUTCOME_UNKNOWN`, `EXTRACTION_TIMEOUT`, `ROUTING_CLASSIFICATION_FAILED`, DB pool | **Missing in code & infra** — `renderPrometheusMetrics()` has no controller route; no Alertmanager config in repo.       |
| **Secrets & TLS**                                  | Secret manager injecting `DATABASE_URL`, `JWT_*`, `AI_PREVIEW_TOKEN_SECRET`, `STORAGE_S3_*`, `AI_ALERT_WEBHOOK_SECRET`; TLS ingress                                 | **Unverified** — `env.validation.ts` enforces rules at startup, but secret store & TLS termination are external to repo. |

---

## 7. Missing Production Facts Requiring Infrastructure-Owner Input

The following inputs **cannot** be determined from the repository and must be provided by the infrastructure/platform owner before AI-14 execution:

1. **Hosting Platform & Topology:** Where are `api` and `web` deployed in production (e.g., Kubernetes, ECS, bare-metal Docker Compose, PaaS), and how many `api` replicas run? (Critical because `SchedulingConversationContinuityService` uses process-level single-flight locking and `AiMetricsService` stores metrics in-process memory.)
2. **PostgreSQL Hosting & Pool Budget:** What is the production PostgreSQL host, `max_connections`, TLS (`sslmode`) configuration, and backup/WAL schedule? Are `20261217*` and `20261218*` migrations already applied?
3. **LLM / Embedding Hosting & GPU Sizing:** Where will Ollama run in production, what GPU/VRAM hardware is allocated, is it shared with other workloads, and what is the network path + TLS/auth between `api` and Ollama?
4. **Observability & Alerting Stack:** What metrics collector and alerting platform are used in production (Prometheus/Grafana/Alertmanager vs. webhook-only `AI_ALERT_WEBHOOK_URL`), and how should `AiMetricsService` be scraped?
5. **Canary Isolation Boundary:** Since `AI_LANGGRAPH_ENABLED` is process-wide, will canary validation use a separate staging/canary API deployment, or is a per-tenant/per-facility feature flag required before production rollout?
6. **Production Traffic & Concurrency Targets:** Expected peak concurrent chat/scheduling turns and target P95 latency SLA.

---

## 8. Initial Readiness Findings & Blockers

- **Safe Now:** Deploying the current codebase with `AI_LANGGRAPH_ENABLED=false` (and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` when `NODE_ENV=production` + `AI_ENABLED=true`) is safe and preserves all existing RAG and platform functionality.
- **Hard Blockers for `AI_LANGGRAPH_ENABLED=true` (`RISK-PROD-01`):**
  1. **No `/metrics` HTTP endpoint or production alerting rules** wired for Prometheus/Alertmanager.
  2. **Unverified production deployment manifest & AI env wiring** (`docker-compose.production.yml` lacks AI/LangGraph env vars on `api` and GPU passthrough on `ollama`).
  3. **Unverified production PostgreSQL migration state, pool sizing, and backup/reconciliation runbook** for `ai_langgraph_checkpoints` and `ai_scheduling_booking_operations`.
  4. **Unverified production GPU/Ollama capacity & network/TLS connectivity** for `qwen3:4b` and `bge-m3:latest`.
  5. **Process-wide flag scope** without tenant-level isolation, requiring an isolated canary deployment boundary.

---

## 9. Recommended Follow-Up Tasks (AI-14.1 through AI-14.7)

- **AI-14.1 — Production Topology & Infrastructure Discovery:** Collect infrastructure-owner answers for Section 7 (orchestrator, replica count, Postgres specs, GPU/Ollama host, secret manager, TLS ingress) and document the target production topology.
- **AI-14.2 — Deployment & Environment Configuration Alignment:** Update production deployment manifests/compose templates (`docker-compose.production.yml` or target IaC) to wire `AI_LANGGRAPH_ENABLED=false` (default), `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, `AI_OLLAMA_BASE_URL`, GPU reservations, and add `AI_LANGGRAPH_*` validation to `envSchema` (`apps/api/src/config/env.validation.ts`).
- **AI-14.3 — Database Migration, Pool & Backup Verification:** Verify `prisma migrate status` / `deploy` for `20261217*` and `20261218*` on staging and target production DBs, validate `kinergy_app` vs `kinergy_migrator` permissions on new tables, and verify pre-migration backup/restore scripts.
- **AI-14.4 — Production Ollama & GPU Capacity Validation:** Provision/verify the target Ollama host (`qwen3:4b` + `bge-m3:latest`), verify TLS/internal network connectivity, and run load/concurrency tests against production-equivalent hardware (replacing `RTX 3060 Ti` assumptions).
- **AI-14.5 — Prometheus `/metrics` Exposure & Alerting Rules:** Expose `AiMetricsService.renderPrometheusMetrics()` via a secured/internal metrics endpoint (or confirm webhook alerting strategy), configure Prometheus scraping, and define Alertmanager rules for `OUTCOME_UNKNOWN`, `EXTRACTION_TIMEOUT`, `ROUTING_CLASSIFICATION_FAILED`, and DB pool saturation.
- **AI-14.6 — Canary Isolation & Rollout Strategy:** Establish an isolated canary deployment boundary (or implement tenant-scoped gating if shared-process canary is required) and validate the emergency kill-switch (`AI_LANGGRAPH_ENABLED=false`) and `OUTCOME_UNKNOWN` reconciliation procedure.
- **AI-14.7 — Production Canary Execution & Go-Live Gate:** Execute controlled canary enablement (`AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`), monitor `DEF-FG2-01` extraction failure rates and latency SLAs, and issue the final AI-14 go/no-go decision.
