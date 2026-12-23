# AI-13 Remediation 3 — R3.1: Staging Environment Audit & Readiness

**Date:** 2026-12-21  
**Target Gap:** `GAP-13.11-03` (End-to-end staging smoke test with real PostgreSQL, real Ollama `qwen3:4b`, NestJS + LangGraph, and React browser UI)  
**Readiness Decision:** **READY WITH LIMITATIONS** _(ready for isolated local staging execution; Docker `kinergy-staging-postgres` `:5434` requires migration repair before use)_  
**Global Flag Status:** `AI_LANGGRAPH_ENABLED` remains `false` by default in `DEFAULT_AI_CONFIG` and `.env`.

---

## 1. Staging Environment Architecture Summary

Two local PostgreSQL 16 + `pgvector` environments and one host runtime exist on the workstation:

| Component                        | Local Isolated Staging (Active Candidate)                                                                                                                                    | Dedicated Docker Staging (`docker-compose.staging.yml`)                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PostgreSQL (`pgvector:pg16`)** | `kinergy-demo-postgres` on `127.0.0.1:5433` (Up 11h, healthy)                                                                                                                | `kinergy-staging-postgres` on `127.0.0.1:5434` (Up 11h, healthy)                                                                                     |
| **Prisma Migration State**       | **Up to date** (`20261218000000_add_ai_scheduling_booking_operations`, `20261217000000_add_ai_langgraph_checkpoints`, `20261217000001_drop_lg_checkpoint_writes_fk` applied) | **Behind / Stalled** (`20261104000000_align_treatment_sessions_and_scheduling_schema` has `applied=false`; Dec 2026 AI/LangGraph migrations missing) |
| **Backend (NestJS API)**         | Host process listening on `:3000` (`/api/v1/health` → `ok`, DB `connected`, `2ms`; `/api/v1/ai/health` → `401` JWT-protected)                                                | `kinergy-staging-api` container not running (`docker-compose.staging.yml` targets `:3001`, `kinergy_app` DML-only role)                              |
| **Frontend (React 18 + Vite)**   | Host Vite dev server listening on `http://localhost:4200` (`VITE_API_BASE_URL` → `http://localhost:3000/api/v1`)                                                             | `kinergy-staging-web` container not running (`:8081`)                                                                                                |
| **Ollama Inference**             | Host service on `127.0.0.1:11434` (`qwen3:4b` + `bge-m3:latest`)                                                                                                             | No `AI_OLLAMA_BASE_URL` or `host.docker.internal` bridge configured in `docker-compose.staging.yml`                                                  |
| **Browser Environment**          | Local Chromium/Chrome via browser automation against `http://localhost:4200`                                                                                                 | N/A until staging containers are migrated and started                                                                                                |
| **Workload Isolation**           | Local single-developer workstation; `kinergy-demo-postgres` isolated from production                                                                                         | Isolated Docker bridge network `kinergy-staging-network`                                                                                             |

---

## 2. Configuration & Dependency Inventory

- **AI & LangGraph Config (`apps/api/src/ai/config/ai.config.ts` & `apps/api/src/ai/ai.module.ts`):**
  - `AI_ENABLED` (default `false`), `AI_LLM_PROVIDER` (default `'mock'`), `AI_EMBEDDING_PROVIDER` (default `'mock'`), `AI_OLLAMA_BASE_URL` (default `'http://127.0.0.1:11434'`).
  - `AI_CHAT_MODEL` (`'qwen3:4b'`), `AI_CHAT_TEMPERATURE` (`0.2`), `AI_CHAT_MAX_TOKENS` (`512`), `AI_CHAT_CONTEXT_WINDOW` (`4096`), `AI_CHAT_MAX_CONCURRENT` (`1`).
  - `AI_REQUEST_TIMEOUT_MS` (`30000`), `AI_GENERATION_TIMEOUT_MS` (`20000`), `AI_GENERATION_MAX_RETRIES` (`1`).
  - `AI_LANGGRAPH_ENABLED` (default `false`), `AI_LANGGRAPH_RECURSION_LIMIT` (`10`), `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` (`25000`).
  - `LANGGRAPH_CHECKPOINTER_PROVIDER` (defaults to `'postgres'` in `NODE_ENV=production`, `'memory'` in `NODE_ENV=development`; `'memory'` is rejected in `NODE_ENV=production`).
- **Checkpointer & Operation Persistence:**
  - `PrismaLangGraphCheckpointerAdapter` (`apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts`) uses Prisma DML (`aiLanggraphCheckpoint`) with `tenantId` scoping — no runtime DDL, compatible with `kinergy_app` once migrations are deployed.
  - `PrismaSchedulingBookingOperationStoreAdapter` persists durable booking/reschedule/cancel operations (`ai_scheduling_booking_operations`).
- **Frontend Config (`apps/web/vite.config.ts`):**
  - Dev server on `localhost:4200`; `VITE_API_BASE_URL` defaults to `http://localhost:3000/api/v1` in non-production mode and `/api/v1` in production mode.

---

## 3. PostgreSQL, Ollama & Browser Connectivity Plan

1. **PostgreSQL (`127.0.0.1:5433`, `kinergy_dev`):** Verified reachable and schema-current; backend connects via `DATABASE_URL` in `.env` (never printed in reports).
2. **Ollama (`127.0.0.1:11434`):** Verified reachable from host NestJS API via HTTP (`ollamaBaseUrl = http://127.0.0.1:11434`). Warm up `bge-m3:latest` and `qwen3:4b` before smoke tests to avoid cold-load latency.
3. **Browser-to-Backend (`http://localhost:4200` → `http://localhost:3000/api/v1`):** Authenticate using synthetic staff credentials via the login UI (`POST /api/v1/auth/login`), using HTTP-only cookie / JWT session without exposing secrets.

---

## 4. Model & Hardware Capability Report (Directly Observed)

- **System RAM:** `15.86 GB` (`15.863 GB` total physical memory).
- **GPU:** `NVIDIA GeForce RTX 3060 Ti`, `8192 MiB` total VRAM, `6449 MiB` free VRAM (driver `616.92`).
- **Installed Ollama Models (`http://127.0.0.1:11434/api/tags` & `ollama list`):**
  - `qwen3:4b`: `4.0B` parameters, `Q4_K_M` quantization, `2.5 GB` on disk (`2497293931` bytes).
  - `bge-m3:latest`: `566.70M` parameters, `F16` quantization, `1.2 GB` on disk (`1157672605` bytes).
- **Live Inference Probe (`/api/generate` with `num_ctx=4096`):**
  - Succeeded (`done: true`, `eval_count: 99`, `total_duration_ms: 5977` cold start).
  - `ollama ps` confirmed: `qwen3:4b`, `3.2 GB` VRAM, **`100% GPU`**, `CONTEXT: 4096`, `RUNNER: llamacpp`.

---

## 5. Synthetic Test-Data Plan

- **Tenant & Facility:** Use existing synthetic tenant `tenant-kinergy-main` (never production data).
- **Synthetic Staff Actors (`kinergy_dev.users`):**
  - Receptionist: `reception.demo@kinergy.platform` (`usr-demo-reception-001`)
  - Owner/Admin (for RAG/setup checks): `owner@kinergy.platform`
  - Professional: `therapist.demo@kinergy.platform` (`usr-demo-therapist-001`) / `trainer.demo@kinergy.platform` (`usr-demo-trainer-002`)
- **Synthetic Clients & Knowledge:** `18` synthetic clients and `2247` synthetic knowledge documents already seeded in `kinergy_dev`.
- **Identification & Cleanup:**
  - Prefix smoke-test conversation titles/notes with `[R3-SMOKE]` and use deterministic future dates/times outside active demo slots.
  - After R3.2, cancel/delete any `[R3-SMOKE]` appointments, booking operations, and test conversations so `kinergy_dev` returns to baseline.

---

## 6. End-to-End Smoke-Test Matrix (for R3.2)

| #   | Scenario                         | Expected Result                                                                                                        | Evidence to Capture                        |
| --- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1   | PostgreSQL & Prisma readiness    | `/api/v1/health` returns `ok` + `connected`; `ai_langgraph_checkpoints` & `ai_scheduling_booking_operations` queryable | Health JSON + SQL row counts               |
| 2   | Ollama & `qwen3:4b` inference    | `/api/v1/ai/health` `OPERATIONAL`; `qwen3:4b` responds on GPU                                                          | `/api/v1/ai/health` + `ollama ps`          |
| 3   | LangGraph checkpoint persistence | Multi-turn state persists in `ai_langgraph_checkpoints` and survives turn reload                                       | DB checkpoint row count / thread ID        |
| 4   | NL Availability                  | `"¿Qué horarios hay disponibles mañana?"` → `AVAILABILITY_SLOTS` card in browser                                       | UI screenshot + API response               |
| 5   | NL Booking + Confirmation        | NL booking → `PROPOSAL_CONFIRMATION` → `"Sí, confirmo la reserva."` → `OPERATION_RESULT` + DB appointment              | UI screenshot + `appointments` row         |
| 6   | NL Rescheduling + Confirmation   | NL reschedule → `PROPOSAL_CONFIRMATION` → `"Sí, confirmo el cambio."` → updated slot in DB                             | UI screenshot + updated `appointments` row |
| 7   | NL Cancellation + Confirmation   | NL cancel → `PROPOSAL_CONFIRMATION` → `"Sí, confirmo la cancelación."` → `CANCELLED` in DB                             | UI screenshot + `appointments.status`      |
| 8   | Conversation continuity          | Browser refresh mid-workflow preserves conversation and resumes from checkpoint                                        | Reloaded UI + checkpoint continuity log    |
| 9   | Ordinary RAG regression          | Clinical question during/outside scheduling routes to RAG with valid citations; no scheduling mutation                 | UI citation screenshot + logs              |
| 10  | Auth & tenant isolation          | Unauthenticated `/api/v1/ai/health` returns `401`; cross-tenant/unauthorized action fails closed                       | HTTP `401`/`403` / `UNAUTHORIZED` evidence |

---

## 7. Safety, Feature-Flag Isolation & Rollback Procedure

1. **Scoped Enablement Only:** Never set `AI_LANGGRAPH_ENABLED=true` in `.env`, `docker-compose.staging.yml`, or `DEFAULT_AI_CONFIG`. During R3.2, launch the API only in a dedicated terminal session with process-scoped env vars (`AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`).
2. **Immediate Rollback:** Stop the scoped API process (`Ctrl+C` / process kill) and restart without `AI_LANGGRAPH_ENABLED=true` (reverting to `AI_LANGGRAPH_ENABLED=false`, which bypasses LangGraph and restores pure AI-08 RAG immediately).
3. **Duplicate Mutation Prevention:** `ReserveConversationTurnUseCase` (`idempotencyKey`), `SchedulingConversationContinuityService` (`inFlightThreads` lock), and `BookingIdempotencyPolicy` / `ai_scheduling_booking_operations` prevent duplicate appointments on retries.
4. **Cleanup:** Delete `[R3-SMOKE]` conversations, checkpoints, and synthetic smoke appointments after R3.2 completes.

---

## 8. Limitations & Recommended Resolutions

1. **Docker Staging DB (`kinergy-staging-postgres` `:5434`) Migration Drift:** Failed `20261104000000_align_treatment_sessions_and_scheduling_schema` record and missing Dec 2026 migrations. _Impact:_ `:5434` cannot run AI-13 until repaired. _Resolution:_ Use migrated local staging DB (`kinergy-demo-postgres` `:5433`) for R3.2, or repair `:5434` migrations (`prisma migrate resolve` + `prisma migrate deploy`) + seed synthetic data before using `:5434`.
2. **`docker-compose.staging.yml` Missing AI/Ollama Env & Host Bridge:** `staging-api` lacks `AI_ENABLED`, `AI_LLM_PROVIDER`, `AI_OLLAMA_BASE_URL`, `AI_LANGGRAPH_ENABLED`, `LANGGRAPH_CHECKPOINTER_PROVIDER`, and `extra_hosts`. _Impact:_ Containerized `staging-api` defaults to mock/disabled AI. _Resolution:_ Run host NestJS + Vite against `:5433` and `127.0.0.1:11434` for R3.2.
3. **Single-GPU Concurrency (`AI_CHAT_MAX_CONCURRENT=1`):** Host Ollama shares one RTX 3060 Ti (`8192 MiB`). _Impact:_ Concurrent LLM calls queue. _Resolution:_ Execute R3.2 smoke scenarios sequentially after model warm-up.
4. **Running Host API (`:3000`) Currently Uses Default `AI_LANGGRAPH_ENABLED=false`:** _Impact:_ R3.2 requires a process-scoped restart of the local API with `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, followed by immediate revert to `false`.
