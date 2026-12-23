# AI-13 Remediation 3 — R3.2: Real Infrastructure Connectivity & Baseline Instrumentation

**Date:** 2026-12-21  
**Target Gap:** `GAP-13.11-03`  
**Status:** **OPERATIONAL — READY FOR R3.3**  
**Global Flag Status:** `AI_LANGGRAPH_ENABLED` remains `false` by default.

---

## 1. PostgreSQL Connectivity & Migration Verification

- **Target Database:** `kinergy-demo-postgres` (`pgvector/pgvector:pg16`, `127.0.0.1:5433`, database `kinergy_dev`, credentials redacted).
- **Verified Tables (`pg_tables`, `schemaname='public'`):**
  - `ai_conversations`, `ai_conversation_turns`, `ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`, `ai_scheduling_booking_operations`, `appointments`, `clients`, `users`.
- **Migration State (`_prisma_migrations`):** All latest migrations applied (`applied = t`), including `20261217000000_add_ai_langgraph_checkpoints`, `20261217000001_drop_lg_checkpoint_writes_fk`, and `20261218000000_add_ai_scheduling_booking_operations`.
- **Prisma Health & Query Probe (`r3-2-real-infra-baseline.integration.spec.ts`):**
  - `PrismaService.$connect()` + `SELECT 1` + `PrismaLangGraphCheckpointerAdapter.checkHealth()` returned `{ isHealthy: true, backend: 'postgres' }` in `33 ms` (total test duration).

---

## 2. PostgreSQL Connection-Pool Baseline

- **Server Maximum (`SHOW max_connections` on `kinergy_dev`):** `100`.
- **Observed `pg_stat_activity` (`WHERE datname = 'kinergy_dev'`):**
  - `12` `idle` connections owned by the Kynergy backend Prisma client (`kinergy_user`, `application_name=''`).
  - `1` `active` `psql` diagnostic connection during measurement.
- **Measurement Scope & Unexposed Metrics:**
  - `pg_stat_activity` reflects connections to `kinergy_dev` only (excluding unrelated Postgres databases).
  - Prisma Client's internal waiting-request queue and per-checkout acquisition latency are not exposed as standalone metrics by `PrismaService`; end-to-end query + checkpointer health latency was `33 ms`.

---

## 3. Ollama Inference & Hardware Baseline (`qwen3:4b`)

- **Endpoint & Provider:** `OllamaChatToolLLMAdapter` (`apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`) targeting `http://127.0.0.1:11434`.
- **Model Configuration:** `qwen3:4b` (`4.0B`, `Q4_K_M`), `num_ctx: 4096`, `temperature: 0.2`, `stream: false`, `think: false`.
- **Note on Streaming TTFT:** `OllamaChatToolLLMAdapter.generateChatWithTools` uses `stream: false`, so standalone streaming Time-To-First-Token (TTFT) is not emitted by this adapter; total duration, load duration, and token counts are captured from Ollama's response metadata.

### 3.1 Timestamped GPU, VRAM, System RAM & Inference Measurements

| Phase                     | Timestamp                   | GPU VRAM Used / Total (Free)        | GPU / Mem Util | System RAM Free / Total | Ollama `qwen3:4b` State & Latency                                                                             |
| ------------------------- | --------------------------- | ----------------------------------- | -------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Before model load**     | `2026-12-21T18:44:39-04:00` | `1426 / 8192 MiB` (`6599 MiB` free) | `0%` / `1%`    | `2070 / 16244 MB`       | Unloaded (`ollama ps` empty)                                                                                  |
| **Cold load + inference** | `2026-12-21T18:44:40-04:00` | `4563 / 8192 MiB` (`3462 MiB` free) | `92%` / `84%`  | —                       | `COLD_CHAT_MS=6808ms` (`load_ms=4407ms`, `prompt_eval_count=33`, `eval_count=256`, `100% GPU`, `3.2 GB` VRAM) |
| **Warm inference**        | `2026-12-21T18:44:47-04:00` | —                                   | —              | `1243 / 16244 MB`       | `WARM_CHAT_MS=2340ms` (`load_ms=5ms`, `prompt_eval_count=33`, `eval_count=256`)                               |
| **After idle period**     | `2026-12-21T18:48:33-04:00` | `4824 / 8192 MiB` (`3201 MiB` free) | `14%` / `3%`   | `2069 / 16244 MB`       | Loaded (`100% GPU`, `3.2 GB` VRAM, `CONTEXT 4096`, `llamacpp`)                                                |

- **Adapter Integration Test (`OllamaChatToolLLMAdapter.generateChatWithTools`):** Passed in `1530 ms` against live `qwen3:4b` (`checkHealth()` → `isHealthy: true`).

---

## 4. Real LangGraph Checkpoint Persistence & Restart Verification

- **Test:** `apps/api/src/ai/agent/__tests__/r3-2-real-infra-baseline.integration.spec.ts` (`persists LangGraph checkpoint state to real PostgreSQL across interrupt and simulated process restart`).
- **Execution:**
  1. Compiled a `StateGraph` with `interrupt(...)` via `LangGraphRuntimeAdapter` + `PrismaLangGraphCheckpointerAdapter`.
  2. Invoked with `tenantId = 'tenant-kinergy-main'` and synthetic `threadId = 'r32-smoke-<uuid>'`; verified `ai_langgraph_checkpoints` row count `>= 1` in PostgreSQL.
  3. Instantiated a fresh `PrismaLangGraphCheckpointerAdapter` + `LangGraphRuntimeAdapter` + compiled graph (simulating backend process restart) and resumed via `Command({ resume: { approved: true } })`.
  4. Verified exact restored state (`{ step: 'RESUMED_AND_COMPLETED', approved: true }`) in `103 ms`, then cleaned up synthetic test rows in `afterAll`.

---

## 5. Controlled Infrastructure Failure Results & Remediation Fix

- **Timeout Detection Fix (`apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`):**
  - During R3.2 fault testing, `controller.abort(new Error(...))` caused Node's `fetch` to reject with a generic `Error` (`name === 'Error'`) rather than `AbortError`, bypassing `ProviderTimeoutException`.
  - Updated `OllamaChatToolLLMAdapter.generateChatWithTools` to check `controller.signal.aborted` (when `!options?.signal?.aborted`) in addition to `error.name === 'AbortError'`, ensuring `ProviderTimeoutException` is thrown deterministically.
- **Verified Failure Scenarios (`r3-2-real-infra-baseline.integration.spec.ts`):**
  - PostgreSQL unavailable (`ECONNREFUSED`): `PrismaLangGraphCheckpointerAdapter.checkHealth()` returned `{ isHealthy: false, backend: 'postgres' }`.
  - Ollama unreachable (`127.0.0.1:19999`): threw `LLMProviderUnavailableException`.
  - Model not installed (`nonexistent-model-r32:99b`): threw `ModelNotFoundException`.
  - Inference timeout (`generationTimeoutMs: 1`): threw `ProviderTimeoutException`.

---

## 6. Verification Commands & Observed Results

- `node ./node_modules/nx/bin/nx.js test api --testPathPattern="ollama-chat-tool-llm.adapter.spec|r3-2-real-infra-baseline"`: **2 passed suites, 11 passed tests** (1 pre-existing skipped test in `ollama-chat-tool-llm.adapter.spec.ts`, 0 failures).
- `node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.base.json`: **0 errors**.
- `node ./node_modules/nx/bin/nx.js lint api`: **0 errors** (12 pre-existing warnings).
