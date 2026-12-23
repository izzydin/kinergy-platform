# DEMO-04.2.6 — Integrated Browser Regression Report (Privacy Guard & Scheduling Presentation)

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2.6 — Integrated Browser Regression: Privacy Guard and Scheduling Presentation`  
**Final Decision:** **`PASS`**  
**Scope:** Focused live browser regression verifying `DEMO-04.2.2` (privacy guard false-positive fix) and `DEMO-04.2.3` (scheduling grounding-banner fix) together in the running application

---

## 1. Initial Process Inventory & Preflight

- **Ports `3000` & `4200`:** Free at preflight.
- **PostgreSQL (`127.0.0.1:5433`):** Pre-existing `kinergy-demo-postgres` (`PIDs 11708 / 23004`, healthy).
- **Ollama (`127.0.0.1:11434`):** Pre-existing `ollama.exe serve` (`PID 26476`), `qwen3:4b` and `bge-m3:latest` available and warmed up (`qwen3=True`, `bge-m3_len=1024`).
- **Build check:** `dist/apps/api/src/main.js` (`09:02:47`) predated `conversation-privacy-guard.service.ts` (`10:13:31`), so `pnpm nx build api` was executed prior to API startup so the compiled artifact reflected `DEMO-04.2.2`.

---

## 2. Controlled Startup & PostgreSQL Checkpointer Evidence

- **API (`node dist/apps/api/src/main.js` with process-scoped demo env):**
  - **PID:** `4984` (port `3000`)
  - **Health (`GET http://127.0.0.1:3000/api/v1/health`):** `status: "ok"`, `database.status: "connected"`, `latencyMs: 4`.
  - **Startup logs:** `[LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).` and `[AiModule] Kynergy Intelligence enabled with provider 'ollama'. Startup health probe is deferred.`
- **Frontend (`pnpm nx serve web`):**
  - **PID:** `26036` (port `4200`)
  - **HTTP (`GET http://localhost:4200/`):** `200 OK`; authenticated in Chrome as `owner@kinergy.platform`.

---

## 3. Browser Regression Scenarios (A–D)

### Scenario A — Ordinary Spanish Text Must Not Be Redacted (`PASS`)

- **Prompt:** `Explícame cómo funcionan los circuitos de entrenamiento del gimnasio.`
- **IDs & Duration:** `conversationId: cba20a83-ec63-4628-a8a3-423733ea74dd`, `turnId: 2233118d-2faa-4397-8d06-666fd1cdefca`, `latencyMs: 3810` (`qwen3:4b`).
- **Browser Evidence:** Rendered Spanish answer preserved `"circuitos"` intact (`"Los circuitos de entrenamiento del gimnasio..."`, `"Estos circuitos incluyen..."`, `"Los circuitos se realizan..."`) with `Fundamentado` badge and `2` verified citations (`Visión General de Servicios Kynergy`). `[REDACTED_ID]` was completely absent.
- **API Evidence (`GET .../messages`):** `status: "SUCCESS"`, `metadata: {"model":"qwen3:4b","latencyMs":3810,"retrievalCount":5,"finishReason":"stop","isGrounded":true}`.

### Scenario B — Supported Identifier Detection Remains Active (`PASS`)

- **Prompt:** `Mi CI: 4829103-LP`
- **IDs & Duration:** `conversationId: 91b7aa68-367f-4268-b571-32c2432de8a1`, `turnId: bfa250d8-3ab1-480a-bc37-22d5a4cc9d00`, `latencyMs: 1`.
- **Browser Evidence:** Blocked immediately without LLM call, displaying `PROHIBITED_BOUNDARY_MESSAGE` (`"En esta versión inicial, Kynergy Intelligence está limitado exclusivamente a consultas operativas, administrativas y organizacionales..."`).
- **API Evidence (`GET .../messages`):** `status: "SUCCESS"`, `sources: null`, `metadata: {"model":"none","latencyMs":1,"retrievalCount":0,"finishReason":"insufficient_context","isGrounded":false}`.

### Scenario C — Valid Scheduling Clarification Does Not Display RAG Abstention (`PASS`)

- **Prompt:** `Quiero agendar una cita para Joan Peterson el 2026-12-29`
- **IDs & Duration:** `conversationId: 3e353a76-8fc7-4245-8fab-bab7df75f8a6`, `turnId: 5219d3b1-428f-473f-8120-370ad486ab2d`, `latencyMs: 75` (`langgraph-scheduling`).
- **Browser Evidence:** Rendered `"Aclaración de cita"` (`"To continue with this request, please provide the assigned professional and appointment time."`). Confirmed `[data-testid="insufficient-knowledge-banner"]` (`"Conocimiento insuficiente en el repositorio"`) was **ABSENT**. Stopped at clarification without booking.
- **API Evidence (`GET .../messages`):** `sources: null`, `metadata: {"model":"langgraph-scheduling","latencyMs":75,"retrievalCount":0,"finishReason":"scheduling_turn","isGrounded":false,"schedulingInteraction":{"kind":"SCHEDULING_CLARIFICATION","schemaVersion":1,"field":"assignedProfessional",...}}`.

### Scenario D — Genuine RAG Abstention Still Displays Its Banner (`PASS`)

- **Prompt (verified unsupported against all 17 `tenant-kinergy-main` documents):** `¿Cuál es la política de estacionamiento para helicópteros y tarifas de hangar en Kynergy?`
- **IDs & Duration:** `conversationId: e3f459e7-27db-4580-a9de-0888fdea5fdc`, `turnId: e0e2c8cd-7660-41a7-ad21-4bf44016fe6e`, `latencyMs: 2978` (`qwen3:4b`).
- **Browser Evidence:** Assistant explained the documents do not contain helicopter parking or hangar tariff information, and rendered `[data-testid="insufficient-knowledge-banner"]` (`"Conocimiento insuficiente en el repositorio"`).
- **API Evidence (`GET .../messages`):** `sources: null`, `metadata: {"model":"qwen3:4b","latencyMs":2978,"retrievalCount":5,"finishReason":"INSUFFICIENT_EVIDENCE","isGrounded":false}`.

---

## 4. Database Safety & Protected Appointment Verification

| Metric                             |  Before |   After | Delta | Status                   |
| ---------------------------------- | ------: | ------: | ----: | ------------------------ |
| `appointments`                     |    `28` |    `28` |   `0` | **PASS**                 |
| `ai_scheduling_booking_operations` |     `0` |     `0` |   `0` | **PASS**                 |
| `knowledge_documents`              | `2,247` | `2,247` |   `0` | **PASS**                 |
| `ai_langgraph_checkpoints`         |   `134` |   `139` |  `+5` | Expected (Scenario C)    |
| `ai_conversations`                 |   `605` |   `609` |  `+4` | Expected (Scenarios A–D) |

- **Protected appointment `appt_1794326167014_b54pvhh`:** Unchanged (`status = RESCHEDULED`, `2026-12-28 18:00:00+00` to `2026-12-28 19:00:00+00`).

---

## 5. Controlled Shutdown & Final State

- **Task-Started Processes Stopped:** Terminated API (`task-2657`, PID `4984`) and Frontend (`task-2658`, PID `26036`); verified both PIDs exited and ports `3000` and `4200` are free.
- **Preserved Infrastructure:** PostgreSQL (`5433`) and Ollama (`11434`, `qwen3:4b`, `bge-m3:latest`) remain running.
- **No Unauthorized Changes:** No source, config, `.env`, or migration changes occurred.

---

## 6. Limitations & Follow-Up

- This focused regression verified `DEMO-04.2.2` and `DEMO-04.2.3` in the live browser; Knowledge Center upload/ingestion, first-session preparation, and unsupported clinical abstention remain outside this scope.
- Proceed to the next authorized milestone only upon explicit operator instruction.
