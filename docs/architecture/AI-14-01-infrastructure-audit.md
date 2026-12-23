# AI-14.1.1 — Production Infrastructure Audit

**Document ID:** `AI-14-01-infrastructure-audit`  
**Date:** 2026-12-22  
**Audit Type:** Read-Only Production Infrastructure & Topology Audit  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged; no production enablement authorized)  
**Related Documents:**

- [AI-14-00-production-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-00-production-readiness-audit.md)
- [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md)
- [AI-13-11-final-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-13-11-final-acceptance-report.md)

---

## 1. Executive Summary

This audit evaluates Kynergy's production infrastructure readiness across compute, database, LangGraph checkpointing, LLM/embedding inference, observability, security, networking, and failure isolation.

**Core Conclusion:** The application codebase enforces strict production configuration invariants (`NODE_ENV=production`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, `SEC-03` non-localhost DB guard, least-privilege `kinergy_app` DB role, non-root hardened containers). However, **target production infrastructure is not provisioned or verifiable from the repository**: no cloud/cluster IaC exists, `docker-compose.production.yml` is a local verification manifest lacking AI/LangGraph wiring and GPU passthrough, no `/metrics` HTTP scrape endpoint is exposed, and infrastructure-owner inputs remain missing (`BLOCKED`).

---

## 2. Dependency Topology & Ownership Status

| Dependency                                | Verified Repo Definition / Location                                                                                                                              | Target Production Location & Ownership                                                                                                                                                                             | Status                                  |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| **Web / Reverse Proxy**                   | `infrastructure/deployment/docker/Dockerfile.web` + `nginx.conf` (`nginxinc/nginx-unprivileged:1.27-alpine-slim`, UID 101, `:8080`)                              | **Missing** — Target orchestrator/ingress & TLS termination unverified. Owner: _Platform / Infrastructure Lead_                                                                                                    | `BLOCKED`                               |
| **NestJS API Runtime**                    | `infrastructure/deployment/docker/Dockerfile.api` (`node:24.12.0-bookworm-slim`, UID 1000, `:3000/api/v1`, `tini`)                                               | **Missing** — Target host/cluster, replica count, and memory limits unverified. Owner: _Platform / Infrastructure Lead_                                                                                            | `BLOCKED`                               |
| **PostgreSQL Primary DB**                 | `pgvector/pgvector:pg16`, `init-prod-roles.sql` (`kinergy_migrator` DDL, `kinergy_app` DML-only), `PrismaService`                                                | **Missing** — Production DB host, `max_connections`, SSL (`verify-full`), and migration state unverified. Owner: _Database Administrator / SRE_                                                                    | `BLOCKED`                               |
| **LangGraph Checkpointer**                | `PrismaLangGraphCheckpointerAdapter` → `ai_langgraph_checkpoints` & `ai_langgraph_checkpoint_writes` (`prisma/schema.prisma`)                                    | Co-located in PostgreSQL Primary DB (`LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` mandatory in prod). Owner: _Backend AI Engineering + DBA_                                                                          | `BLOCKED` (awaits prod DB verification) |
| **LLM Inference (`qwen3:4b`)**            | `OllamaLLMAdapter` & `OllamaChatToolLLMAdapter` → `AI_OLLAMA_BASE_URL`                                                                                           | **Missing** — Target GPU host, VRAM allocation, TLS, and concurrency capacity unverified (`docker-compose.production.yml` `ollama` lacks GPU reservation). Owner: _Platform / Infrastructure Lead + AI Operations_ | `BLOCKED`                               |
| **Embedding Inference (`bge-m3:latest`)** | `OllamaEmbeddingAdapter` → `AI_OLLAMA_BASE_URL` (`AI_EMBEDDING_DIMENSIONS=1024`)                                                                                 | **Missing** — Shared or dedicated Ollama host unverified. Owner: _Platform / Infrastructure Lead + AI Operations_                                                                                                  | `BLOCKED`                               |
| **Prometheus & Alerting**                 | `AiMetricsService.renderPrometheusMetrics()` (`ai-metrics.service.ts:915`), `AiMonitoringController`, `AiAlertingController`, `SignedWebhookAlertChannelAdapter` | **Missing** — No `/metrics` HTTP controller route exists; no Prometheus/Alertmanager deployment in repo. Owner: _Backend AI Engineering + AI Operations / SRE_                                                     | `BLOCKED`                               |
| **Logs & Correlation IDs**                | `StructuredAiLoggerService`, `AiHttpTracingMiddleware` (`x-correlation-id`), `GlobalExceptionFilter` (JSON stdout/stderr + secret redaction)                     | Stdout/stderr JSON emission verified in code; external log aggregation/retention pipeline unverified. Owner: _Platform / Infrastructure Lead_                                                                      | `BLOCKED` (external sink unverified)    |
| **Secrets Management**                    | Runtime env vars validated by `validateEnv` (`apps/api/src/config/env.validation.ts`); `.env` excluded by `.dockerignore`                                        | External secret store (AWS/GCP Secret Manager or Vault per `environment-architecture.md`) unverified. Owner: _Platform / Infrastructure Lead_                                                                      | `BLOCKED`                               |
| **Persistent Storage & Backups**          | `S3StorageAdapter` (`STORAGE_PROVIDER=s3` for Cloudflare R2/S3) + `infrastructure/scripts/backup-staging-db.sh` (`pg_dump -Fc` + SHA256)                         | Prod R2/S3 bucket, automated `pg_dump`/WAL backup schedule, and restore drill unverified. Owner: _Database Administrator / SRE_                                                                                    | `BLOCKED`                               |

---

## 3. Verified Production Configuration Requirements

Verified against `apps/api/src/config/env.validation.ts`, `apps/api/src/ai/ai.module.ts`, `apps/api/src/ai/config/ai.config.ts`, and `apps/api/src/ai/agent/agent-runtime.module.ts`:

1. **`NODE_ENV=production`:**
   - `SEC-03` rejects `DATABASE_URL` containing `localhost`, `127.0.0.1`, or known placeholder passwords.
   - Rejects placeholder `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` and wildcard `CORS_ORIGINS=*`.
   - Requires `AI_PREVIEW_TOKEN_SECRET` (`>= 32` chars) and `AI_EMBEDDING_DIMENSIONS=1024` when `AI_ENABLED=true`.
   - Requires `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY_ID`, and `STORAGE_S3_SECRET_ACCESS_KEY` when `STORAGE_PROVIDER=s3`.
2. **`LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`:**
   - Strictly enforced in `NODE_ENV=production` at three layers: `env.validation.ts:297-304`, `ai.module.ts:601-620` (defaults to `'postgres'` in production if unset, throws on `'memory'`), and `agent-runtime.module.ts:73-77`.
3. **`AI_LANGGRAPH_ENABLED` (Explicitly Controlled, Default `false`):**
   - Defaults to `false` (`ai.config.ts:144`). Both `AI_ENABLED=true` and `AI_LANGGRAPH_ENABLED=true` are required (`langgraph-runtime.adapter.ts:33`).
   - **Gap Found:** `AI_LANGGRAPH_ENABLED`, `AI_LANGGRAPH_RECURSION_LIMIT`, and `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` are not declared in `envSchema` (`env.validation.ts`).
   - **Scope:** Process-wide boolean only; no per-tenant or per-facility isolation exists.
4. **Required Model & Endpoint Configuration:**
   - `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`
   - `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`, `AI_EMBEDDING_DIMENSIONS=1024`
   - `AI_OLLAMA_BASE_URL` must use `https:` in `NODE_ENV=production` for any host outside `['localhost', '127.0.0.1', '::1', 'ollama']` (`env.validation.ts:276-288`).
   - **Gap Found:** `docker-compose.production.yml` does not pass `AI_LANGGRAPH_*`, `LANGGRAPH_CHECKPOINTER_PROVIDER`, `AI_OLLAMA_BASE_URL`, `AI_LLM_PROVIDER`, `AI_EMBEDDING_PROVIDER`, `AI_CHAT_MODEL`, or `AI_EMBEDDING_MODEL` to `api`.

---

## 4. Network Paths, Security, Timeouts & Access Restrictions

| Path                            | Protocol & Port                  | Verified Repo Controls                                                                                                                                                                                                                           | Unverified / Blocked Production Items                                                                          |
| ------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| **Client → Nginx (`web`)**      | HTTPS (443) → Nginx `:8080`      | OWASP headers (`X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`), `client_max_body_size 10m`, gzip, `server_tokens off`.                                                                                              | External TLS 1.3 termination, WAF/CDN, and domain DNS.                                                         |
| **Nginx → NestJS (`api`)**      | HTTP `:3000` (`http://api:3000`) | `proxy_connect_timeout 5s`, `proxy_send_timeout 30s`, `proxy_read_timeout 60s`; structured JSON `502` on upstream failure (`nginx.conf:63-102`).                                                                                                 | Alignment of `proxy_read_timeout 60s` with worst-case cold-load/queued LLM latency.                            |
| **NestJS (`api`) → PostgreSQL** | TCP `5432`                       | `kinergy_app` DML-only role (`init-prod-roles.sql`), `connection_limit=10&pool_timeout=20` in prod compose, `2000ms` readiness ping (`app.controller.ts`).                                                                                       | Private VPC subnetting, `DATABASE_SSL=true` / `sslmode=verify-full`, `max_connections` budget across replicas. |
| **NestJS (`api`) → Ollama**     | HTTP/HTTPS `11434`               | `env.validation.ts` enforces HTTPS for non-internal hosts; `kinergy-ai-internal` bridge (`internal: true`) in prod compose; `AI_OLLAMA_REQUEST_TIMEOUT_MS=30000`, `AI_OLLAMA_HEALTH_TIMEOUT_MS=3000`, `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS=25000`. | Service-to-service auth (none built into Ollama by default), TLS certs if remote, firewall rules.              |
| **NestJS (`api`) → R2 / S3**    | HTTPS `443`                      | Signed URLs (`900s` TTL), tenant-prefixed keys, credentials via env.                                                                                                                                                                             | Production bucket policy, versioning, object lock.                                                             |

---

## 5. Resource Limits, Health Checks, Restarts & Failure Behavior

- **Container Limits (`docker-compose.production.yml`):**
  - `postgres`: `2g` RAM, `2.0` CPUs, `pids_limit: 256`, `restart: unless-stopped`, `no-new-privileges: true`, `cap_drop: ALL` (+ minimal `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`).
  - `api`: `2g` RAM, `2.0` CPUs, `pids_limit: 256`, `read_only: true`, `/tmp` tmpfs `64m`, `restart: unless-stopped`. _(Note: `AI-13-FG3` recommended `>= 4 GB` headroom for AI workloads.)_
  - `web`: `512m` RAM, `1.0` CPU, `pids_limit: 128`, `read_only: true`, `restart: unless-stopped`.
  - `ollama` (`profiles: ["ai"]`): `8g` RAM, `pids_limit: 256`, **no GPU device reservation** (`deploy.resources.reservations.devices` absent).
- **Health Checks:**
  - `GET /api/v1/health/liveness` (in-memory process check) and `GET /api/v1/health/readiness` (`SELECT 1` with `2000ms` timeout, returns `503` on DB failure) in `apps/api/src/app.controller.ts`.
  - `GET /api/v1/ai/health` (RBAC `ai.knowledge.query`) and `GET /api/v1/ai/health/operational` (RBAC `ai.conversations.audit`) in `apps/api/src/ai/controllers/ai-health.controller.ts`.
- **Startup Failure Behavior:** `AiModule.onApplicationBootstrap()` (`apps/api/src/ai/ai.module.ts:207-231`) catches AI probe errors and logs a warning so the **core platform remains operational** even if Ollama is offline.

---

## 6. Single Points of Failure (SPOFs) & Blast-Radius Analysis

1. **PostgreSQL Primary Database (Total SPOF):** Shared by core clinic/gym/scheduling APIs, `ai_conversations`, `ai_langgraph_checkpoints`, and `ai_scheduling_booking_operations`. A DB outage or connection-pool exhaustion impacts **all** platform operations.
2. **Ollama Inference Service (AI SPOF):** Shared by `qwen3:4b` (scheduling routing, intent extraction, and ordinary RAG generation) and `bge-m3:latest` (embeddings). Under `AI_CHAT_MAX_CONCURRENT_REQUESTS=1`, heavy scheduling traffic contends directly with ordinary RAG generation.
3. **Blast Radius on Non-AI Operations:** **Isolated.** Inference or LangGraph checkpointer failures do **not** affect non-AI endpoints (appointments, clients, billing, gym, kinesiology).
4. **Blast Radius on Ordinary RAG Operations:**
   - When **`AI_LANGGRAPH_ENABLED=false`**: Ordinary RAG is **completely isolated** from LangGraph and `ai_langgraph_checkpoints`.
   - When **`AI_LANGGRAPH_ENABLED=true`**: `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:69-135`) calls `inspectActiveWorkflow()` (reads `ai_langgraph_checkpoints`) and `classifyTurn()` (calls `qwen3:4b`) on **every** natural-language turn _before_ routing `NON_SCHEDULING` turns to RAG. Consequently, a checkpointer schema/DB failure (`ROUTING_INSPECTION_FAILED`) or Ollama failure (`ROUTING_CLASSIFICATION_FAILED`) **fails closed and blocks ordinary RAG conversation turns** while `AI_LANGGRAPH_ENABLED=true`.
5. **Single-Process Statefulness:** `SchedulingConversationContinuityService` uses process-level single-flight locking (`activeThreads` / mutex), and `AiMetricsService` stores metrics in-process memory. Multi-replica API deployments require sticky/distributed awareness or per-pod `/metrics` scraping.

---

## 7. Missing Infrastructure-Owner Inputs (`BLOCKED`)

1. Production compute platform (Kubernetes / ECS / Docker Compose / PaaS) and `api` replica count.
2. Production PostgreSQL host, `max_connections`, TLS `sslmode`, migration status (`20261217*`, `20261218*`), and backup/WAL schedule.
3. Production Ollama GPU hardware, VRAM allocation, network/TLS path, and authentication mechanism.
4. Production Prometheus scraping topology, Alertmanager / webhook routing, and log aggregation sink.
5. Production secret manager and Cloudflare R2 / S3 bucket configuration.
6. Approved canary isolation boundary (dedicated canary API instance vs. tenant-scoped feature flag).

---

## 8. Risks & Remediation Recommendations

| Risk / Finding                                                                      | Severity     | Remediation Recommendation (For AI-14.2 – AI-14.6)                                                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No cloud/cluster IaC & incomplete `docker-compose.production.yml` AI wiring         | **Critical** | Obtain infra-owner topology (`AI-14.1`); wire `AI_LANGGRAPH_ENABLED=false`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, `AI_OLLAMA_BASE_URL`, and GPU reservations (`AI-14.2`).                                         |
| No `/metrics` HTTP endpoint or Alertmanager rules                                   | **Critical** | Expose secured/internal `/metrics` route for `AiMetricsService.renderPrometheusMetrics()` and deploy alert rules for `OUTCOME_UNKNOWN`, `EXTRACTION_TIMEOUT`, `ROUTING_CLASSIFICATION_FAILED`, and DB pool (`AI-14.5`). |
| Ordinary RAG blocked on routing/checkpoint failure when `AI_LANGGRAPH_ENABLED=true` | **High**     | Verify high availability of `ai_langgraph_checkpoints` (`AI-14.3`) and Ollama (`AI-14.4`), and maintain `AI_LANGGRAPH_ENABLED=false` kill-switch readiness (`AI-14.6`).                                                 |
| Process-wide `AI_LANGGRAPH_ENABLED` without tenant isolation                        | **Critical** | Enforce isolated canary API deployment for `AI-14.6`/`AI-14.7` or implement tenant-scoped gating before shared-cluster enablement.                                                                                      |
| `AI_LANGGRAPH_*` absent from `envSchema` (`env.validation.ts`)                      | **Medium**   | Add `AI_LANGGRAPH_ENABLED`, `AI_LANGGRAPH_RECURSION_LIMIT`, and `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` to `envSchema` (`AI-14.2`).                                                                                         |
