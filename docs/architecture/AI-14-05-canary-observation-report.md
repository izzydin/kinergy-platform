# AI-14.5.2 — Live Canary Monitoring and Stability Assessment Report

**Document ID:** `AI-14-05-canary-observation-report`  
**Date:** 2026-12-22  
**Observation Classification:** **`INCONCLUSIVE` (`BLOCKED` — Upstream AI-14.5.1 Canary Deployment Not Executed)**  
**Recommendation:** **`HOLD`** _(Do not expand canary population or enable `AI_LANGGRAPH_ENABLED=true`)_  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Prerequisite Input:** [AI-14-05-canary-smoke-validation.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-05-canary-smoke-validation.md) (`BLOCKED`)

---

## 1. Observation Window & Traffic Profile

- **Agreed Observation Window:** **Not established** (pending infrastructure and operations owner sign-off; proposed `>= 24 hours` in `AI-14-production-prerequisite-register.md`).
- **Live Canary Traffic Profile:** **`0` live canary turns** (`AI-14.5.1` is `BLOCKED` because `PREREQ-INFRA-01`, `PREREQ-INFRA-02`, `PREREQ-CANARY-01`, and `PREREQ-OBS-01..04` are unverified/unprovisioned).
- **Sample Size & Statistical Reliability:** `N = 0` live canary observations. Per AI-14.5.2 rules, because the observation window and evidence volume are inadequate (`0` live traffic), the stability assessment is classified as **`INCONCLUSIVE`**.

---

## 2. Baseline vs. Canary Measurements

| Signal / Metric                                                     | Baseline (`AI_LANGGRAPH_ENABLED=false`) | Live Canary (`AI_LANGGRAPH_ENABLED=true`) | Evaluation vs. Threshold |
| ------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------- | ------------------------ |
| Graph Executions (`ai_scheduling_graph_executions_total`)           | Not applicable (`0`)                    | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| Extraction Failures & Timeouts (`EXTRACTION_TIMEOUT`, `DEF-FG2-01`) | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| `OUTCOME_UNKNOWN` (`ai_scheduling_operations_total`)                | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| Duplicate Bookings / Idempotency (`appointments` & `SLOT_CONFLICT`) | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| Checkpoint Persistence Failures (`ai_langgraph_checkpoints`)        | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| PostgreSQL Connections (`ai_db_connections_active`)                 | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| Inference Latency, Queueing & GPU/VRAM (`qwen3:4b`, `bge-m3`)       | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| Ordinary RAG Latency & Error Rate                                   | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |
| API Health & Resource Consumption                                   | Not measured                            | Not measured (`AI-14.5.1 BLOCKED`)        | `INCONCLUSIVE`           |

---

## 3. Alert & Incident History

- **Live Prometheus / Alertmanager History:** None (`PREREQ-OBS-01` and `PREREQ-OBS-02` remain `OPEN`; no live `/metrics` scrape endpoint or Alertmanager instance is deployed).
- **Incidents / Operator Actions:** None.

---

## 4. `DEF-FG2-01` Extraction Defect Assessment

- **Current Status:** **Unverified under live canary traffic (`BLOCKED` / `INCONCLUSIVE`).**
- **Historical Context Only:** In AI-13.11 local staging (`r3-3`), `qwen3:4b` exhibited `EXTRACTION_SCHEMA_VALIDATION_FAILED` on `2/4` terse Spanish prompts (failing closed without RAG fallback). Whether `DEF-FG2-01` remains within the **`PROPOSED < 5%`** threshold under real clinic phrasing cannot be determined until live canary observation executes.

---

## 5. Business-Integrity & Non-Canary Isolation Evidence

- **Production Safety Today:** Because `AI_LANGGRAPH_ENABLED` remains `false` across the codebase and no canary has been activated, **zero** production appointments, conversations, or non-canary RAG requests have been exposed to LangGraph scheduling.
- **Live Canary Integrity:** Unverified (`AI-14.5.1 BLOCKED`).

---

## 6. Recommendation: `HOLD`

- **Decision:** **`HOLD`**
- **Rationale:** Neither `AI-14.5.1` deployment nor a live canary observation window has occurred (`N = 0`). Expanding or enabling `AI_LANGGRAPH_ENABLED=true` is not authorized until `PREREQ-INFRA-*`, `PREREQ-DB-*`, `PREREQ-OBS-*`, `PREREQ-CANARY-01..02`, and `AI-14.5.1` are completed and `VERIFIED`.
