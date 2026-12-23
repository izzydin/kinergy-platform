# DEMO-04.2.1-R5.6.0 — Integrated Environment Readiness Audit

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.6.0` (Read-Only Environment Readiness Audit)
- **Explicit Readiness Decision:** **`READY WITH LIMITATIONS`**

---

## 1. Executive Summary

A read-only audit of the local integrated Kynergy demonstration environment confirms that PostgreSQL (`16.16` with `pgvector 0.8.7` on `127.0.0.1:5433`), Ollama (`0.40.16` with `qwen3:4b` and `bge-m3:latest` on `127.0.0.1:11434`), the NestJS API (`127.0.0.1:3000`), the Vite React frontend (`localhost:4200`), and the synthetic demo fixtures are all available and aligned for controlled `R5.6` browser regression.

Two non-blocking limitations apply:

1. No Playwright or Cypress E2E harness is installed in the repository; browser regression must be driven via the Chrome DevTools `browser` subagent (as in `R4.1`–`R4.2`).
2. `_prisma_migrations` contains one historical rolled-back entry (`20261208020000_add_deletion_retry_and_recovery_fields`, `rolled_back_at: 2026-12-08T13:02:04.592Z`, `finished_at: null`), while all 35 other migrations—including all LangGraph checkpointing and scheduling booking-operation migrations—are finished. Additionally, `R5.4.2` Limitations B and C cannot be deterministically reproduced via live browser timing alone and require isolated component/hook tests for deterministic coverage.

---

## 2. Explicit Readiness Decision

**`READY WITH LIMITATIONS`**

The local isolated demo environment is ready to execute `R5.6.1`–`R5.6.4` using the existing Chrome DevTools browser workflow and process-scoped `AI_LANGGRAPH_ENABLED=true` / `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` overrides.

---

## 3. Git Baseline

- **HEAD:** `34a901e02a1d858914bc5762c2468aba9b09ced1`
- **Branch:** `main`
- **R5.1–R5.5 Reports Present:** All 14 `DEMO-04-2-1-R5-*.md` reports are present in `docs/demo/`.
- **Working Tree:** Preserved untouched throughout this audit (zero source, test, config, fixture, or database modifications).

---

## 4. PostgreSQL and Data-Safety Findings

- **Target:** `postgresql://***:***@127.0.0.1:5433/kinergy_dev` (isolated local demo database).
- **PostgreSQL Version:** `PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu`.
- **pgvector Extension:** Installed (`extname: "vector"`, `extversion: "0.8.7"`).
- **Migrations (`_prisma_migrations`):** `36` rows total: `35` finished, `1` rolled-back (`20261208020000_add_deletion_retry_and_recovery_fields`, `finished_at: null`, `rolled_back_at: 2026-12-08T13:02:04.592Z`). All AI/LangGraph/scheduling migrations (`20261217000000_add_ai_langgraph_checkpoints`, `20261217000001_drop_lg_checkpoint_writes_fk`, `20261218000000_add_ai_scheduling_booking_operations`) are finished.
- **Relevant Tables Verified:** `appointments`, `ai_conversations`, `ai_conversation_turns`, `ai_conversation_messages`, `ai_conversation_citations`, `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, `ai_scheduling_booking_operations`.
- **Read-Only Data-Safety Baseline:**
  - `appointments`: **28** (matches historical baseline of 28)
  - `ai_scheduling_booking_operations`: **0** (matches historical baseline of 0)
  - `ai_conversations`: **595**
  - `ai_langgraph_checkpoints`: **40**
  - `knowledge_documents` (`tenant-kinergy-main`): **17** (`knowledge_chunks`: **65**)
- **Protected Appointment:** `appt_1794326167014_b54pvhh` confirmed present (`status: "RESCHEDULED"`, `type: "TREATMENT"`, `startTime: "2026-12-28T18:00:00.000Z"`, `endTime: "2026-12-28T19:00:00.000Z"`). Must remain untouched.

---

## 5. LangGraph Checkpointing Findings

- **Adapter Inspected:** `PrismaLangGraphCheckpointerAdapter` (`apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts`).
- **Scoping & Serialization:** Enforces non-empty `tenantId` and `thread_id` (plus `checkpoint_ns`) on every `getTuple`, `list`, `put`, `putWrites`, and `deleteThread` operation; serializes checkpoints and metadata via `this.serde` Base64 `SerializedEnvelope`; exposes `checkHealth()` probing `aiLanggraphCheckpoint`. No automatic TTL cleanup runs inside the adapter.
- **Runtime Provider Requirement:** `.env` leaves `LANGGRAPH_CHECKPOINTER_PROVIDER` unset and `ai.config.ts:149` defaults to `'memory'`. The local demo API process **must** set `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` explicitly.

---

## 6. Ollama and Model Findings

- **Ollama CLI / Service:** `ollama version is 0.40.16`; listening on `127.0.0.1:11434`.
- **Installed Models Verified (`ollama list`):**
  - `qwen3:4b` (`359d7dd4bcda`, `2.5 GB`)
  - `bge-m3:latest` (`790764642607`, `1.2 GB`)
- **Configuration (`.env` & `apps/api/src/ai/config/ai.config.ts`):**
  - `AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`.
  - Repository defaults: `langgraphEnabled: false`, `langgraphExecutionTimeoutMs: 25000`, `generationTimeoutMs: 20000`, `retrievalTimeoutMs: 5000`, `timeoutMs: 30000`, `retrievalEvaluationProfile: 'bge-m3-dense-v1'`.

---

## 7. API Configuration Findings

- **Port & Health:** API listening on `127.0.0.1:3000` (`GET /api/v1/health`).
- **Feature Flags:** `.env` does not set `AI_LANGGRAPH_ENABLED`; `ai.config.ts:146` defaults `langgraphEnabled: false`.
- **Process-Scoped Override:** Starting `node dist/apps/api/src/main.js` with `$env:AI_LANGGRAPH_ENABLED = "true"` and `$env:LANGGRAPH_CHECKPOINTER_PROVIDER = "postgres"` in a dedicated PowerShell session enables PostgreSQL-backed LangGraph scheduling only for that process, preserving repository defaults.
- **Note:** Confirm the currently running API process on port `3000` reflects the latest compiled `dist/apps/api` build and has `AI_LANGGRAPH_ENABLED=true` + `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` before executing `R5.6`.

---

## 8. Frontend and Browser Automation Findings

- **Web Dev Server:** Listening on `localhost:4200` (`apps/web/vite.config.ts`, dev API base `http://localhost:3000/api/v1`), route `/intelligence/chat` and `/intelligence/chat/:conversationId`.
- **Authentication:** Synthetic local login documented in `docs/demo/DEMO-04-presenter-runbook.md` (`owner@kinergy.platform` / `OwnerPassword123!`).
- **Browser Automation:** No Playwright or Cypress E2E suite is installed in `package.json` or workspace directories; browser regression is executed via the Chrome DevTools `browser` subagent.

---

## 9. Synthetic Fixture Inventory

Per `docs/demo/fixtures/manifest.md` and `docs/demo/DEMO-04-presenter-runbook.md`:

- **Informational RAG (`KYN-DOC-DEMO-01`, `03`, `04`):** `01-kynergy-services-overview.md`, `03-kinesiology-services-overview.pdf`, `04-appointment-cancellation-policy.md`. Safe, read-only.
- **Availability & Scheduling:** Synthetic staff/therapist (`Therapist Demo`, `usr-demo-therapist-001`), synthetic client (`Joan Peterson`, `ef5c974b-841b-4721-8a16-4487772a0aa9`), and `2026-12-28` / `2026-12-29` slots (avoiding `appt_1794326167014_b54pvhh` at `2026-12-28T18:00:00.000Z–19:00:00.000Z`).
- **Terminal Failure Simulation:** Requires a controlled non-mutating failure (e.g., temporary invalid model override in an isolated API process or controlled failure seam as in `R4.2`) without touching DB records.

---

## 10. R5.4.2 Limitation Testing Strategy

1. **Limitation A (Cross-conversation `.sr-only` `statusAnnouncement`):** Can be observed in browser (`R5.6.4`) by inspecting `[data-testid="generation-live-region"]` text content after switching from a failed conversation A to conversation B.
2. **Limitation B (Stale async `reconcileGeneration()` race across switch):** Cannot be deterministically reproduced via live browser timing alone; verify via isolated hook/component unit tests (`use-generation-lifecycle.spec.tsx` with deferred `getMessageHistory` promise).
3. **Limitation C (`hasSchedulingOutcomeUnknownCard` null `turnId` fallback):** Cannot be reliably triggered in live browser without artificial timing; verify via isolated `chat-workspace-failure-visibility.spec.tsx` component test.

---

## 11. Readiness Matrix

| Component               | Expected configuration      | Actual state                                                                | Evidence                                         | R5.6 readiness           |
| ----------------------- | --------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------ |
| PostgreSQL              | Local isolated DB           | Running on `127.0.0.1:5433` (`kinergy_dev`, PG 16.16)                       | `PrismaClient` query + `Get-NetTCPConnection`    | `READY`                  |
| pgvector                | Installed                   | Installed (`vector 0.8.7`)                                                  | `pg_extension` query                             | `READY`                  |
| Prisma migrations       | Applied                     | 35/36 finished; 1 historical `rolled_back_at` (`20261208020000`)            | `_prisma_migrations` query                       | `READY WITH LIMITATIONS` |
| LangGraph checkpointing | PostgreSQL-backed           | `ai_langgraph_checkpoints` (40 rows); requires process env `postgres`       | `prisma-langgraph-checkpointer.adapter.ts` + DB  | `READY`                  |
| Ollama                  | Available                   | `0.40.16` listening on `127.0.0.1:11434`                                    | `ollama --version` + `Get-NetTCPConnection`      | `READY`                  |
| Qwen3                   | `qwen3:4b`                  | Installed (`2.5 GB`)                                                        | `ollama list`                                    | `READY`                  |
| Embeddings              | `bge-m3:latest`             | Installed (`1.2 GB`)                                                        | `ollama list`                                    | `READY`                  |
| API                     | Correct local configuration | Listening on `127.0.0.1:3000`; `.env` has `AI_LANGGRAPH_ENABLED` unset      | `Get-NetTCPConnection` + `.env` + `ai.config.ts` | `READY WITH LIMITATIONS` |
| Web                     | Correct local configuration | Listening on `localhost:4200` (`vite.config.ts`)                            | `Get-NetTCPConnection` + `vite.config.ts`        | `READY`                  |
| Authentication          | Test-ready                  | Synthetic `owner@kinergy.platform` documented                               | `DEMO-04-presenter-runbook.md`                   | `READY`                  |
| Synthetic fixtures      | Available and safe          | 17 `knowledge_documents`, 65 chunks, 28 `appointments`, protected ID intact | DB queries + `manifest.md`                       | `READY`                  |
| Browser automation      | Existing and usable         | No Playwright/Cypress; Chrome DevTools `browser` subagent available         | Workspace scan                                   | `READY WITH LIMITATIONS` |

---

## 12. Exact Non-Destructive Startup Procedure

Per `package.json` and `docs/demo/DEMO-04-presenter-runbook.md`:

1. **PostgreSQL:** `docker start kinergy-demo-postgres` (already running on `127.0.0.1:5433`).
2. **Ollama:** `ollama serve` (already running on `127.0.0.1:11434`).
3. **Model Availability:** `ollama list` (must show `qwen3:4b` and `bge-m3:latest`).
4. **API (Process-Scoped Override Only — `.env` remains disabled):**
   ```powershell
   $env:AI_ENABLED = "true"
   $env:AI_LLM_PROVIDER = "ollama"
   $env:AI_EMBEDDING_PROVIDER = "ollama"
   $env:AI_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
   $env:AI_CHAT_MODEL = "qwen3:4b"
   $env:AI_EMBEDDING_MODEL = "bge-m3:latest"
   $env:AI_LANGGRAPH_ENABLED = "true"
   $env:LANGGRAPH_CHECKPOINTER_PROVIDER = "postgres"
   node dist/apps/api/src/main.js
   ```
5. **Frontend:** `pnpm nx serve web` (serves on `http://localhost:4200`).
6. **Browser Automation:** Launch Chrome DevTools `browser` subagent against `http://localhost:4200/` in an isolated session.

---

## 13. Blockers and Risks

- **No Blocking Issues** for starting `R5.6`.
- **Operational Risks to Guard Against:**
  1. Ensure the API process on port `3000` is running the latest compiled `dist/apps/api/src/main.js` with `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`.
  2. Never touch protected appointment `appt_1794326167014_b54pvhh` (`2026-12-28T18:00:00.000Z`).
  3. Do not run `pnpm run demo:reset` (`docker compose -f docker-compose.demo.yml down -v`).

---

## 14. Recommended Execution Order for R5.6.1–R5.6.4

1. **R5.6.1 — Informational & Policy RAG Browser Regression:** Verify R5.1 prompts (`¿Qué debo llevar...?`, `¿Con cuánta anticipación debo cancelar...?`) render grounded answers and citations.
2. **R5.6.2 — Availability Extraction Browser Regression:** Verify R5.2 prompt (`¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?`) renders `AVAILABILITY_SLOTS` without misidentifying the query as a beneficiary.
3. **R5.6.3 — Active-Workflow Interruption & Continuity Regression:** Start a scheduling workflow, interrupt with `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?` (verify RAG answer + preserved checkpoint), verify `¿Puedo cambiar mi cita?` asks for clarification, and resume scheduling without mutating `appt_1794326167014_b54pvhh`.
4. **R5.6.4 — Terminal Failure Visibility Browser Regression:** Trigger a single non-mutating informational `FAILED` turn, verify visible `generation-failed-alert` above composer, verify reload persistence, and check `generation-live-region` on conversation switch.
