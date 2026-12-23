# DEMO-04.2.1-R4.0 — Integrated Regression Readiness Audit

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R4.0 — Integrated Regression Readiness Audit`
**Mode:** Read-only audit and test-planning (no code, configuration, database records, fixtures, or running services modified)
**Executive Decision:** **`READY`** _(with model warm-up noted before R4.1 execution)_

---

## 1. Executive Decision

**`READY`** — All three remediation/verification tracks (`R1` routing, `R2` terminal failure visibility, `R3` Ollama RAG generation) are **`ACCEPTED`**, their evidence matches the current repository state, the local demo API (`dist/apps/api/src/main.js`) and Vite frontend (`:4200`) are running fresh builds, and PostgreSQL (`kinergy_dev`) and Ollama (`127.0.0.1:11434`) are healthy.

---

## 2. R1 / R2 / R3 Prerequisite Acceptance Matrix

| Track                                | Final Acceptance Report                                                                                                                                                             | Decision       | Scope Accepted                                                                                                                                                              | Automated Evidence                                                                                                                      | Alignment with Current Repo                                             |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **R1 (Routing)**                     | [DEMO-04-2-1-R1-2-routing-correction-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R1-2-routing-correction-acceptance-report.md)                 | **`ACCEPTED`** | `SchedulingRoutingClassifierService` deterministic informational fallback distinguishing Spanish policy/prep questions from mutations & ambiguous requests                  | `5/5` suites (`34/34` tests) in `r2-2..r2-5`, `r1-2`; `lint api` (`0` errors), `tsc` (`0` errors)                                       | Matches current `scheduling-routing-classifier.service.ts` (`09:36:27`) |
| **R2 (Terminal Failure Visibility)** | [DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report.md) | **`ACCEPTED`** | Authoritative `turns[]` projection in `GetConversationUseCase` + `use-generation-lifecycle.ts` turn-correlated polling & `FAILED`/`OUTCOME_UNKNOWN` handling                | `6/6` web suites (`75/75` tests), `1/1` core suite (`24/24` tests), `2/2` API security suites (`45/45` tests)                           | Matches current `use-generation-lifecycle.ts` (`09:45:45`)              |
| **R3 (Ollama RAG Generation)**       | [DEMO-04-2-1-R3-4-generation-verification-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R3-4-generation-verification-acceptance-report.md)       | **`ACCEPTED`** | End-to-end `OllamaLLMAdapter` (`qwen3:4b`, `format: 'json'`, `think: false`), `StructuredOutputValidator`, `CitationValidatorService`, and live browser RAG Scenarios A & B | `5/5` API RAG/adapter suites (`56/56`), `1/1` core validator (`20/20`), `1/1` web lifecycle (`15/15`), `tsc`, `lint`, `build` all green | Zero code/config changes in R3; live `main.js` (`10:00:08`) verified    |

---

## 3. Current Repository and Runtime Baseline

Observed read-only at audit time:

- **Repository Defaults:** `DEFAULT_AI_CONFIG.langgraphEnabled = false` (`apps/api/src/ai/config/ai.config.ts:146`); `AI_LANGGRAPH_ENABLED` is not enabled in `.env`.
- **API Process (`127.0.0.1:3000`, PID `17136`):** Running `dist/apps/api/src/main.js` built `2026-12-22 10:00:08` (newer than all R1/R2/R3 source edits), uptime `595.7s`, `/api/v1/health` → `{"status":"ok","database":{"status":"connected","latencyMs":2}}`. Process-scoped demo flags: `AI_ENABLED=true`, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`.
- **Frontend Process (`http://localhost:4200`, PID `24784`):** Vite dev server returning HTTP `200`.
- **Ollama (`127.0.0.1:11434`, PID `25116`):** Installed models `qwen3:4b` and `bge-m3:latest`. Currently idle (`ollama ps` empty due to keep-alive expiry — warm both models before R4.1).
- **PostgreSQL (`kinergy-demo-postgres`, `127.0.0.1:5433`, DB `kinergy_dev`):**
  - Latest finished migration: `20261218000000_add_ai_scheduling_booking_operations` (note: pre-existing `20261208020000_add_deletion_retry_and_recovery_fields` has `finished_at = NULL`).
  - `knowledge_documents` (`tenant-kinergy-main`): `17` `ACTIVE`, `APPROVED_FOR_RAG` documents (including all 6 synthetic DEMO docs with 39 `1024`-dim chunks).
  - `ai_langgraph_checkpoints` (`tenant-kinergy-main`): `13` rows.
  - `ai_scheduling_booking_operations` (`tenant-kinergy-main`): `0` rows.
  - Protected appointment `appt_1794326167014_b54pvhh`: `status = RESCHEDULED`, `version = 2` (untouched).

---

## 4. Integrated Routing, Status-Contract, and RAG Verification

- **Routing Contract (`SchedulingRoutingClassifierService` + `RAGTurnPipelineAdapter`):**
  - `STRUCTURED_ACTION` (`metadata.schedulingAction`) retains top precedence.
  - `inspectActiveWorkflow()` executes before NL routing classification.
  - Informational Spanish prep/policy questions route to `NON_SCHEDULING` → `RAGOrchestratorService` even if LLM extraction times out/fails schema validation, while `EXPLICIT_MUTATION_INTENT_PATTERN` runs first so clear mutations fail closed (`ROUTING_CLASSIFICATION_FAILED`) rather than falling back to RAG.
- **Terminal Failure Visibility (`GetConversationUseCase` + `use-generation-lifecycle.ts`):**
  - `GET /api/v1/ai/conversations/:id` projects `turns[]` authoritatively by `turnId`.
  - Non-canonical `FAILED` assistant attempts remain omitted from canonical `GET /messages` yet stop polling immediately on `FAILED` with localized error `"Error al generar la respuesta."` (no raw `errorCode` exposed).
  - `OUTCOME_UNKNOWN` remains distinct with reconciliation safeguards and no blind retry; HTTP `304` does not mask terminal status; older turns cannot resolve/fail a newer active turn.
- **RAG Generation Readiness (`OllamaLLMAdapter` + `GroundedGenerationService` + `CitationValidatorService`):**
  - Uses `POST /api/generate` with `think: false`, `format: 'json'`, `num_predict: 512`, `num_ctx: 4096`, `temperature: 0.2`.
  - `StructuredOutputValidator` rejects empty/incomplete/invalid JSON; `CitationValidatorService` resolves citations strictly against retrieved `tenant-kinergy-main` evidence chunks.

---

## 5. Integrated Regression Test Matrix (For R4.1)

| #       | Test Case                                                    | Initial State                                                                 | Exact User Action                                                                                                            | Expected Frontend Result                                                                                                                      | Expected Backend Result                                                                                     | Persistence Evidence                                                                                                        | Pass / Fail Criteria                                          |
| ------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **T1**  | Original first-session informational question                | Clean conversation at `/intelligence/chat` (`owner@kinergy.platform`)         | Submit verbatim: `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`                         | Loading stops; single Spanish response mentioning comfortable sports clothing, clean sneakers, and 10 min early; no error banner              | `NON_SCHEDULING` → `RAGOrchestratorService` → `SUCCESS`                                                     | `ai_conversation_turns.status = COMPLETED`; canonical `ASSISTANT` message (`is_canonical = true`)                           | Response accurate, appears once, polling stops                |
| **T2**  | Original cancellation-policy informational question          | Same or clean conversation                                                    | Submit verbatim: `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`                      | Loading stops; single Spanish response stating at least 24 continuous hours notice; no error banner                                           | `NON_SCHEDULING` → `RAGOrchestratorService` → `SUCCESS`                                                     | `ai_conversation_turns.status = COMPLETED`; canonical `ASSISTANT` message (`is_canonical = true`)                           | Response accurate, appears once, polling stops                |
| **T3**  | Citation verification for T1 & T2                            | Completed T1 & T2 responses                                                   | Inspect/expand `Fuentes verificadas` badges on both answers                                                                  | T1 cites `Servicios de Kinesiología y Readaptación Funcional` (p. 1); T2 cites `Política de Cancelación y Reprogramación de Citas`            | `CitationValidatorService` resolves IDs against `tenant-kinergy-main` chunks                                | `ai_conversation_citations` rows link each assistant `message_id` to real `document_id` & `chunk_id`                        | 100% of displayed citations resolve to real retrieved sources |
| **T4**  | Clear scheduling-intent routing (read-only availability)     | Clean or active conversation                                                  | Submit read-only availability query: `¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?`       | Renders `AVAILABILITY_SLOTS` UI card without mutating any appointment                                                                         | Classifier routes to scheduling LangGraph availability lookup (NOT RAG)                                     | `ai_langgraph_checkpoints` updated for thread; `0` new rows in `appointments` / `ai_scheduling_booking_operations`          | Scheduling path invoked; zero appointment mutations           |
| **T5**  | Ordinary informational question after scheduling interaction | Conversation immediately after T4                                             | Submit informational question: `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?` | Renders grounded RAG answer with citations; no stale scheduling card error                                                                    | Classifier routes to `NON_SCHEDULING` → `RAGOrchestratorService` (does not misroute to scheduling mutation) | `ai_conversation_turns.status = COMPLETED`; canonical `ASSISTANT` message with citations                                    | Clean switch back to RAG; T4 state uncorrupted                |
| **T6**  | Deliberately failed informational turn                       | Isolated local API restarted with controlled failure injection (Section 6)    | Submit informational prompt in a new clean conversation                                                                      | Request enters polling and does not hang indefinitely                                                                                         | Backend fails generation cleanly (`MODEL_NOT_FOUND` / `LLM_PROVIDER_UNAVAILABLE`)                           | `ai_conversation_turns.status = FAILED`; non-canonical `ASSISTANT` attempt (`is_canonical = false`)                         | Turn reaches terminal `FAILED` in PostgreSQL                  |
| **T7**  | Visible browser error for exact failed turn                  | Same browser tab during/after T6                                              | Observe UI after `FAILED` is persisted                                                                                       | Polling stops immediately; safe Spanish error (`"Error al generar la respuesta."`); no raw internal code; no duplicate/empty assistant bubble | `GET /api/v1/ai/conversations/:id` returns `turns[].status = FAILED` (`activeTurnId = null`)                | `GET /messages` omits non-canonical failed attempt; `turns[]` exposes terminal `FAILED`                                     | Exact turn failure visible without infinite polling           |
| **T8**  | Recovery through a new independent turn                      | Restore local API to `qwen3:4b` / `127.0.0.1:11434`; same or new conversation | Submit `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`                                   | Previous failure clears/does not block; new turn completes with grounded response + citations                                                 | New turn executes `RAGOrchestratorService` → `COMPLETED`                                                    | New `ai_conversation_turns` row `COMPLETED`; older `FAILED` turn unaffected                                                 | Clean recovery without stale-turn interference                |
| **T9**  | No unintended appointment mutations                          | Before & after T1–T8                                                          | Query `appointments` and `ai_scheduling_booking_operations`                                                                  | No appointment created, rescheduled, or canceled in UI                                                                                        | No booking mutation tool invoked                                                                            | `appt_1794326167014_b54pvhh` remains `RESCHEDULED` (`version = 2`); `ai_scheduling_booking_operations` unchanged (`0` rows) | Zero unintended appointment mutations                         |
| **T10** | No cross-tenant or authorization violations                  | Authenticated as `owner@kinergy.platform` (`tenant-kinergy-main`)             | Verify unauthenticated/cross-tenant isolation (existing API security checks + tenant-scoped retrieval logs)                  | Only `tenant-kinergy-main` sources visible                                                                                                    | Retrieval & conversation queries filter by `tenantId = 'tenant-kinergy-main'`                               | `ai_semantic_retrieval` logs show `tenantId: "tenant-kinergy-main"`; zero `tenant-alpha` leakage                            | Zero cross-tenant or auth violations                          |

---

## 6. Controlled Failure-Injection Recommendation (For T6 & T7)

- **Recommended Mechanism:** Temporarily restart **only** the isolated local demo API process (`dist/apps/api/src/main.js`) with `AI_CHAT_MODEL="nonexistent-model:latest"` (keeping `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, PostgreSQL, and `AI_LANGGRAPH_ENABLED=true` unchanged).
- **Why this is safe and non-mutating:**
  - PostgreSQL stays 100% online, so `ai_conversation_turns.status = FAILED` and the non-canonical `FAILED` assistant attempt persist cleanly.
  - Knowledge documents, embeddings, checkpoints, and appointments are untouched.
  - `OllamaLLMAdapter` fails deterministically with `ModelNotFoundException` (`MODEL_NOT_FOUND`), triggering the real backend failure-persistence and frontend `getConversation()` `FAILED` polling path.
  - Reversible in < 5 seconds by restarting the local demo API with `AI_CHAT_MODEL="qwen3:4b"` for T8.

---

## 7. Safety and Cleanup Plan

- **Protected Records:** Never create, reschedule, or cancel appointments; never touch `appt_1794326167014_b54pvhh`; never modify `knowledge_documents` or `knowledge_chunks`.
- **Dedicated Conversations:** Execute T1–T8 in dedicated R4.1 test conversations (do not reuse or mutate historical conversations); record their `conversationId`s for optional post-demo cleanup.
- **Configuration Hygiene:** Keep `.env` and `ai.config.ts` untouched (`AI_LANGGRAPH_ENABLED=false` default); apply `AI_LANGGRAPH_ENABLED=true` only to the isolated local API process.

---

## 8. Remaining Blockers and Explicit Prerequisites for R4.1

- **Blockers:** None.
- **Pre-R4.1 Operational Prerequisites:**
  1. Warm `qwen3:4b` and `bge-m3:latest` in local Ollama before T1 to avoid cold-load latency.
  2. Confirm the `:3000` API process (`dist/apps/api/src/main.js`) and `:4200` web process remain up.
  3. Do not begin R4.1 execution until this R4.0 audit is reviewed.
