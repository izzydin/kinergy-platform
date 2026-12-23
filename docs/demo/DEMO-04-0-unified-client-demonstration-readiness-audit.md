# DEMO-04.0 — Unified Client Demonstration Readiness Audit

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.0`
- **Audit Mode:** Strictly read-only (no code, test, DB, config, or runtime changes)
- **Executive Decision:** **`READY WITH LIMITATIONS`**

---

## 1. Executive Decision

**`READY WITH LIMITATIONS`**

Kynergy Intelligence's unified conversational experience (Knowledge Center + Grounded RAG with citations + LangGraph Scheduling Clarification + RAG Interruption + Workflow Resumption) is implemented and runtime-verified in the isolated local demo environment (`T4.4.6` `PASS`, `R5.6.2-R4` `PASS`).

**Why `READY WITH LIMITATIONS` rather than `READY`:**

1. Existing demo runbook/guide docs (`DEMO-04-presenter-runbook.md`, `DEMO-04-client-demonstration-guide.md`) should be refreshed to reflect the post-`R6.1` / `R5.6.2-R4` verified prompts and timings.
2. Knowledge Center upload/ingestion UI was verified by component tests and prior milestones (`IMPLEMENTED_NOT_RUNTIME_VERIFIED` in this session's `R5.6.2-R4` run).
3. Local API (`3000`) and Vite frontend (`4200`) are currently stopped after `R5.6.2-R4` cleanup and require controlled pre-demo startup and model warm-up.
4. Local demo evidence (synthetic data, `qwen3:4b`, `bge-m3:latest`, RTX 3060 Ti) does **not** establish production readiness (`AI_LANGGRAPH_ENABLED=false` remains default; `AI-14` remains separate).

---

## 2. Verified Capability Inventory

| Capability                                            | Primary Source Evidence                                                                                                                                           | Status Classification                                                                                                       |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Intelligence Chat UI**                              | `chat-workspace.tsx`, `chat-page.tsx`, `conversation-sidebar.tsx`, `use-generation-lifecycle.ts`                                                                  | `IMPLEMENTED_AND_VERIFIED` (`R5.6.2-R4`)                                                                                    |
| **Knowledge Center & Document Ingestion UI**          | `knowledge-page.tsx`, `document-upload-modal.tsx`, `ingestion-lifecycle-timeline.tsx`, `ai-document.controller.ts`, `ai-ingestion.controller.ts`                  | `IMPLEMENTED_NOT_RUNTIME_VERIFIED` (verified in component specs & prior milestones; not re-exercised in `R5.6.2-R4`)        |
| **Retrieval & Citation Presentation**                 | `ai-rag.controller.ts`, `message-citations.tsx`, `citation-detail-dialog.tsx`, `source-details-drawer.tsx`                                                        | `IMPLEMENTED_AND_VERIFIED` (`R5.6.1`, `R5.6.2-R4` Scenario B)                                                               |
| **Conversation Persistence**                          | `conversation.api.ts`, `ai_conversation_turns`, `ai_conversation_messages`, `ai_conversation_citations`                                                           | `IMPLEMENTED_AND_VERIFIED` (`R5.6.2-R4`)                                                                                    |
| **Scheduling Routing & Extraction**                   | `RAGTurnPipelineAdapter`, `SchedulingRoutingClassifierService`, `SchedulingIntentExtractorService`, `scheduling-extraction.contract.ts`                           | `IMPLEMENTED_AND_VERIFIED` (`T4.4.6`, `R5.6.2-R4`)                                                                          |
| **LangGraph Clarification Workflow**                  | `SchedulingClarificationGraph`, `scheduling-interaction-renderer.tsx`, `PrismaLangGraphCheckpointerAdapter`                                                       | `IMPLEMENTED_AND_VERIFIED` (`R5.6.2-R4` Scenarios A & C)                                                                    |
| **RAG Interruption & Workflow Continuity**            | `SchedulingConversationContinuityService`, `shouldRouteInformationalDuringActiveWorkflow()`                                                                       | `IMPLEMENTED_AND_VERIFIED` (`R5.6.2-R4` Scenarios B & C)                                                                    |
| **Error & Timeout Handling (`30s` Budget + R5.4 UI)** | `SchedulingTurnBudget`, `chat-workspace.tsx` failure alert, `SchedulingOutcomeCard` (`OUTCOME_UNKNOWN`)                                                           | `IMPLEMENTED_AND_VERIFIED` (unit/prior regression + `R5.6.2-R4`)                                                            |
| **Feature Flags & Provider Config**                   | `ai.config.ts` (`langgraphEnabled: false` default), process-scoped env overrides                                                                                  | `BLOCKED_BY_CONFIGURATION` by default (intentional fail-safe; requires process-scoped `AI_LANGGRAPH_ENABLED=true` for demo) |
| **Demo Seed Data & Synthetic Fixtures**               | `tenant-kinergy-main`, `owner@kinergy.platform`, `Therapist Demo`, `Joan Peterson`, `2,247` `knowledge_documents` rows / `6` synthetic KB docs, `28` appointments | `IMPLEMENTED_AND_VERIFIED` (`R5.6.2-R4` preflight & post-run checks)                                                        |

---

## 3. Proposed Demonstration Journey (Non-Mutating)

1. **Section A — Knowledge Management (2–3 min):** Open _Knowledge Center_, show the 6 synthetic documents (`Visión General de Servicios Kynergy`, `Políticas de Membresía del Gimnasio`, `Servicios de Kinesiología y Readaptación Funcional`, `Política de Cancelación y Reprogramación de Citas`, `Guía de Servicios de Nutrición Deportiva`, `Prueba de Seguridad y Defensa ante Inyecciones de Prompt`) and their indexed/approved status. _(Avoid uploading/deleting during live client flow unless using a disposable scratch file.)_
2. **Section B — Grounded Business Questions (3–4 min):**
   - Ask `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?` -> show grounded answer + interactive citation.
   - Ask an out-of-scope medical prescription question -> demonstrate explicit abstention (`Conocimiento insuficiente` / no hallucination).
3. **Section C — Scheduling Assistant (3 min):**
   - Start a fresh conversation and send `Quiero agendar una cita para Joan Peterson el 2026-12-29`.
   - Show intent recognition (`CREATE_APPOINTMENT`), `Joan Peterson` + `2026-12-29` extraction, and `Aclaración de cita` requesting only `assigned professional and appointment time`.
4. **Section D — RAG Interruption (2–3 min):**
   - In the same conversation, send `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`.
   - Show grounded Spanish comparison with `Fuente 1: Visión General de Servicios Kynergy` and zero scheduling cards, proving the active workflow is preserved.
5. **Section E — Workflow Resumption (2–3 min):**
   - Send `Para Joan Peterson con Therapist Demo el 2026-12-29`.
   - Show `Aclaración de cita` retaining `Joan Peterson`, `2026-12-29`, and `Therapist Demo`, narrowing the prompt to only `appointment time`. **Do not confirm or book an appointment.**

---

## 4. Required Local Environment & Dependencies

- **PostgreSQL (`kinergy_dev`):** Docker container `kinergy-demo-postgres` (port `5433`) with `pgvector` and `ai_langgraph_checkpoints`.
- **Ollama (`127.0.0.1:11434`):** `ollama serve` with `qwen3:4b` and `bge-m3:latest` loaded/warmed on GPU (`>= 8 GB VRAM`).
- **API (`127.0.0.1:3000`):** `node dist/apps/api/src/main.js` (health check `GET /api/v1/health`).
- **Frontend (`http://localhost:4200/`):** `pnpm nx serve web`.
- **Potential Failure Points:** Cold-start model load latency (mitigated by warm-up requests before demo), GPU VRAM contention, or stale `dist/` build.

---

## 5. Feature Flag & Configuration Requirements

Process-scoped overrides **only** for the local demo API process (`.env` and `ai.config.ts` remain untouched with `AI_LANGGRAPH_ENABLED=false`):

- `AI_ENABLED=true`
- `AI_LLM_PROVIDER=ollama`
- `AI_EMBEDDING_PROVIDER=ollama`
- `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`
- `AI_CHAT_MODEL=qwen3:4b`
- `AI_EMBEDDING_MODEL=bge-m3:latest`
- `AI_LANGGRAPH_ENABLED=true`
- `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`

---

## 6. Safety & Data-Integrity Controls

- **Non-Mutating Demo Script:** Stop at `NEEDS_CLARIFICATION` (or `AVAILABILITY_SLOTS`) without clicking booking confirmation buttons.
- **Canonical Boundaries:** `assertNoProhibitedFields()` blocks LLM-supplied `tenantId`, `clientId`, `appointmentId`, etc.; `AuthenticationGuard` + `AuthorizationGuard` enforce server-side `tenant-kinergy-main` isolation.
- **Synthetic Data Only:** `owner@kinergy.platform`, `Therapist Demo`, `Joan Peterson`, and synthetic KB fixtures; protected appointment `appt_1794326167014_b54pvhh` must remain untouched.
- **Post-Demo Cleanup:** Stop local demo API/Web daemons after the session; optionally verify `appointments=28` and `ai_scheduling_booking_operations=0`.

---

## 7. Known Limitations & Risks

1. Local RTX 3060 Ti / `qwen3:4b` latency (`~7–18s` per turn) requires pre-warming Ollama before the client joins.
2. `AVAILABILITY_SLOTS` / full booking confirmation are not part of the non-mutating `R5.6.2-R4` path (covered in earlier `R5.6.1` and unit/integration suites).
3. Local development evidence is **not** production readiness (`AI-14` infrastructure, capacity, alerting, and canary gates remain open).

---

## 8. Prioritized Gaps

| Priority   | Gap                                                                                                                                               | Classification           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| **Medium** | `DEMO-04-presenter-runbook.md` and `DEMO-04-client-demonstration-guide.md` need alignment with `R6.1` / `R5.6.2-R4` verified prompts and timings. | Missing demo preparation |
| **Medium** | Local API (`3000`) and Vite (`4200`) must be started and `qwen3:4b`/`bge-m3:latest` warmed prior to the session.                                  | Operational preparation  |
| **Low**    | Knowledge Center UI (`knowledge-page.tsx`) was not re-exercised in `R5.6.2-R4` (covered by component tests).                                      | Demo rehearsal check     |

---

## 9. Recommended Granular Preparation Tasks

1. **DEMO-04.1:** Update `DEMO-04-presenter-runbook.md` and `DEMO-04-client-demonstration-guide.md` with the `R5.6.2-R4` verified prompts, expected clarification text, and explicit non-production disclaimer.
2. **DEMO-04.2 (Pre-Demo Dry Run):** Start `kinergy-demo-postgres`, warm `qwen3:4b` + `bge-m3:latest`, start API (`dist/apps/api/src/main.js` with process-scoped demo env vars) + `pnpm nx serve web`, and verify Knowledge Center page load + `R5.6.2-R4` prompts 30 minutes before the client call.

---

## 10. Proposed Demonstration Acceptance Criteria

1. Knowledge Center displays the 6 synthetic documents as indexed/approved.
2. RAG question returns a grounded Spanish answer with verifiable citation; out-of-scope clinical question abstains safely.
3. Scheduling request establishes `NEEDS_CLARIFICATION` (`Joan Peterson` + `2026-12-29` retained).
4. Interruption RAG question returns grounded citation without corrupting the active workflow.
5. Resumption narrows clarification to `appointment time` within `30,000 ms`, with `appointments=28` and `ai_scheduling_booking_operations=0`.
