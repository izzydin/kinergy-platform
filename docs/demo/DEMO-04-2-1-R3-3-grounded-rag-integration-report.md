# DEMO-04.2.1-R3.3 — Complete Grounded RAG Integration Verification Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R3.3 — Complete Grounded RAG Integration Verification`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`; enabled only in the isolated local demo API process)
**Overall Outcome:** **PASS**

| Scenario / Check                                            | Outcome  |
| ----------------------------------------------------------- | -------- |
| Scenario A — First kinesiology session (API + Live Browser) | **PASS** |
| Scenario B — Cancellation policy (API + Live Browser)       | **PASS** |
| Abstention & Invalid-Output Safeguards                      | **PASS** |

---

## 1. Environment Readiness

- **Prerequisites Accepted:**
  - `DEMO-04.2.1-R1.2`: `ACCEPTED` (`DEMO-04-2-1-R1-2-routing-correction-acceptance-report.md`)
  - `DEMO-04.2.1-R2.3`: `ACCEPTED` (`DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report.md`)
  - `DEMO-04.2.1-R3.0` / `R3.1` / `R3.2`: Audited and verified (no Ollama adapter defect).
- **Database:** `kinergy-demo-postgres` (`127.0.0.1:5433`, DB `kinergy_dev`) healthy (`database.status: "connected"`, `latencyMs: 2`).
- **API & Frontend:** Freshly built `dist/apps/api/src/main.js` running on `127.0.0.1:3000` with process-scoped `AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`. Frontend Vite dev server running on `http://localhost:4200`.
- **`GET /api/v1/ai/health`:** `enabled: true`, `overallStatus: "OPERATIONAL"`, `qwen3:4b` (`isInstalled: true`, `isLoaded: true`), `bge-m3:latest` (`dimensions: 1024`, `isInstalled: true`).

---

## 2. Knowledge-Base Verification (`tenant-kinergy-main`)

Queried `knowledge_documents`, `knowledge_chunks`, and `document_embeddings` in `kinergy_dev` (`WHERE tenant_id = 'tenant-kinergy-main' AND deleted_at IS NULL`):

- Total active, approved documents in `tenant-kinergy-main`: **17** (`lifecycle_status = 'ACTIVE'`, `approval_status = 'APPROVED_FOR_RAG'`).
- All **6 synthetic DEMO documents** are present, active, approved, and 100% indexed with **1024-dimensional** embeddings matching `bge-m3:latest`:
  1. `Visión General de Servicios Kynergy` (`f1808227-0bfa-4b93-8989-fe66abf6c4d4`) — 9 chunks, 9 embeddings (`1024` dim)
  2. `Políticas de Membresía del Gimnasio` (`4a148dd4-15c0-4757-80b1-e2573c0cd58b`) — 6 chunks, 6 embeddings (`1024` dim)
  3. `Servicios de Kinesiología y Readaptación Funcional` (`bbc7588a-a5fc-44d0-855c-30f2ce881240`) — 4 chunks, 4 embeddings (`1024` dim)
  4. `Política de Cancelación y Reprogramación de Citas` (`18fe2936-d9b7-46d8-9ed5-796a4c94e977`) — 6 chunks, 6 embeddings (`1024` dim)
  5. `Guía de Servicios de Nutrición Deportiva` (`f2a7a36f-5c7a-4058-b296-bb5cc71943f4`) — 7 chunks, 7 embeddings (`1024` dim)
  6. `Prueba de Seguridad y Defensa ante Inyecciones de Prompt` (`84e1df5a-b205-48f7-a29a-bcdc4b02f04e`) — 7 chunks, 7 embeddings (`1024` dim)

---

## 3. Retrieval Evidence (Scenarios A & B)

Verified both via direct `POST /api/v1/ai/knowledge/query` and live conversational turns (`tenantId: "tenant-kinergy-main"`, `embeddingModel: "prof_bge-m3_1024_f1afdf3eaa33"`):

- **Scenario A:** `outcome: "SUCCESS"`, `requestedTopK: 5`, `returnedCount: 5`, `totalMatchesFound: 31`, `topSimilarityScore: 0.6843`, `embeddingDurationMs: 61.39`, `vectorSearchDurationMs: 54.24`, `totalDurationMs: 122.17`. Retrieved chunks from `Servicios de Kinesiología y Readaptación Funcional` (`bbc7588a-a5fc-44d0-855c-30f2ce881240`, page `1`, chunk `095180e8-664e-563b-9aeb-69de6a4cd689`) and `Visión General de Servicios Kynergy` (`f1808227-0bfa-4b93-8989-fe66abf6c4d4`, chunk `08ecb5f3-9cbc-5da0-bd29-f3845f9e75c5`).
- **Scenario B:** `outcome: "SUCCESS"`, `requestedTopK: 5`, `returnedCount: 5`, `totalMatchesFound: 24`, `topSimilarityScore: 0.6985`, `embeddingDurationMs: 62.96`, `vectorSearchDurationMs: 35.48`, `totalDurationMs: 106.4`. Retrieved chunks from `Política de Cancelación y Reprogramación de Citas` (`18fe2936-d9b7-46d8-9ed5-796a4c94e977`, chunks `a699f9b1-83e3-5c0c-bedb-c4c5cc8aa719` and `8a977f3d-1f61-571c-812a-983da3c9c33b`).

---

## 4. Actual Generation Execution Evidence (Live Browser + API)

Dedicated browser conversation ID: **`488720fd-ec61-47ef-ad40-b2e84219fecd`** (`http://localhost:4200/intelligence/chat/488720fd-ec61-47ef-ad40-b2e84219fecd`, signed in as `owner@kinergy.platform`).

| Field                     | Scenario A                                                                              | Scenario B                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Turn ID**               | `415b447c-2927-406f-ad43-ca40ab252d08`                                                  | `3a0ecd02-31c7-4192-ad10-1e6383cfb573`                                                  |
| **Correlation ID**        | `c10d0121-5a8c-49e3-a0b3-a93d355b4dc9`                                                  | `9da9fc50-63f9-4d63-b549-e27bf0805f05`                                                  |
| **Routing Result**        | `NON_SCHEDULING` (`hasActiveWorkflow=false`) → RAG                                      | `NON_SCHEDULING` (`hasActiveWorkflow=false`) → RAG                                      |
| **LLM Provider / Model**  | `ollama` / `qwen3:4b`                                                                   | `ollama` / `qwen3:4b`                                                                   |
| **Effective Parameters**  | `temperature: 0.2`, `num_predict: 512`, `num_ctx: 4096`, `format: json`, `think: false` | `temperature: 0.2`, `num_predict: 512`, `num_ctx: 4096`, `format: json`, `think: false` |
| **Generation Duration**   | `3,047 ms` (`totalDurationMs: 3,178 ms`)                                                | `3,643 ms` (`totalDurationMs: 3,763 ms`)                                                |
| **Outcome / Turn Status** | `SUCCESS` / `COMPLETED`                                                                 | `SUCCESS` / `COMPLETED`                                                                 |
| **Assistant Message ID**  | `5c86af00-afff-48b1-9f08-dd947732c86f` (`is_canonical=t`, `status=SUCCESS`)             | `44b83455-06f6-40dd-bcab-c806f660f9c2` (`is_canonical=t`, `status=SUCCESS`)             |

---

## 5. Structured-Output Validation

- Both browser turns passed `StructuredOutputValidator` and `GroundedGenerationService` (`retryCount: 0`, `timeoutStatus: false`, `abstentionStatus: false`, `isGrounded: true`).
- `inputTokenEstimate` / `outputTokenCount`: Scenario A `3,246` / `166`; Scenario B `3,313` / `116`.

---

## 6. Citation Correctness

- **Scenario A (`citationCount: 2`):**
  1. `Servicios de Kinesiología y Readaptación Funcional` (`bbc7588a-a5fc-44d0-855c-30f2ce881240`), **Página 1**, `68% de relevancia`, `Rango #1`.
  2. `Visión General de Servicios Kynergy` (`f1808227-0bfa-4b93-8989-fe66abf6c4d4`), `67% de relevancia`, `Rango #2`.
- **Scenario B (`citationCount: 2`):**
  1. `Política de Cancelación y Reprogramación de Citas` (`18fe2936-d9b7-46d8-9ed5-796a4c94e977`), section `2.2 Cancelación Tardía (Fuera de Plazo)`, `70% de relevancia`, `Rango #1`.
  2. `Política de Cancelación y Reprogramación de Citas` (`18fe2936-d9b7-46d8-9ed5-796a4c94e977`), section `1. Principios de Agendamiento y Reserva de Horas`, `69% de relevancia`, `Rango #2`.
- All 4 citations are persisted in `ai_conversation_citations` and resolve to real retrieved `knowledge_chunks` and `knowledge_documents` in `tenant-kinergy-main`.

---

## 7. Final Answer Evaluation

- **Scenario A Visible Response:**
  > _"Para su primera sesión de kinesiología, debe llevar ropa deportiva cómoda (shorts y polera transpirable) y calzado deportivo. Debe presentarse con 10 minutos de anticipación para el registro en recepción clínica. Los horarios de atención para kinesiología son los lunes a viernes de 08:00 a 20:00 horas y los sábados de 08:30 a 13:30 horas (agendamiento previo obligatorio)."_
  - Grounded in `Servicios de Kinesiología y Readaptación Funcional` (p. 1) and `Visión General de Servicios Kynergy`.
- **Scenario B Visible Response:**
  > _"Para evitar descuentos en la sesión, debe cancelar la cita con al menos 24 horas continuas de anticipación a la hora pactada. Si no cumple con este plazo, se considerará cancelación tardía y se aplicará el descuento correspondiente al 50% del valor de la sesión ordinaria."_
  - Grounded in `Política de Cancelación y Reprogramación de Citas`.

---

## 8. Abstention and Failure-Handling Results

- **Unanswerable Query (`POST /api/v1/ai/knowledge/query`):** Prompt `"¿Cuál es el menú de almuerzo de la cafetería espacial de Kynergy en Júpiter?"` returned `grounded: false`, `outcome: "UNGROUNDED"`, `abstentionReason: "INSUFFICIENT_EVIDENCE"`, `citationCount: 0`, and explicit abstention without fabricating knowledge (`generationDurationMs: 1,849 ms`, `outputTokenCount: 115`).
- **Invalid/Empty/Incomplete JSON & Schema Rejection:** Verified via `pnpm nx test core --testFile=structured-output-validator.service.spec.ts --no-coverage` (`20/20` tests passed, covering `EMPTY_PAYLOAD`, `NO_JSON_OBJECT_FOUND`, `JSON_SYNTAX_ERROR`, `SCHEMA_VALIDATION_ERROR`, and tampering rejection).
- **Adapter & Terminal Failure Visibility:** Verified in R3.2 (`ollama-llm.adapter.spec.ts`: `12/12` passed) and R2.3 (`ACCEPTED` for `FAILED` terminal turn visibility).

---

## 9. Frontend Response and Polling Behavior

- Both scenarios completed cleanly in the browser (`"Respuesta clínica generada con éxito."`), stopped polling, cleared loading state, and returned the `"Enviar mensaje"` button.
- Each assistant response rendered **exactly once** with interactive citation badges (`Fuentes verificadas (2)`) and zero error banners.

---

## 10. Performance Observations

- **Scenario A:** Embedding `61.39 ms`, Vector Search `54.24 ms`, Retrieval Total `122.17 ms`, LLM Generation `3,047 ms`, Total Turn `3,178 ms`, Output Tokens `166`.
- **Scenario B:** Embedding `62.96 ms`, Vector Search `35.48 ms`, Retrieval Total `106.4 ms`, LLM Generation `3,643 ms`, Total Turn `3,763 ms`, Output Tokens `116`.
- **GPU Memory (`nvidia-smi`):** `NVIDIA GeForce RTX 3060 Ti`, `8192 MiB` total, `5421 MiB` used, `2604 MiB` free.
- **Timeouts / Retries:** `0` timeouts, `0` retries (`retryCount: 0`).

---

## 11. Data-Integrity Verification

- Existing appointment `appt_1794326167014_b54pvhh` remains untouched (`status: RESCHEDULED`, `version: 2`, `updated_at: 2026-11-17 20:57:16.018`).
- Knowledge base remains intact (`17` active `APPROVED_FOR_RAG` documents in `tenant-kinergy-main`, zero modified or deleted documents/chunks).
- Test-created conversation record: `488720fd-ec61-47ef-ad40-b2e84219fecd` (dedicated clean demo conversation, safe to archive/delete via standard conversation management if desired).
- `.env` and `ai.config.ts` remain untouched with `AI_LANGGRAPH_ENABLED=false`.

---

## 12. Remaining Defects and Limitations

- **None blocking DEMO-04.2.1.** All completion criteria for R3.3 are satisfied (`PASS`).
- Local verification used the isolated local demo API/Vite processes and synthetic fixtures; production infrastructure remains `NO-GO` pending AI-14 prerequisites.
