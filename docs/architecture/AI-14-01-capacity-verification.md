# AI-14.1.2 — Production Capacity and Resource Verification

**Document ID:** `AI-14-01-capacity-verification`  
**Date:** 2026-12-22  
**Capacity Classification:** **`BLOCKED`** _(No approved production-equivalent environment or approved business workload/SLO inputs are available; local AI-13.11 `RTX 3060 Ti` results are explicitly excluded as production capacity evidence.)_  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Related Documents:**

- [AI-14-00-production-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-00-production-readiness-audit.md)
- [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md)
- [AI-14-01-infrastructure-audit.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-01-infrastructure-audit.md)
- [AI-13-R3-resource-benchmark-report.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-13-R3-resource-benchmark-report.md) _(Historical local baseline only)_

---

## 1. Executive Summary

Production capacity verification cannot be completed in this environment and is classified as **`BLOCKED`**:

1. **No Approved Production-Equivalent Environment:** Target production compute, PostgreSQL cluster, and dedicated GPU/Ollama inference infrastructure are not provisioned or accessible (`PREREQ-INFRA-01`, `PREREQ-INFRA-02` remain `BLOCKED`).
2. **No Approved Workload Expectations or SLOs:** Expected concurrent users, scheduling turns/minute, peak traffic patterns, multi-turn workflow duration, and ordinary RAG concurrency mix have not been provided or approved by Product / Operations / Infrastructure owners.
3. **Local Benchmark Insufficiency:** AI-13.11 `r3-5` (`N <= 3` on a single `RTX 3060 Ti` `8192 MiB`, `16 GB` host RAM) is useful only as a functional/local regression baseline and **does not** establish P50/P90/P95 distributions or production capacity.

This document defines the **approved benchmark methodology, measurement boundaries, saturation/concurrency mechanics observed in code, missing workload inputs, and scaling options** required to unblock `PREREQ-INFRA-02` and `PREREQ-DB-03` once a production-equivalent environment is available.

---

## 2. Production Workload Expectations & Approval Status

| Workload Parameter                                              | Value                                                                             | Owner                       | Approval Status              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------- | ---------------------------- |
| Expected concurrent active users (total & scheduling)           | **Pending**                                                                       | Product / Operations Owner  | `UNAPPROVED (Missing Input)` |
| Expected scheduling turns per minute / hour (average & peak)    | **Pending**                                                                       | Product / Operations Owner  | `UNAPPROVED (Missing Input)` |
| Peak traffic pattern (e.g., clinic opening hours, burst factor) | **Pending**                                                                       | Product / Operations Owner  | `UNAPPROVED (Missing Input)` |
| Expected multi-turn workflow duration & turn count              | **Pending**                                                                       | Product / Operations Owner  | `UNAPPROVED (Missing Input)` |
| Ordinary RAG traffic competing for inference resources          | **Pending**                                                                       | Product / AI Operations     | `UNAPPROVED (Missing Input)` |
| Target P50 / P95 scheduling turn latency SLO                    | **Proposed `<= 15,000 ms` P95** (see `AI-14-production-prerequisite-register.md`) | Engineering / SRE / Product | `PROPOSED (Unapproved)`      |

---

## 3. Resource Measurement Boundaries

To prevent double-counting and isolate bottlenecks in production-equivalent benchmarking, measurements must be captured at six explicit boundaries (extending `apps/api/src/ai/agent/__tests__/r3-5-resource-benchmark.integration.spec.ts`):

1. **API Boundary:** HTTP ingress-to-response latency, Node.js RSS/heap (`process.memoryUsage()`), event-loop lag, and CPU% (`cgroup` limits).
2. **PostgreSQL Primary Boundary:** Active/idle connections (`pg_stat_activity`), `max_connections` headroom, query latency, and lock/conflict rates on `appointments`.
3. **LangGraph Checkpoint Boundary:** `PrismaLangGraphCheckpointerAdapter` read/write latency on `ai_langgraph_checkpoints` and `ai_langgraph_checkpoint_writes`, plus `ai_scheduling_booking_operations` commit latency.
4. **LLM Inference Boundary (`qwen3:4b`):** Ollama `/api/chat` duration, queue wait time, GPU utilization, and VRAM usage (`nvidia-smi` / vendor telemetry + `/api/ps`). _(Note: `OllamaChatToolLLMAdapter` uses `stream: false`, so streaming TTFT is not emitted for structured extraction.)_
5. **Embedding Boundary (`bge-m3:latest`):** Ollama `/api/embeddings` batch latency (`AI_EMBEDDING_BATCH_SIZE=16`, `AI_EMBEDDING_MAX_CONCURRENT_REQUESTS=2`) during ordinary RAG turns.
6. **Network Boundary:** API-to-Ollama RTT/TLS handshake overhead and Nginx proxy timeout headroom (`proxy_read_timeout 60s`, `proxy_send_timeout 30s`).

---

## 4. Benchmark Scenarios & Sample-Size Requirements

Once an approved production-equivalent environment is provisioned, execute the following scenarios with **warm-up excluded**, repeated runs, and **`N >= 20` (minimum; `N >= 50` preferred for P95)** per scenario:

| #   | Scenario                                                   | Representative Concurrency                           | Key Metrics                                                                   |
| --- | ---------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | **Availability Lookup**                                    | Single + Peak Target Concurrency                     | P50/P90/P95 latency, `EXTRACTION_TIMEOUT`, `DEF-FG2-01` rate                  |
| 2   | **Appointment Booking (Multi-Turn + `CONFIRM_OPERATION`)** | Single + Peak Target Concurrency                     | End-to-end workflow duration, DB lock/idempotency behavior                    |
| 3   | **Appointment Rescheduling**                               | Single + Peak Target Concurrency                     | Extraction + `SlotFinderEngine` + v2 appointment update latency               |
| 4   | **Appointment Cancellation**                               | Single + Peak Target Concurrency                     | Extraction + deterministic cancellation confirmation latency                  |
| 5   | **Multi-Turn Clarification & Structured Actions**          | Concurrent conversations                             | Checkpoint read/write overhead, `SELECT_CANDIDATE`/`REJECT_OPERATION` latency |
| 6   | **Ordinary RAG Requests**                                  | Baseline + Peak RAG Concurrency                      | `bge-m3` embedding + `pgvector` + `qwen3:4b` generation latency               |
| 7   | **Mixed Scheduling + RAG Concurrency**                     | Combined Peak Concurrency                            | Queue contention, `LLM_CAPACITY_SATURATED`, `ROUTING_CLASSIFICATION_FAILED`   |
| 8   | **Dependency Saturation & Graceful Degradation**           | `concurrency > capacity` + Ollama/DB fault injection | Non-AI API availability, RAG isolation, fail-closed behavior, pool recovery   |

---

## 5. Historical Local Baseline vs. Production Evidence Separation

> [!WARNING]
> The values below from `docs/architecture/AI-13-R3-resource-benchmark-report.md` were measured on a **local developer workstation** (`RTX 3060 Ti` `8192 MiB`, `16,244 MB` RAM, `127.0.0.1:5433` Postgres, `N <= 3`). They are **NOT** production capacity evidence and **cannot** be used to size or approve production.

- **Local Measured Range (`N <= 3`, P90/P95 omitted):** Availability `9,482–9,564 ms`; Booking `5,685–5,768 ms`; Rescheduling `9,161–15,742 ms`; Cancellation `7,241–7,326 ms`; Ordinary RAG `18,179–21,274 ms`; LangGraph orchestration overhead `79.0–145.1 ms` mean (`>95%` of latency is LLM inference).
- **Local Resource Snapshot:** `qwen3:4b` (`3033 MB`) + `bge-m3:latest` (`657 MB`) resident in `8192 MiB` VRAM (`~2.9 GB` free); host free RAM dipped to `133 MB`; `kinergy_dev` DB pool peaked at `24` idle / `1` active (`max_connections=100`).
- **Missing Production Measurements:** P50/P90/P95 under sustained load (`N >= 20`), multi-replica DB pool saturation, remote/TLS Ollama latency, and mixed RAG + scheduling saturation behavior.

---

## 6. Saturation & Concurrency Behavior (Verified in Code)

Code inspection (`apps/api/src/ai/`) identifies the following saturation mechanics that must be accounted for in production sizing:

1. **Asymmetric Concurrency Limiting (`chatMaxConcurrent`):**
   - `OllamaLLMAdapter` (`apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts:252`, used by ordinary RAG) enforces `activeGenerations >= config.chatMaxConcurrent` (default `1`), immediately rejecting excess concurrent requests with `LLM_CAPACITY_SATURATED`.
   - `OllamaChatToolLLMAdapter` (`apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`, used by LangGraph routing & extraction) does **not** enforce `chatMaxConcurrent` in-process; concurrent requests from different conversations queue at Ollama's HTTP server until `AI_OLLAMA_REQUEST_TIMEOUT_MS` (`30000 ms`) or `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` (`25000 ms`) trips.
2. **Mixed Scheduling + RAG Contention:** When `AI_LANGGRAPH_ENABLED=true`, every NL turn hits `SchedulingRoutingClassifierService` (`qwen3:4b`) before RAG. A burst of scheduling turns can saturate Ollama's GPU queue, causing `ROUTING_CLASSIFICATION_FAILED` on ordinary RAG turns and `LLM_CAPACITY_SATURATED` / timeouts on RAG generation.
3. **Non-AI Core Isolation:** Non-AI clinic/gym/appointment endpoints do not touch Ollama or `ai_langgraph_checkpoints`; only shared PostgreSQL connection-pool exhaustion (`connection_limit=10` per API replica) can affect non-AI operations.

---

## 7. Scaling Options & Bottlenecks (Provider-Agnostic)

1. **Primary Bottleneck — LLM Inference (`>95%` of turn latency):**
   - **Vertical Scaling:** Higher-VRAM / higher-throughput GPU(s) allow larger KV-cache and higher `AI_CHAT_MAX_CONCURRENT_REQUESTS` (`> 1`) without OOM.
   - **Horizontal Scaling:** Multiple Ollama inference workers behind an internal load balancer (with models pre-warmed via `AI_OLLAMA_KEEP_ALIVE`), or separating `qwen3:4b` (chat/scheduling) from `bge-m3:latest` (embeddings) onto independent inference instances.
2. **Secondary Bottleneck — PostgreSQL Connection Pool:**
   - Ensure `(API replicas * connection_limit) + migrations/admin overhead < max_connections`, or introduce external connection pooling (e.g., PgBouncer) if API replica count scales.
3. **API Compute:**
   - Stateless except for per-process `SchedulingConversationContinuityService` single-flight thread locks and in-memory `AiMetricsService`. Scale horizontally with sticky routing per `conversationId` or distributed locking if multi-replica concurrency on the same conversation is expected.

---

## 8. Capacity Conclusion & Next Steps

- **Current Classification:** **`BLOCKED`**
- **Reason:** Target production infrastructure (`PREREQ-INFRA-01`, `PREREQ-INFRA-02`) and approved business workload/SLO inputs are unavailable; local `RTX 3060 Ti` (`N <= 3`) data cannot establish production capacity.
- **Unblock Action:** Obtain infrastructure-owner environment + workload inputs (`AI-14.1`), execute the Section 4 benchmark suite (`N >= 20` per scenario) in an approved production-equivalent environment, and update `PREREQ-INFRA-02` and `PREREQ-DB-03` in [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md).
