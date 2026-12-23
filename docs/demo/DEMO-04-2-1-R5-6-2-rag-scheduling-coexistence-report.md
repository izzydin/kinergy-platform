# DEMO-04.2.1-R5.6.2 — Integrated Browser Regression: RAG and Scheduling Coexistence During Active Workflows

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.6.2`
- **Explicit Decision:** **`PASS WITH LIMITATIONS`**

---

## 1. Explicit Decision

**`PASS WITH LIMITATIONS`**

Core RAG/scheduling coexistence and PostgreSQL checkpoint continuity succeeded:

- **Scenario A:** Established a genuine active scheduling workflow (`CREATE_APPOINTMENT`, `phase="NEEDS_CLARIFICATION"`) persisted in PostgreSQL (`ai_langgraph_checkpoints`).
- **Scenario B:** Interrupted the active workflow with `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`; `RAGTurnPipelineAdapter` logged `hasActiveWorkflow=true` + `NON_SCHEDULING`, `RAGOrchestratorService` returned a grounded Spanish answer with `1` persisted citation (`Visión General de Servicios Kynergy`), and the PostgreSQL checkpoint remained **100% preserved** (`CP_COUNT=5`, same `checkpoint_id`).
- **Scenario C:** Resumed the original workflow from PostgreSQL (`source=ACTIVE_WORKFLOW`, `CONTINUED_ACTIVE_WORKFLOW (ACTIVE_CONTINUABLE)`, same `threadId === conversationId`). **Limitation:** `qwen3:4b` hit `EXTRACTION_TIMEOUT` during both routing classification (`20s`) and graph extraction (`20s`), totaling `~40s`—exceeding the frontend's `~31s` polling window (rendering `Resultado pendiente de verificación`) and transitioning the graph checkpoint to `phase="FAILED"` (`"Scheduling extraction timed out waiting for the LLM provider."`).

---

## 2. Runtime Preflight Evidence

- **API (`127.0.0.1:3000`):** `PID 27476` (`node dist/apps/api/src/main.js`, started `22/12/2026 16:38:30`), `GET /api/v1/health` -> `{"status":"ok","database":{"status":"connected"}}`, `checkpointer=postgres`.
- **Frontend (`http://localhost:4200/`):** `HTTP 200`, authenticated as `owner@kinergy.platform` (`tenant-kinergy-main`).
- **Ollama (`127.0.0.1:11434`):** `qwen3:4b` and `bge-m3:latest`.
- **Baseline:** `appointments=28`, `ai_scheduling_booking_operations=0`, `ai_langgraph_checkpoints=46`, `knowledge_documents=17`, protected appointment `appt_1794326167014_b54pvhh` intact.

---

## 3. Architecture and Execution-Path Observations

- `RAGTurnPipelineAdapter.executeTurn()` calls `SchedulingTurnRouterService.inspectActiveWorkflow()`, which delegates to `SchedulingConversationContinuityService.inspectActiveWorkflow()` (`1:1` `conversationId` -> `threadId` mapping).
- `SchedulingRoutingClassifierService.mapExtractionToRouting()` evaluates `shouldRouteInformationalDuringActiveWorkflow()` **before** trusting extracted intents when `hasActiveWorkflow=true`, allowing informational questions to reach `RAGOrchestratorService` without touching the PostgreSQL checkpoint.
- Subsequent scheduling follow-ups hit `SchedulingConversationContinuityService` (`CONTINUED_ACTIVE_WORKFLOW` when `ACTIVE_CONTINUABLE`).

---

## 4. Scenario A — Active Workflow Establishment

- **Conversation ID:** `ac0e1953-4fb6-4632-98c5-8963e3464fd5`
- **Turn ID:** `d6ac5691-da27-4ee2-9c35-9a80c6a239f7` (`turn_index=1`, `status=COMPLETED`)
- **Prompt:** `Quiero agendar una cita para Joan Peterson el 2026-12-29`
- **API Log:**
  - `[RAGTurnPipelineAdapter] Routing turn 'd6ac5691-da27-4ee2-9c35-9a80c6a239f7' to scheduling (intent=CREATE_APPOINTMENT, source=INTENT_EXTRACTOR)`
  - `[SchedulingConversationContinuityService] Continuity STARTED_NEW_WORKFLOW (NO_CHECKPOINT): conversation=ac0e1953-4fb6-4632-98c5-8963e3464fd5 thread=ac0e1953-4fb6-4632-98c5-8963e3464fd5 ... status=COMPLETED`
- **UI Rendered:** `Aclaración de cita` — `To continue with this request, please provide the client/beneficiary name, assigned professional, appointment date and appointment time.` (`langgraph-scheduling`, `63 ms`).
- **Checkpoint State:** `5` rows; latest `checkpoint_id=1f1fe4a7-1234-6d50-8003-d747520dac16`, `phase="NEEDS_CLARIFICATION"`, `intent="CREATE_APPOINTMENT"`.

---

## 5. Scenario B — RAG Interruption and Checkpoint Preservation

- **Turn ID:** `62a6470d-ab8f-4a9f-8f95-bf39dd24bbab` (`turn_index=2`, `status=COMPLETED`)
- **Prompt:** `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`
- **API Log:**
  - `[RAGTurnPipelineAdapter] Routing turn '62a6470d-ab8f-4a9f-8f95-bf39dd24bbab' to RAG (category=NON_SCHEDULING, hasActiveWorkflow=true)`
  - `[GenerationObservabilityService] modelIdentifier="qwen3:4b", totalDurationMs=10320, outcome="SUCCESS", citationCount=1, isGrounded=true`
- **UI Rendered:** Grounded Spanish comparison of gym vs. kinesiology services with `Fuentes verificadas (1): Fuente 1: Visión General de Servicios Kynergy` (`qwen3:4b`, `10320 ms`, `Fundamentado`). Zero scheduling cards.
- **Checkpoint Preservation:** `CP_COUNT_AFTER_B=5`; latest checkpoint remained `1f1fe4a7-1234-6d50-8003-d747520dac16` (`created_at=2026-12-22T20:58:30.455Z`, `phase="NEEDS_CLARIFICATION"`, `intent="CREATE_APPOINTMENT"`).

---

## 6. Scenario C — Scheduling Workflow Resumption

- **Turn ID:** `6c1f5539-6391-4602-9a28-809be1ea6cf2` (`turn_index=3`, `status=COMPLETED` in DB after `40s`)
- **Prompt:** `Para Joan Peterson con Therapist Demo el 2026-12-29`
- **API Log:**
  - `5:00:32`: `EXTRACTION_SCHEMA_VALIDATION_FAILED`; retrying once.
  - `5:00:52`: `EXTRACTION_TIMEOUT` in classifier -> `[RAGTurnPipelineAdapter] Routing turn '6c1f5539-6391-4602-9a28-809be1ea6cf2' to scheduling (intent=UNKNOWN, source=ACTIVE_WORKFLOW)`
  - `5:01:12`: `EXTRACTION_TIMEOUT` in graph -> `[SchedulingConversationContinuityService] Continuity CONTINUED_ACTIVE_WORKFLOW (ACTIVE_CONTINUABLE): conversation=ac0e1953-4fb6-4632-98c5-8963e3464fd5 thread=ac0e1953-4fb6-4632-98c5-8963e3464fd5 ... status=COMPLETED`
- **UI Rendered:** Frontend polling timed out at `~31s` (before the `5:01:12` completion) and displayed `Resultado pendiente de verificación` with `Verificar estado` (`OUTCOME_UNKNOWN` containment; not clicked). Persisted assistant message: `"Scheduling extraction timed out waiting for the LLM provider."`.

---

## 7. Checkpoint Before/After Comparison

| Stage                  | Row Count (`thread_id=ac0e1953...`) | Latest `checkpoint_id`                 | `phase`               | `intent`             |
| ---------------------- | ----------------------------------: | -------------------------------------- | --------------------- | -------------------- |
| After Scenario A       |                                 `5` | `1f1fe4a7-1234-6d50-8003-d747520dac16` | `NEEDS_CLARIFICATION` | `CREATE_APPOINTMENT` |
| After Scenario B (RAG) |                                 `5` | `1f1fe4a7-1234-6d50-8003-d747520dac16` | `NEEDS_CLARIFICATION` | `CREATE_APPOINTMENT` |
| After Scenario C       |                                 `9` | `1f1fe4ad-1fe1-6240-8007-d30efa358144` | `FAILED`              | `CREATE_APPOINTMENT` |

---

## 8. Tool Invocation Evidence

- Zero `create_appointment`, `cancel_appointment`, or `reschedule_appointment` tools were invoked across all three turns.

---

## 9. Citation and Message Persistence Evidence

- `ai_conversation_turns`: all 3 turns persisted (`turn_index` `1`, `2`, `3`, `status='COMPLETED'`).
- `ai_conversation_messages`: 3 `USER` (`is_canonical=false`) and 3 `ASSISTANT` (`is_canonical=true`) messages persisted.
- `ai_conversation_citations`: Turn 2 (Scenario B RAG) persisted `1` citation; Turns 1 and 3 persisted `0`.

---

## 10. Appointment and Booking-Operation Integrity

| Resource                           | Baseline | Post-Test |                                  Delta |
| ---------------------------------- | -------: | --------: | -------------------------------------: |
| `appointments`                     |     `28` |      `28` |                                    `0` |
| `ai_scheduling_booking_operations` |      `0` |       `0` |                                    `0` |
| `ai_langgraph_checkpoints`         |     `46` |      `55` | `+9` (this conversation's checkpoints) |
| `knowledge_documents`              |     `17` |      `17` |                                    `0` |

---

## 11. Protected Appointment Verification

- `appt_1794326167014_b54pvhh`: Present and unchanged (`status: "RESCHEDULED"`, `type: "TREATMENT"`, `startTime: "2026-12-28T18:00:00.000Z"`, `endTime: "2026-12-28T19:00:00.000Z"`).

---

## 12. Screenshots and Log Locations

- **Browser Recordings:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\65afd465-85e8-43d3-b2d1-259ce0eff6bc\recording.mp4`, `recording_2.mp4`, `recording_3.mp4`
- **Screenshots:** `steps/{39,54,63,75,84,96}/media_0.png` under `C:\Users\MI EQUIPO\.gemini\antigravity\brain\65afd465-85e8-43d3-b2d1-259ce0eff6bc\.system_generated\`
- **API Log:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f4b8904-3ea0-4b85-b51a-126fed281265\scratch\api-demo-r561-recovery.log`

---

## 13. Defects and Limitations

1. **Scenario C `qwen3:4b` `EXTRACTION_TIMEOUT` (`~40s` combined classifier + graph):** When `SchedulingRoutingClassifierService` times out on extraction (`20s`) and falls back to `ACTIVE_WORKFLOW`, `SchedulingClarificationGraph` performs a second `20s` extraction attempt without reusing a single-turn budget, pushing total latency beyond the frontend's `~31s` polling timeout and transitioning the graph to `phase="FAILED"`.
2. **Scenario A entity-extraction miss (`qwen3:4b`):** In Turn 1, `qwen3:4b` extracted `CREATE_APPOINTMENT` (`63 ms` graph execution) without populating `clientRef`/`requestedSlot`, prompting for all four fields in `NEEDS_CLARIFICATION` (non-blocking for workflow establishment).

---

## 14. Recommendation

**`R5.6.3` is AUTHORIZED** to proceed.
