# AI-13 Remediation 3 — R3.6: Evidence Consolidation & `GAP-13.11-03` Acceptance Report

**Date:** 2026-12-22  
**Target Gap:** `GAP-13.11-03` — _Execute live PostgreSQL + Ollama (`qwen3:4b`) + Browser staging smoke test and record live GPU/VRAM and DB connection-pool baselines._  
**`GAP-13.11-03` Status:** **RESOLVED**  
**Overall Remediation Decision:** **READY FOR FINAL AI-13 ACCEPTANCE**  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** Remains **`false`** in `apps/api/src/ai/config/ai.config.ts` (`langgraphEnabled: false`) and `.env`.

---

## 1. Executive Summary

Remediation 3 (`R3.1`–`R3.5`) validated the Kynergy kinesiology scheduling agent end-to-end against real staging infrastructure:

- **PostgreSQL 16 + `pgvector`** (`kinergy-demo-postgres`, `127.0.0.1:5433`, database `kinergy_dev`, schema-current including `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, and `ai_scheduling_booking_operations`).
- **Ollama** (`127.0.0.1:11434`, `qwen3:4b` `Q4_K_M` + `bge-m3:latest` `F16` on `NVIDIA GeForce RTX 3060 Ti` `8192 MiB`).
- **NestJS API + LangGraph.js** (`AppModule`, `RAGTurnPipelineAdapter`, `SchedulingTurnRouterService`, `SchedulingConversationContinuityService`, `SchedulingClarificationGraph`, `PrismaLangGraphCheckpointerAdapter`).
- **React 18 + Vite Browser Application** (`http://localhost:4200/intelligence/chat` → `http://localhost:3000/api/v1`).

All required workflows (availability, booking, rescheduling, cancellation, structured actions `SELECT_CANDIDATE` / `SELECT_SLOT` / `CONFIRM_OPERATION` / `REJECT_OPERATION`, multi-turn continuity, browser refresh/recovery, and ordinary RAG regression) passed against real infrastructure, with persisted PostgreSQL state verified at each mutation. Live GPU/VRAM and PostgreSQL connection-pool baselines were captured, and all 8 critical/high integration defects uncovered during real-infrastructure testing were fixed and re-verified.

---

## 2. Environment & Configuration Summary

| Component                 | Staging Runtime / Configuration                                                                         | Isolation & Safety                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Backend (`apps/api`)**  | NestJS 10 (`dist/apps/api/src/main.js` & `Test.createTestingModule({ imports: [AppModule] })`)          | `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` scoped only to R3 test processes/daemon; global default remains `false` |
| **Frontend (`apps/web`)** | React 18 + Vite dev server (`http://localhost:4200`, `VITE_API_BASE_URL=http://localhost:3000/api/v1`)  | Authenticated via `/auth/login` with synthetic staging account `owner@kinergy.platform` (`Owner`); JWT held in memory only                         |
| **PostgreSQL**            | `kinergy-demo-postgres` (`pgvector/pgvector:pg16`, `127.0.0.1:5433`, `kinergy_dev`)                     | Synthetic data only (`tenant-kinergy-main`); all R3 test rows deleted after verification                                                           |
| **Ollama**                | `http://127.0.0.1:11434` (`qwen3:4b` `2.5 GB` `Q4_K_M`, `bge-m3:latest` `1.2 GB` `F16`, `num_ctx=4096`) | Local GPU inference (`100% GPU`, `llamacpp`)                                                                                                       |
| **Workstation Hardware**  | `16,244 MB` System RAM; `NVIDIA GeForce RTX 3060 Ti` (`8192 MiB` VRAM, driver `616.92`)                 | Local staging workstation (Note: Docker `kinergy-staging-postgres` `:5434` was excluded in R3.1 due to behind migrations)                          |

---

## 3. Infrastructure Connectivity Results (R3.2)

- **PostgreSQL & Prisma:** `PrismaService.$connect()`, `SELECT 1`, and `PrismaLangGraphCheckpointerAdapter.checkHealth()` returned `{ isHealthy: true, backend: 'postgres' }` in `33 ms`. All AI/LangGraph migrations verified applied in `_prisma_migrations`.
- **Ollama `qwen3:4b`:** `OllamaChatToolLLMAdapter.checkHealth()` returned `{ isHealthy: true }`; live inference succeeded (`COLD_CHAT_MS=6808ms` with `load_ms=4407ms`, `WARM_CHAT_MS=2340ms` with `load_ms=5ms`).
- **LangGraph Checkpointer:** `LangGraphRuntimeAdapter` + `PrismaLangGraphCheckpointerAdapter` persisted `interrupt()` state to `ai_langgraph_checkpoints` and resumed `{ step: 'RESUMED_AND_COMPLETED', approved: true }` across simulated process restart (`103 ms`).

---

## 4. End-to-End Workflow Evidence (R3.3 Backend + R3.4 Browser)

| Scenario                       | Backend (R3.3)        | Browser (R3.4)                                            | Required Evidence & Authoritative State                                                                                                                                               |
| ------------------------------ | --------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Availability**               | **PASS** (`8688 ms`)  | **PASS** (`3b9e776e-...`)                                 | `AVAILABILITY_SLOTS` rendered 10 clickable slots for `Therapist Demo` on `2026-12-28`; checkpoint persisted in `ai_langgraph_checkpoints`; zero mutations                             |
| **Booking**                    | **PASS**              | **PASS** (`9158007d-...`)                                 | `PROPOSAL_CONFIRMATION` (`bkop_d5ecb0c0-...`) → `OPERATION_RESULT` (`CREATED`, `appt_1797896920371_6t22crk`) verified in `appointments`                                               |
| **Rescheduling**               | **PASS**              | **PASS** (`6b78bade-...`)                                 | `PROPOSAL_CONFIRMATION` (`RESCHEDULE`) → `OPERATION_RESULT` (`RESCHEDULED`, version `2`, `2026-12-29 14:00–15:30`) verified in `appointments`                                         |
| **Cancellation**               | **PASS**              | **PASS** (`fd69efdd-...`)                                 | `cancellationReason` collected → `PROPOSAL_CONFIRMATION` (`CANCEL`) → `OPERATION_RESULT` (`CANCELLED`); PostgreSQL verified `status = CANCELLED`, `version = 3`                       |
| **Structured interactions**    | **PASS** (`6443 ms`)  | **PASS** (`adb44fe6-...`, `3b9e776e-...`, `9158007d-...`) | Inspected `POST .../turns` payloads & responses for `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`                                                        |
| **Natural-language routing**   | **PASS**              | **PASS**                                                  | Scheduling intents routed to `SchedulingTurnRouterService`; clinical queries routed to RAG without scheduling side effects                                                            |
| **Multi-turn continuity**      | **PASS**              | **PASS** (`86608635-...`)                                 | Context preserved across turns; mid-workflow RAG question answered without mutating pending state                                                                                     |
| **Browser refresh / recovery** | N/A                   | **PASS** (`86608635-...`)                                 | Reload (`F5`) cleared in-memory JWT & redirected to `/auth/login?redirect=...`; re-login restored conversation history; `106` checkpoint rows verified in PostgreSQL                  |
| **Ordinary RAG**               | **PASS** (`72609 ms`) | **PASS** (`d9526c41-...`, `86608635-...`)                 | Verified honest abstention (`INSUFFICIENT_EVIDENCE` on `"¿Qué es una contractura muscular?"`) and grounded citations (`Fuentes verificadas (2): Visión General de Servicios Kynergy`) |

---

## 5. GPU/VRAM, PostgreSQL Pool & Latency Baselines (R3.2 & R3.5)

### 5.1 GPU / VRAM & System Memory (`r3-5-resource-benchmark.integration.spec.ts`)

- **GPU:** `NVIDIA GeForce RTX 3060 Ti` (`8192 MiB` total VRAM).
- **Idle / Before Warm-up:** `1426 MiB` used before model load (R3.2); `5004–5104 MiB` used when both `qwen3:4b` (`3033 MB`) and `bge-m3:latest` (`657 MB`) were resident (`~2921 MiB` free).
- **Peak During Inference:** `5046–5088 MiB` used (`~2937–3050 MiB` free), GPU utilization `44%–94%`, zero VRAM exhaustion or model eviction.
- **Process & System Memory:** Node heap remained steady (`758 MB` start → `740 MB` end across 40+ turns); host free RAM ranged `133–1945 MB` / `16,244 MB` (tight when Docker + Ollama + Jest + Vite co-run).

### 5.2 PostgreSQL Connection Pool (`kinergy_dev`)

- **Configured `max_connections`:** `100`.
- **Observed `pg_stat_activity`:** `1 active`, `12 idle` (initial) → `1 active`, `23 idle` (warm/sequential) → `1 active`, `24 idle` (post-concurrency & post-test). Zero connection leaks or timeouts.
- **Unavailable Metric:** Prisma Client's internal connection-acquisition wait queue is not exposed as a standalone metric by `PrismaService` (captured inside end-to-end DB/graph durations).

### 5.3 Latency Summary (`r3-5-resource-benchmark.integration.spec.ts`)

_Sample counts `N=1` to `N=3` (`N < 20`): P90/P95 are omitted as statistically unreliable. `OllamaChatToolLLMAdapter` uses `stream: false`, so streaming TTFT is unavailable for extraction._

- **Warm-up availability (`N=1`):** `9,939 ms`.
- **Initial availability (`N=3`):** `min 9,482 ms`, `median 9,502 ms`, `max 9,564 ms`.
- **Availability + clarification (`N=3`, 2 turns):** `min 35,604 ms`, `median 35,827 ms`, `max 35,918 ms`.
- **Booking lifecycle (`N=2`, 2 turns):** `min 5,685 ms`, `median 5,726.5 ms`, `max 5,768 ms`.
- **Rescheduling lifecycle (`N=2`, 2 turns):** `min 9,161 ms`, `median 12,451.5 ms`, `max 15,742 ms`.
- **Cancellation lifecycle (`N=2`, 2 turns):** `min 7,241 ms`, `median 7,283.5 ms`, `max 7,326 ms`.
- **Multi-turn disambiguation + reject (`N=2`, 3 turns):** `min 5,120 ms`, `median 5,177 ms`, `max 5,234 ms`.
- **Ordinary RAG (`N=3`):** `min 18,179 ms`, `median 20,519 ms`, `max 21,274 ms`.
- **AI-11 Graph Execution Overhead (`AiMetricsService`):** `STARTED_NEW_WORKFLOW` (`N=19`, mean `145.1 ms`), `CONTINUED_ACTIVE_WORKFLOW` (`N=17`, mean `79.0 ms`). Over 95% of turn latency is local `qwen3:4b` inference.

---

## 6. Stability, Failure-Recovery & Architecture Safety (R3.2, R3.5, R3.6)

- **Controlled Failure & Recovery (all PASS in R3.5):**
  - **Ollama unavailable (`:19999`):** Throws `LLMProviderUnavailableException`; router fails closed (`outcome: 'FAILED'`), no silent fallback.
  - **Inference timeout (`1 ms`):** Throws `ProviderTimeoutException`.
  - **PostgreSQL unavailable (`ECONNREFUSED`):** `PrismaLangGraphCheckpointerAdapter.checkHealth()` returns `{ isHealthy: false, backend: 'postgres' }`.
  - **Backend restart mid-workflow:** `interrupt()` state persisted in `ai_langgraph_checkpoints` resumed cleanly across fresh adapter/runtime instances.
  - **Duplicate `CONFIRM_OPERATION`:** Idempotent; zero duplicate appointments created.
  - **Stale pending operation:** Rejected (`ok: false`, status transitioned to `EXPIRED`).
  - **Concurrency (`concurrency=2`):** Simultaneous same-slot `CONFIRM_OPERATION` created **exactly 1** appointment (`86 ms`), rejecting the conflicting second request.
- **Architecture & Regression Safety (verified in R3.6):**
  - Direct Prisma/DB access in `apps/api/src/ai/agent/graphs/*.ts` and `apps/api/src/ai/agent/tools/*.ts`: **0 matches**.
  - Existing `core` turn use-case unit tests (`reserve-conversation-turn.use-case.spec.ts`, `create-conversation-with-initial-turn.use-case.spec.ts`): **26/26 passed**.
  - `tsc --noEmit -p tsconfig.base.json`: **0 errors**; `nx lint api` & `nx lint core`: **0 errors**.
  - Global `AI_LANGGRAPH_ENABLED` remains **`false`**.

---

## 7. Defect & Limitation Register

### 7.1 Defects Discovered & Fixed During Remediation 3 (All Resolved)

1. **Timeout detection on `AbortController` (`OllamaChatToolLLMAdapter`)** — fixed in R3.2.
2. **Missing `SchedulingModule` import & `SchedulingClarificationGraph` registration (`AgentRuntimeModule`)** — fixed in R3.3.
3. **Ollama `qwen3:4b` thinking-mode timeouts on `tools` calls** (`preferJsonSchemaFormat` native `format: schema`) — fixed in R3.3.
4. **PostgreSQL role casing `'Trainer'` vs `'TRAINER'` (`IdentityProfessionalLookupAdapter`)** — fixed in R3.3.
5. **Deterministic confirmation & `cancellationReason` handling (`SchedulingClarificationGraph` & `SchedulingRoutingClassifierService`)** — fixed in R3.3.
6. **Dropped `userMessage.metadata` in `ReserveConversationTurnUseCase` & `CreateConversationWithInitialTurnUseCase`** — fixed in R3.4.
7. **Candidate disambiguation field `'beneficiary'` / `'assignedProfessional'` not mapped to `IDENTITY_DISAMBIGUATION` (`SchedulingTurnRouterService`)** — fixed in R3.4.

### 7.2 Remaining Non-Critical Observations & Limitations

1. **Low (UX):** Scheduling cards render `"Conocimiento insuficiente en el repositorio"` underneath when `isGrounded: false, retrievalCount: 0`.
2. **Low (UX):** Clicking `Nueva Conversación` in the React chat UI does not clear prior draft text in the composer.
3. **Medium (NLU / Local Model):** Rescheduling prompts omitting service type can extract `FOLLOW_UP` vs existing `EVALUATION`, triggering a service-type mismatch message; `20s` local `qwen3:4b` timeouts and `120 req/min` `429` responses can occur under rapid polling.
4. **Test-Fixture Expiration (Non-R3):** Pre-existing `r2-3` Test 1, `r2-4`, and `r2-5` specs contain hardcoded `2026-12-19` / `2026-12-20` fixture dates now in the past relative to `2026-12-21`/`2026-12-22`.
5. **Environment Scope:** Docker `kinergy-staging-postgres` (`:5434`) was not used because its schema migrations are behind; staging validation used `kinergy-demo-postgres` (`:5433`) + local `qwen3:4b` (`N <= 3`, so P90/P95 and production capacity are not claimed).

---

## 8. Evidence Index

- **R3.1 Staging Readiness Audit:** `docs/architecture/AI-13-R3-staging-readiness-audit.md`
- **R3.2 Connectivity & Baseline Report:** `docs/architecture/AI-13-R3-connectivity-baseline-report.md` (`r3-2-real-infra-baseline.integration.spec.ts`)
- **R3.3 Backend Smoke Report:** `docs/architecture/AI-13-R3-backend-smoke-report.md` (`r3-3-backend-smoke.integration.spec.ts` — 4/4 passed)
- **R3.4 Browser Validation Report:** `docs/architecture/AI-13-R3-browser-validation-report.md` (with browser screenshots & recordings in subagent `a6347217-91ae-4e13-9b69-1d01fad54d5c` artifacts)
- **R3.5 Resource Benchmark Report:** `docs/architecture/AI-13-R3-resource-benchmark-report.md` (`r3-5-resource-benchmark.integration.spec.ts` — 3/3 passed)

---

## 9. Final Decision

- **`GAP-13.11-03` Status:** **RESOLVED** — Real PostgreSQL, real Ollama (`qwen3:4b` + `bge-m3:latest`), real NestJS + LangGraph execution, and the real React browser application have been validated end-to-end with verified DB mutations, live GPU/VRAM and PostgreSQL pool baselines, controlled concurrency, and failure-recovery evidence.
- **Overall Remediation Readiness Decision:** **READY FOR FINAL AI-13 ACCEPTANCE**
- **Recommended Next Step:** Rerun the complete **AI-13.11** acceptance suite across Remediation 1, Remediation 2, and Remediation 3 (keeping `AI_LANGGRAPH_ENABLED=false` globally until explicit rollout approval).
