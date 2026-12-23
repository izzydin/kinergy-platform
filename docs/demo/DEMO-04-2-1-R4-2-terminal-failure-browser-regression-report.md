# DEMO-04.2.1-R4.2 — Terminal Failure Visibility Regression Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R4.2 — Terminal Failure Visibility Regression`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`)
**Final Decision:** **`PARTIAL PASS`** _(Backend terminal `FAILED` persistence, `GET /conversations/:id` projection, HTTP `304` polling, immediate polling stop, and independent Turn 2 recovery all passed; however, the error text `"Error al generar la respuesta."` was rendered only inside a screen-reader `.sr-only` element with no visually visible error banner or toast on screen.)_

---

## 1. Failure-Injection Mechanism and Justification

- **Mechanism:** Temporarily restarted **only** the isolated local demo API process (`PID 22680`, `dist/apps/api/src/main.js`) with process-scoped `AI_CHAT_MODEL="nonexistent-model:latest"` (keeping PostgreSQL `kinergy_dev`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, `AI_EMBEDDING_MODEL=bge-m3:latest`, and `AI_LANGGRAPH_ENABLED=true` unchanged).
- **Justification:**
  - Non-mutating and immediately reversible by restarting with `AI_CHAT_MODEL="qwen3:4b"`.
  - Targets an ordinary informational RAG question without touching PostgreSQL, appointments, checkpoints, or shared fixtures.
  - Deterministically triggers `ModelNotFoundException` (`MODEL_NOT_FOUND`) in `OllamaLLMAdapter`, persisting `ai_conversation_turns.status = FAILED` and a non-canonical `FAILED` assistant attempt.

---

## 2. Exact Test Prompt and Turn Identity

- **Conversation ID:** `01b15bf7-ffe5-4557-bb93-a6abe30720d8` (`http://localhost:4200/intelligence/chat/01b15bf7-ffe5-4557-bb93-a6abe30720d8`)
- **Exact Informational Prompt:** `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`
- **Failed Turn ID (Turn 1):** `05b587ca-b04d-465b-b71a-649fbc013188` (`created_at: 2026-12-22 14:20:19.396`, `completed_at: 2026-12-22 14:20:23.669`)
- **Non-Canonical Assistant Attempt ID:** `9704d3f9-d2f2-4bb5-a1af-f4a817f2ba9c` (`status: FAILED`, `is_canonical: false`)

---

## 3. Browser Lifecycle Observations

- `"Generando respuesta..."` loading state cleared and `"Enviar mensaje"` re-enabled as soon as polling detected `FAILED`.
- No empty assistant bubble and no misleading success response appeared (`1 mensaje` in feed).
- No raw stack traces, SQL details, secrets, or internal `MODEL_NOT_FOUND` codes were exposed.
- **Visual Visibility Gap:** `"Error al generar la respuesta."` was present in the DOM **only inside `<div class="sr-only">`** (`1x1px`, `clip: rect(0,0,0,0)`). No visually visible error banner, toast, or failed-turn indicator appeared on screen.

---

## 4. Screenshot Showing the Failure State

- Captured failure-state screenshot: `C:/Users/MI EQUIPO/.gemini/antigravity/brain/26872473-bddf-479a-86c4-0a21bd71ebc2/.system_generated/steps/27/media_0.png`
- Session recordings: [recording.mp4](file:///C:/Users/MI%20EQUIPO/.gemini/antigravity/brain/26872473-bddf-479a-86c4-0a21bd71ebc2/recording.mp4) and [recording_2.mp4](file:///C:/Users/MI%20EQUIPO/.gemini/antigravity/brain/26872473-bddf-479a-86c4-0a21bd71ebc2/recording_2.mp4).

---

## 5. Backend Terminal-State Evidence

- **PostgreSQL `ai_conversation_turns`:** `05b587ca-b04d-465b-b71a-649fbc013188` → `status = FAILED`.
- **PostgreSQL `ai_conversation_messages`:**
  - `be3f6491-9931-4bc2-a39a-b9b121d8b2dd` (`USER`, `SUCCESS`, `is_canonical = f`)
  - `9704d3f9-d2f2-4bb5-a1af-f4a817f2ba9c` (`ASSISTANT`, `FAILED`, `is_canonical = f`, `0` citations)
- **API Log (`api-demo-r42-fail.log`):**
  `ERROR [RAGTurnPipelineAdapter] Turn '05b587ca-b04d-465b-b71a-649fbc013188' execution failed [MODEL_NOT_FOUND]: Model 'nonexistent-model:latest' was not ...` (`durationMs: 4169.94`, `errorCategory: "MODEL_UNAVAILABLE"`).

---

## 6. HTTP Polling and 304 Behavior

- `POST /api/v1/ai/conversations` → `201`
- `GET /api/v1/ai/conversations/01b15bf7-ffe5-4557-bb93-a6abe30720d8`:
  - `200` (initial), `1x` `net::ERR_ABORTED`, `6x` `304` during polling, then `200` (`reqid=2061`) returning `turns[0].status = "FAILED"`, `activeTurnId = null`, followed by one final `304` (`reqid=2062`), after which polling stopped completely.
- `GET /api/v1/ai/conversations/01b15bf7-ffe5-4557-bb93-a6abe30720d8/messages` → `200` (initial) and `304` (`reqid=2063`, omitting the non-canonical `FAILED` attempt).

---

## 7. `FAILED` vs `OUTCOME_UNKNOWN` Verification

- Turn 1 was definitively classified as `FAILED` (not `OUTCOME_UNKNOWN`), was not presented as a successful answer, and triggered no automatic retry.
- `OUTCOME_UNKNOWN` remains reserved for uncertain/timed-out operations (`35s` polling boundary) without blind retry of scheduling mutations.

---

## 8. Recovery Test Result

After restoring the isolated local API to `AI_CHAT_MODEL="qwen3:4b"`:

- Submitted a new independent Turn 2 (`35a8e781-16c9-41be-9036-847a915a2933`) in the same conversation `01b15bf7-ffe5-4557-bb93-a6abe30720d8` with the same working RAG prompt.
- **No contamination:** Turn 1 remained `FAILED` (`05b587ca-b04d-465b-b71a-649fbc013188`), while Turn 2 reached `COMPLETED` (`2026-12-22 14:22:30.453`), producing the grounded Spanish answer (`qwen3:4b • 3729ms • Fundamentado`) with 2 verified citations (`Servicios de Kinesiología y Readaptación Funcional, p.1` and `Visión General de Servicios Kynergy`).
- _(Note: Turn 2 took `~37.2s` backend wall time due to cold-start after API restart + extraction timeout, exceeding the `35s` frontend polling window by `~2s` and showing `"Estado de generación indeterminado..."` until page reload.)_

---

## 9. Cleanup Record

- Isolated local API restored to `AI_CHAT_MODEL="qwen3:4b"` (and `AI_LANGGRAPH_ENABLED=false` remains unchanged in `.env` and `ai.config.ts`).
- `appointments` (`28`), `appt_1794326167014_b54pvhh` (`RESCHEDULED`, `version=2`), `ai_scheduling_booking_operations` (`0`), and all knowledge documents remain untouched.
- Dedicated R4.2 test conversation retained for audit traceability: `01b15bf7-ffe5-4557-bb93-a6abe30720d8`.

---

## 10. Final Decision

**`PARTIAL PASS`** — Backend `FAILED` persistence, non-canonical exclusion from `GET /messages`, authoritative `GET /conversations/:id` `turns[]` projection, HTTP `304` polling resilience, immediate polling stop, and independent Turn 2 recovery all passed. However, **visually** the chat UI failed to display a visible error banner/toast for Turn 1 because `"Error al generar la respuesta."` was rendered only inside `.sr-only`.
