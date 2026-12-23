# AI-13 Remediation 3 — R3.5: Resource Benchmarking & Failure-Recovery Validation Report

**Date:** 2026-12-22  
**Status:** PASSED (`3/3` real-infrastructure benchmark & failure-recovery suites passing in `318.61 s`)  
**Suite:** `apps/api/src/ai/agent/__tests__/r3-5-resource-benchmark.integration.spec.ts`  
**Global Flag Status:** `AI_LANGGRAPH_ENABLED` remains `false` by default (toggled only in process-scoped `beforeAll`, restored in `afterAll`).

---

## 1. Benchmark Methodology & Measurement Boundaries

To avoid double-counting nested timings, measurements are separated at four explicit boundaries:

1. **End-to-End Turn Pipeline (`RAGTurnPipelineAdapter.executeTurn`):** Wall-clock duration (`Date.now()`) from turn entry through routing classification, LangGraph execution (or RAG retrieval/generation), and response mapping.
2. **LangGraph Execution (`ai_scheduling_graph_duration_ms` via `AiMetricsService`):** Graph orchestration, node transitions, tool calls, application-service execution, and PostgreSQL checkpoint persistence (`PrismaLangGraphCheckpointerAdapter`).
3. **Browser-to-API Reference (from R3.4):** Includes React rendering, HTTP round-trip, and turn-worker polling; measured separately in R3.4 (`8551 ms`–`9394 ms` RAG; `79 ms`–`654 ms` deterministic scheduling turns).
4. **Infrastructure Probes:**
   - **GPU/VRAM:** `nvidia-smi --query-gpu=memory.total,memory.used,memory.free,utilization.gpu` + Ollama `GET /api/ps`.
   - **Memory:** Node `process.memoryUsage()` (`rss`, `heapUsed`) and `os.freemem()`/`os.totalmem()`.
   - **PostgreSQL Pool:** `pg_stat_activity WHERE datname = 'kinergy_dev'` + `SHOW max_connections`.
   - **Streaming TTFT Limitation:** `OllamaChatToolLLMAdapter.generateChatWithTools` uses `stream: false` (`format: schema`), so streaming Time-To-First-Token (TTFT) is not emitted for structured extraction.

---

## 2. Scenario Execution Matrix & Latency Report

All scenarios executed against real PostgreSQL (`127.0.0.1:5433`, `kinergy_dev`), real Ollama (`127.0.0.1:11434`, `qwen3:4b` + `bge-m3:latest`), and real `AppModule`.

> [!NOTE]
> Sample counts per scenario are `N=1` to `N=3` (`N < 20`). Per AI-12 statistical reliability policy, **P90 and P95 are omitted** rather than extrapolated from insufficient sample sizes.

| #   | Scenario                                                            | Turns / Iter | N   | Min (ms) | Median (ms) | Max (ms) | Notes                                                          |
| --- | ------------------------------------------------------------------- | ------------ | --- | -------: | ----------: | -------: | -------------------------------------------------------------- |
| 0   | Warm-up availability (excluded from aggregation)                    | 1            | 1   |    9,939 |       9,939 |    9,939 | `qwen3:4b` already warm in VRAM                                |
| 1   | Initial availability request                                        | 1            | 3   |    9,482 |       9,502 |    9,564 | Single-turn extraction + `SlotFinderEngine`                    |
| 2   | Availability with entity clarification                              | 2            | 3   |   35,604 |      35,827 |   35,918 | Includes 2 LLM extraction turns                                |
| 3   | Appointment booking lifecycle                                       | 2            | 2   |    5,685 |     5,726.5 |    5,768 | Turn 2 (`"Sí, confirmo la reserva."`) is 0ms deterministic     |
| 4   | Appointment rescheduling lifecycle                                  | 2            | 2   |    9,161 |    12,451.5 |   15,742 | Turn 2 (`"Sí, confirmo el cambio."`) is 0ms deterministic      |
| 5   | Appointment cancellation lifecycle                                  | 2            | 2   |    7,241 |     7,283.5 |    7,326 | Turn 2 (`"Sí, confirmo la cancelación."`) is 0ms deterministic |
| 6   | Multi-turn disambiguation + `SELECT_CANDIDATE` + `REJECT_OPERATION` | 3            | 2   |    5,120 |       5,177 |    5,234 | Structured actions bypass LLM extraction                       |
| 7   | Ordinary RAG informational question                                 | 1            | 3   |   18,179 |      20,519 |   21,274 | `bge-m3:latest` + `pgvector` + `qwen3:4b` generation           |
| 8   | Controlled concurrency (`concurrency=2`, same conversation)         | 1x2          | 1   |   19,377 |      19,377 |   19,377 | Serialized by `AI_CHAT_MAX_CONCURRENT=1` / thread lock         |
| 9   | Controlled concurrency (`concurrency=2`, same slot conflict)        | 1x2          | 1   |       86 |          86 |       86 | Deterministic `CONFIRM_OPERATION`; exactly 1 booked            |

### AI-11 / AI-13.9 Prometheus Graph Execution Overhead (`AiMetricsService`)

- `ai_scheduling_graph_executions_total{disposition="STARTED_NEW_WORKFLOW",status="COMPLETED"}`: **19** (`sum = 2,757 ms`, mean **`145.1 ms`**).
- `ai_scheduling_graph_executions_total{disposition="CONTINUED_ACTIVE_WORKFLOW",status="COMPLETED"}`: **17** (`sum = 1,343 ms`, mean **`79.0 ms`**).
- `ai_scheduling_graph_executions_total{disposition="RESET_FROM_TERMINAL_WORKFLOW",status="COMPLETED"}`: **1** (`<= 25 ms`).

---

## 3. GPU/VRAM & System Memory Report

Hardware: `NVIDIA GeForce RTX 3060 Ti` (`8192 MiB` VRAM), `16,244 MB` System RAM.

| Checkpoint                   | Timestamp (UTC) | GPU VRAM Used / Total (Free)           | GPU Util | Ollama Loaded Models                        | Node RSS / Heap (MB) | System Free RAM (MB) |
| ---------------------------- | --------------- | -------------------------------------- | -------- | ------------------------------------------- | -------------------- | -------------------- |
| `before_warmup`              | `11:23:50Z`     | `5004`–`5104 / 8192 MiB` (`2921` free) | `0%`     | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `937 / 758`          | `133 / 16244`        |
| `after_warmup_loaded`        | `11:24:00Z`     | `5046 / 8192 MiB` (`2979` free)        | `44%`    | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `824 / 707`          | `784 / 16244`        |
| `mid_benchmark_sequential`   | `11:26:16Z`     | `4978 / 8192 MiB` (`3047` free)        | `89%`    | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `827 / 716`          | `1371 / 16244`       |
| `after_sequential_scenarios` | `11:28:18Z`     | `4975 / 8192 MiB` (`3050` free)        | `94%`    | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `255 / 732`          | `1945 / 16244`       |
| `after_concurrency`          | `11:28:48Z`     | `4974 / 8192 MiB` (`3051` free)        | `0%`     | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `221 / 737`          | `1501 / 16244`       |
| `after_all_tests`            | `11:28:54Z`     | `4974 / 8192 MiB` (`3051` free)        | `0%`     | `qwen3:4b` (`3033 MB`), `bge-m3` (`657 MB`) | `226 / 740`          | `1652 / 16244`       |

- **Stability:** Heap remained flat (`758 MB` → `740 MB`) across 40+ real turns; VRAM headroom remained `~2.9–3.0 GB` free (`qwen3:4b` + `bge-m3:latest` co-resident).

---

## 4. PostgreSQL Connection-Pool Report (`kinergy_dev`)

- **Configured `max_connections`:** `100`.
- **Observed `pg_stat_activity` (`datname = 'kinergy_dev'`):**
  - `before_warmup`: `1 active`, `12 idle`.
  - `after_warmup_loaded`: `1 active`, `23 idle`.
  - `after_sequential_scenarios`: `1 active`, `23 idle`.
  - `after_concurrency` & `after_all_tests`: `1 active`, `24 idle`.
- **Conclusion:** Repeated graph executions and `concurrency=2` tests did **not** leak connections (`23`–`24` steady idle pool connections, `75%` pool headroom vs `max_connections=100`). Note: Prisma's internal checkout queue/wait time is not exposed as a standalone metric by `PrismaService`.

---

## 5. Controlled Concurrency (`concurrency=2`) & Failure-Recovery Results

| Test                                | Scenario                                                                                                                                               | Verified Outcome                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `8_concurrent_same_conv_2`          | 2 simultaneous NL availability turns on the same `conversationId`                                                                                      | Handled cleanly without corrupting checkpoint state (`19,377 ms`)                                 |
| `9_concurrent_double_book_2`        | 2 simultaneous `CONFIRM_OPERATION` turns on separate conversations targeting `2026-12-28 16:00`                                                        | **Exactly 1** appointment created; the second rejected due to slot conflict (`86 ms`)             |
| Duplicate `CONFIRM_OPERATION`       | Identical `CONFIRM_OPERATION` (`operationId` + `proposalHash`) replayed                                                                                | Idempotent: **no** second appointment created                                                     |
| Stale pending operation             | `PendingBookingOperation` created 1h in the past (`expiresAtIso` elapsed)                                                                              | Rejected (`ok: false`, status transitioned to `EXPIRED`)                                          |
| Backend restart mid-workflow        | `StateGraph` `interrupt()` persisted to `ai_langgraph_checkpoints`, resumed via fresh `PrismaLangGraphCheckpointerAdapter` + `LangGraphRuntimeAdapter` | Exact state `{ step: 'RESUMED_AND_COMPLETED', approved: true }` restored                          |
| Ollama unavailable (`:19999`)       | `OllamaChatToolLLMAdapter.generateChatWithTools`                                                                                                       | Throws `LLMProviderUnavailableException`; router returns `outcome: 'FAILED'` (no silent fallback) |
| Inference timeout (`1 ms`)          | `OllamaChatToolLLMAdapter.generateChatWithTools`                                                                                                       | Throws `ProviderTimeoutException`                                                                 |
| PostgreSQL checkpointer unavailable | `PrismaLangGraphCheckpointerAdapter.checkHealth()` on `ECONNREFUSED`                                                                                   | Returns `{ isHealthy: false, backend: 'postgres' }`                                               |

---

## 6. Comparison with Existing AI-11 / AI-12 / R3.2 Baselines

| Metric                          | Prior Baseline                                                             | R3.5 Measurement                                                   | Comparison & Context                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ordinary RAG E2E**            | AI-12.5.7 (`N=6`): `min 1,264.57 ms`, `p50 2,067.59 ms`, `max 2,748.06 ms` | R3.5 (`N=3`): `min 18,179 ms`, `median 20,519 ms`, `max 21,274 ms` | **Not equivalent conditions:** R3.5 ran through full `RAGTurnPipelineAdapter` + `SchedulingRoutingClassifierService` (`qwen3:4b` classification before RAG) under `~133–1,945 MB` free system RAM, whereas AI-12.5.7 called `IGenerateGroundedAnswerUseCase` directly without routing classification. |
| **Warm `qwen3:4b` single turn** | R3.2 (`N=1`, raw adapter): `2,340 ms`                                      | R3.5 (`N=3`, full availability): `median 9,502 ms`                 | R3.5 includes two `qwen3:4b` calls (routing classifier + graph `extractNode` unless pre-extracted) plus `SlotFinderEngine` DB query and checkpoint write.                                                                                                                                             |
| **Graph execution overhead**    | N/A                                                                        | `STARTED_NEW_WORKFLOW` mean `145.1 ms`; `CONTINUED` mean `79.0 ms` | Confirms LangGraph + PostgreSQL checkpointing adds `<150 ms` overhead; **95%+ of latency is local `qwen3:4b` inference**.                                                                                                                                                                             |

---

## 7. Operational Thresholds & Resource Risks

1. **Inference Bottleneck & `20s` Timeout Risk:** `qwen3:4b` (`Q4_K_M`, `AI_CHAT_MAX_CONCURRENT=1`) dominates turn latency (`~5–10s` per LLM call; `~35.8s` for 2-turn clarification). Under concurrent load, queued requests can approach `AI_GENERATION_TIMEOUT_MS=20000` (as observed in R3.4).
2. **System RAM Headroom on Workstation:** Free host RAM dipped to `133 MB`–`258 MB` during `AppModule` + Jest startup alongside Docker/Ollama; production/staging hosts should allocate `>= 16 GB` dedicated RAM (or isolate DB/Ollama hosts).
3. **VRAM Headroom:** `qwen3:4b` (`3033 MB`) + `bge-m3:latest` (`657 MB`) leave `~2.9–3.0 GB` free on an `8 GB` GPU; larger models or concurrent model swaps would risk VRAM eviction/cold-load stalls (`~4.4s` penalty measured in R3.2).
4. **Recommended Staging/Operational Thresholds (Proposed):**
   - `AI_CHAT_MAX_CONCURRENT`: keep at `1` per `8 GB` GPU Ollama instance.
   - `ai_scheduling_graph_duration_ms` alert: warn if graph-only overhead exceeds `1,000 ms` (baseline `79–145 ms`).
   - Postgres `kinergy_dev` idle+active pool alert: warn above `60` connections (`max_connections=100`, baseline `24`).
   - End-to-end scheduling turn SLO (single-turn warm): target `< 12s` on RTX 3060 Ti `qwen3:4b`; investigate if `> 18s`.
