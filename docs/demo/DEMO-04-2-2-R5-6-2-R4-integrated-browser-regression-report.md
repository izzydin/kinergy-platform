# DEMO-04.2.2-R5.6.2-R4 — Integrated Browser Regression Report

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R4`
- **Explicit Decision:** **`PASS`**

---

## 1. Preflight Evidence

- **Build Artifacts:** `dist\apps\api\src\main.js` (`12/23/2026 09:02:47`), `dist\apps\api\src\ai\agent\contracts\scheduling-extraction.contract.js` (`12/23/2026 09:02:45`, `DIST_HAS_T445_DERIVED_STATUS=True`).
- **Ollama (`127.0.0.1:11434`):** Reachable (`qwen3:4b`, `bge-m3:latest`).
- **PostgreSQL (`kinergy_dev`):** Connected; baseline `appointments=28`, `ai_scheduling_booking_operations=0`, `ai_langgraph_checkpoints=55`, `knowledge_documents=2247`; protected `appt_1794326167014_b54pvhh` intact (`RESCHEDULED`, `2026-12-28T18:00:00.000Z–19:00:00.000Z`).

---

## 2. Startup Commands, Process IDs & Environment Configuration

- **API Daemon (`task-2349`, `API_PID=2240`):**
  - Command: `node dist/apps/api/src/main.js` (logging to `api-demo-r562-r4-final.log`)
  - Process-scoped environment variables (`.env` untouched; secrets omitted):
    - `AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`
  - Readiness: `GET /api/v1/health` -> `{"status":"ok","database":{"status":"connected","latencyMs":5}}`, `[LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).`
- **Frontend Daemon (`task-2350`, `WEB_PID=14948`):**
  - Command: `pnpm nx serve web`
  - Readiness: `http://localhost:4200/` -> `HTTP 200`

---

## 3. Scenario Results (`conversationId: a79c55c3-c8ad-4207-9e41-2f03c4d599ec`)

### Scenario A — Establish Active Scheduling Workflow (`COMPLETED`, `16,085.72 ms`)

- **Prompt:** `Quiero agendar una cita para Joan Peterson el 2026-12-29`
- **Turn ID:** `a06039d6-85b4-4870-8ccf-e6a8651b3424` (`turn_index=1`)
- **API Logs:**
  - `Extraction succeeded: intent=CREATE_APPOINTMENT status=INCOMPLETE attempts=1 model=qwen3:4b`
  - `Routing turn 'a06039d6-85b4-4870-8ccf-e6a8651b3424' to scheduling (intent=CREATE_APPOINTMENT, source=INTENT_EXTRACTOR)`
  - `Continuity STARTED_NEW_WORKFLOW (NO_CHECKPOINT): conversation=a79c55c3-... thread=a79c55c3-... status=COMPLETED`
- **UI Rendered:** `Aclaración de cita` — `To continue with this request, please provide the assigned professional and appointment time.` (`langgraph-scheduling`, `106 ms`).
- **Screenshot:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\e5cf1126-7a2e-424f-a1b4-416b1894babe\.system_generated\steps\42\media_0.png`

### Scenario B — RAG Interruption During Active Workflow (`COMPLETED`, `18,012.57 ms`)

- **Prompt:** `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`
- **Turn ID:** `adab1343-57ef-43b6-bf2b-0429ef70731a` (`turn_index=2`)
- **API Logs:**
  - `Extraction succeeded: intent=UNKNOWN status=UNSUPPORTED attempts=1 model=qwen3:4b`
  - `Routing turn 'adab1343-57ef-43b6-bf2b-0429ef70731a' to RAG (category=NON_SCHEDULING, hasActiveWorkflow=true)`
  - `GenerationObservabilityService`: `totalDurationMs=10805, outputTokenCount=331, outcome="SUCCESS", citationCount=1, isGrounded=true`
- **UI Rendered:** Grounded Spanish comparison with `Fuentes verificadas (1): Fuente 1: Visión General de Servicios Kynergy` (`qwen3:4b`, `10805 ms`, `Fundamentado`). Zero scheduling cards.
- **Screenshot:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\e5cf1126-7a2e-424f-a1b4-416b1894babe\.system_generated\steps\52\media_0.png`

### Scenario C — Scheduling Workflow Resumption (`COMPLETED`, `6,908.18 ms`)

- **Prompt:** `Para Joan Peterson con Therapist Demo el 2026-12-29`
- **Turn ID:** `9340c8e5-49ef-4b5c-8116-4f0fc8134e8e` (`turn_index=3`)
- **API Logs:**
  - `Extraction succeeded: intent=CREATE_APPOINTMENT status=INCOMPLETE attempts=1 model=qwen3:4b`
  - `Routing turn '9340c8e5-49ef-4b5c-8116-4f0fc8134e8e' to scheduling (intent=CREATE_APPOINTMENT, source=INTENT_EXTRACTOR)`
  - `Continuity CONTINUED_ACTIVE_WORKFLOW (ACTIVE_CONTINUABLE): conversation=a79c55c3-... thread=a79c55c3-... status=COMPLETED`
- **UI Rendered:** `Aclaración de cita` — `To continue with this request, please provide the appointment time.` (`langgraph-scheduling`, `49 ms`). Retained `Joan Peterson` and `2026-12-29`, accepted `Therapist Demo`, and narrowed clarification to only `appointment time`. Zero timeouts, zero `OUTCOME_UNKNOWN`, zero mutations.
- **Screenshot:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\e5cf1126-7a2e-424f-a1b4-416b1894babe\.system_generated\steps\65\media_0.png`

---

## 4. Execution Times & Timeout Evidence

- All 3 turns completed well within the `30,000 ms` shared `SchedulingTurnBudget` and frontend polling window:
  - Scenario A: `16,085.72 ms` (`attempts=1`)
  - Scenario B: `18,012.57 ms` (`attempts=1` classification + `10,805 ms` RAG generation)
  - Scenario C: `6,908.18 ms` (`attempts=1`, zero duplicate extraction, zero `EXTRACTION_TIMEOUT`)

---

## 5. Before / After Database Integrity Comparison

| Table / Resource                       |                           Pre-Run Baseline |                                   Post-Run |     Delta |
| -------------------------------------- | -----------------------------------------: | -----------------------------------------: | --------: |
| `appointments`                         |                                       `28` |                                       `28` |       `0` |
| `ai_scheduling_booking_operations`     |                                        `0` |                                        `0` |       `0` |
| `ai_langgraph_checkpoints` (total)     |                                       `55` |                                       `65` |     `+10` |
| `knowledge_documents`                  |                                     `2247` |                                     `2247` |       `0` |
| Protected `appt_1794326167014_b54pvhh` | `RESCHEDULED` (`2026-12-28T18:00Z–19:00Z`) | `RESCHEDULED` (`2026-12-28T18:00Z–19:00Z`) | Unchanged |

- **Checkpoint Explanation (`+10` rows):** All `+10` rows belong to `thread_id = a79c55c3-c8ad-4207-9e41-2f03c4d599ec` from legitimate LangGraph checkpoint writes during Scenario A (`STARTED_NEW_WORKFLOW`) and Scenario C (`CONTINUED_ACTIVE_WORKFLOW`), while Scenario B (`hasActiveWorkflow=true`, `NON_SCHEDULING`) did not mutate the checkpoint.

---

## 6. Cleanup Results

- Stopped only the processes started by this task: `task-2349` (`API_PID=2240`) and `task-2350` (`WEB_PID=14948`) were cancelled cleanly after Phase 4 verification.
- No database records, migrations, `.env`, or source files were modified.

---

## 7. Final Decision

**`PASS`**
