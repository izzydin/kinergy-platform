# DEMO-04.2.1 — RAG Empty Response Investigation Report

**Document ID:** `DEMO-04-2-1-rag-empty-response-investigation`  
**Date:** 2026-12-22  
**Investigation Status:** **Root Cause Identified (No Application Code Modified — Awaiting Review Before Remediation)**  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** in `.env` and `ai.config.ts` (Note: the running `:3000` API process had `AI_LANGGRAPH_ENABLED=true` active)  
**Can DEMO-04.2.1 Safely Resume?** **No** — Blocked until the narrowly scoped remediation in Section 8 is reviewed and implemented.

---

## 1. Executive Summary

Both Scenario 1 and Scenario 2 failed with **no visible assistant response and no visible error banner** due to a **two-part failure**:

1. **Backend Routing Failure (`ROUTING_CLASSIFICATION_FAILED`):** Because `AI_LANGGRAPH_ENABLED=true` was active on the `:3000` API process, `RAGTurnPipelineAdapter.executeTurn()` intercepted both informational RAG questions **before** `RAGOrchestratorService` and sent them to `SchedulingRoutingClassifierService` → `SchedulingIntentExtractorService`. Extraction failed after `28.909 s` (Scenario 1) and `24.815 s` (Scenario 2), and neither prompt matched `CLINICAL_INFO_QUESTION_PATTERN` fallback, so the backend persisted `status = 'FAILED'`, `error_code = 'ROUTING_CLASSIFICATION_FAILED'`, and never invoked RAG.
2. **Frontend Invisible-Failure Polling Bug:** `GetMessageHistoryUseCase` (`GET /api/v1/ai/conversations/:id/messages`) calls `listCanonicalHistory()`, which omits `is_canonical = false, status = 'FAILED'` assistant attempts. Meanwhile, `use-generation-lifecycle.ts` (`pollBackendTurnCompletion`) only polls `GET /messages` (not `GET /conversations/:id` turns) waiting for `targetMsg.status === 'FAILED'`. Because `GET /messages` never returns the failed attempt, the browser polled `304 Not Modified` ~94 times, hit its client polling timeout/limit, displayed `"Estado de generación indeterminado. Verificando con el servidor..."`, and showed **no assistant message and no error**.

---

## 2. Reproduction Results (Real Browser + Postgres)

| Field                                   | Scenario 1 (Kinesiology Info)                                                                         | Scenario 2 (Cancellation Policy)                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Prompt**                              | `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`                 | `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`         |
| **`conversationId`**                    | `7cd597bc-c084-4eba-b022-b638aaebe350`                                                                | `1834dc1c-6d31-44b8-8f30-3fd20a23a5d6`                                                           |
| **`clientTurnId`**                      | `f7ecc061-4157-41ab-8239-93db4e72f2f6`                                                                | `ea32f5ce-b32f-4305-9664-cbb5b18d8f94`                                                           |
| **`POST /api/v1/ai/conversations`**     | `HTTP 201` (`turnStatus: PENDING`)                                                                    | `HTTP 201` (`turnStatus: PENDING`)                                                               |
| **`GET /api/v1/ai/conversations/:id`**  | `HTTP 200` (`turn.status: STREAMING`)                                                                 | `HTTP 200` (`turn.status: STREAMING`)                                                            |
| **`GET .../messages` Polling**          | ~94 `HTTP 304` responses over `19.1 s`; returned only `USER` message (`1 mensaje`)                    | ~95 `HTTP 304` responses over `27.1 s`; returned only `USER` message (`1 mensaje`)               |
| **Frontend Final State**                | `"Estado de generación indeterminado. Verificando con el servidor..."`; no assistant bubble, no error | Same (`"Estado de generación indeterminado..."`); no assistant bubble, no error                  |
| **Postgres `ai_conversation_turns`**    | `status = FAILED`, duration **`28.909 s`**                                                            | `status = FAILED`, duration **`24.815 s`**                                                       |
| **Postgres `ai_conversation_messages`** | `ASSISTANT`, `status = FAILED`, `is_canonical = f`, `error_code = ROUTING_CLASSIFICATION_FAILED`      | `ASSISTANT`, `status = FAILED`, `is_canonical = f`, `error_code = ROUTING_CLASSIFICATION_FAILED` |

---

## 3. End-to-End Execution Trace

1. `POST /api/v1/ai/conversations` creates the conversation, `USER` message (`SUCCESS`), `ASSISTANT` placeholder (`is_canonical = false`), and dispatches `AiTurnGenerationWorker` → `ExecuteConversationTurnUseCase`.
2. `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:64-137`) sees `isCanaryEligible === true` (since `AI_LANGGRAPH_ENABLED=true` on `:3000`), calls `inspectActiveWorkflow()`, and calls `schedulingRoutingClassifier.classifyTurn()`.
3. `SchedulingRoutingClassifierService.classifyTurn()` (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts:99-168`) calls `extractor.extract()` (`SchedulingIntentExtractorService`, `MAX_EXTRACTION_ATTEMPTS = 2`).
4. `extractor.extract()` throws after `24.8 s–28.9 s`. In the `catch` block (`lines 124-137`), `CLINICAL_INFO_QUESTION_PATTERN` does **not** match either Scenario 1 or Scenario 2, so `classifyTurn()` returns `errorCode: 'EXTRACTION_TIMEOUT' | 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`.
5. `RAGTurnPipelineAdapter` catches `classification.errorCode` and returns `{ outcome: 'FAILED', content: '', errorCode: 'ROUTING_CLASSIFICATION_FAILED' }` **without ever calling `RAGOrchestratorService`**.
6. `ExecuteConversationTurnUseCase` marks the turn and `ASSISTANT` message `FAILED` (`is_canonical = false`).
7. `GetMessageHistoryUseCase.execute()` (`packages/core/src/ai/application/use-cases/get-message-history.use-case.ts:72`) queries `listCanonicalHistory()`, which excludes `is_canonical = false, status = 'FAILED'` assistant messages.
8. `use-generation-lifecycle.ts` (`lines 266-310`) polls `GET /messages` looking for `targetMsg.status === 'FAILED'`, never receives it, times out, and shows `"Estado de generación indeterminado. Verificando con el servidor..."`.

---

## 4. Ollama Diagnostics

- **Service & Models:** `http://127.0.0.1:11434` reachable; `qwen3:4b` (`2.5 GB`) and `bge-m3:latest` (`1.2 GB`) installed.
- **Embeddings Probe (`/api/embeddings` with `bge-m3:latest`):** Succeeded (`EMB_LEN=1024`).
- **Chat Schema Probe (`/api/chat` with `qwen3:4b`, `think: false`, simple `format` schema):** Succeeded in `491 ms` (`CONTENT={"intent":"CANCEL_APPOINTMENT"}`, `THINKING=""`).
- **Generate Probe (`/api/generate` with `qwen3:4b`, `think: false`, no `format`):** **Important Secondary Finding:** `qwen3:4b` still emitted ~800 tokens of `<think>...</think>` reasoning inside `data.response` before the Spanish answer (`¡Hola! ¿En qué puedo ayudarte?`). When `RAGOrchestratorService` calls `OllamaLLMAdapter.generateText()` with `num_predict: 512` (`AI_CHAT_MAX_OUTPUT_TOKENS=512`), `qwen3:4b` can exhaust the 512-token budget inside `<think>` if `format: 'json'` does not suppress thinking.

---

## 5. Embedding and Retrieval Evidence

- Read-only Postgres verification on `kinergy-demo-postgres` (`127.0.0.1:5433`, `kinergy_dev`):
  - `6/6` synthetic RAG documents for `tenant-kinergy-main` are `ACTIVE` and `APPROVED_FOR_RAG`.
  - `knowledge_chunks` contains `65` chunks for `tenant-kinergy-main`.
  - **Key Finding:** Retrieval was **not** the cause of failure—`RAGOrchestratorService` was never reached because `RAGTurnPipelineAdapter` failed earlier in `SchedulingRoutingClassifierService`.

---

## 6. Generation & Response-Handling Evidence

- `RAGOrchestratorService`, `GroundedGenerationService`, and `CitationValidatorService` were never invoked during either reproduction turn.
- `ExecuteConversationTurnUseCase` persisted the `FAILED` assistant attempt (`error_code = 'ROUTING_CLASSIFICATION_FAILED'`) in `ai_conversation_messages`, but `GetMessageHistoryUseCase` (`listCanonicalHistory`) did not project it to `GET /messages`, and `use-generation-lifecycle.ts` did not inspect `GET /conversations/:id` turn status (`FAILED`).

---

## 7. Root Cause Classification

1. **Primary Root Cause — API Execution / Routing Classification Failure (`ROUTING_CLASSIFICATION_FAILED`):**
   - `SchedulingIntentExtractorService` (`apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`) failed during NL routing classification (`24.8 s–28.9 s`), and `SchedulingRoutingClassifierService` (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts:124-137`) had an overly narrow `CLINICAL_INFO_QUESTION_PATTERN` fallback that failed to classify informational/policy questions (Scenario 1 & Scenario 2) as `NON_SCHEDULING`, blocking RAG completely when `AI_LANGGRAPH_ENABLED=true`.
2. **Secondary Root Cause — Frontend/API Turn-Status Visibility Gap (`use-generation-lifecycle.ts` + `GetMessageHistoryUseCase`):**
   - `use-generation-lifecycle.ts` (`lines 266-310`) polls only `GET /messages`, which omits `is_canonical = false, status = 'FAILED'` assistant attempts, turning a fast or slow backend `FAILED` turn into an indefinite `304` poll ending in `"Estado de generación indeterminado"` with no visible error.

---

## 8. Recommended Narrowly Scoped Remediation Plan (Awaiting Review)

1. **Expand `CLINICAL_INFO_QUESTION_PATTERN` & Informational Policy Fallback (`scheduling-routing-classifier.service.ts`):**
   - Include informational/preparation/policy patterns (e.g., `que debo llevar`, `a que hora debo llegar`, `con cuanta anticipacion`, `primera sesion`, `politica`) and ensure policy questions about cancellation rules (without concrete appointment mutation intent/dates) fall back safely to `NON_SCHEDULING` when `!input.hasActiveWorkflow` and extraction fails/times out.
2. **Surface Terminal `FAILED` Turn Status to Frontend (`use-generation-lifecycle.ts`):**
   - In `pollBackendTurnCompletion`, when `GET /messages` does not yet contain `targetMsg`, also check `conversationApi.getConversation(targetConvId)` (or inspect `turns` matching `turnId`): if `turn.status === 'FAILED'`, stop polling immediately and surface a clear, retryable error state instead of looping `304` until client timeout.
3. **Verify `qwen3:4b` `num_predict` / `<think>` behavior on RAG `/api/generate` (`OllamaLLMAdapter`):**
   - Once RAG is reached, verify Scenario 1 and Scenario 2 return complete JSON within `AI_CHAT_MAX_OUTPUT_TOKENS` (`512`) and `20s–30s` timeouts.

---

## 9. Regression Tests Required

1. Unit tests in `scheduling-routing-classifier.service.spec.ts` covering Scenario 1 and Scenario 2 prompts (both normal extraction and extractor timeout fallback → `NON_SCHEDULING`).
2. Frontend unit test in `use-generation-lifecycle.spec.ts` verifying that when `GET /messages` omits a `FAILED` non-canonical assistant message and `getConversation()` reports `turn.status === 'FAILED'`, polling stops immediately and surfaces an error.
3. Live browser E2E re-test of Scenario 1 and Scenario 2 verifying grounded answers and interactive citations.

---

## 10. Readiness to Resume DEMO-04.2.1

**No** — DEMO-04.2.1 cannot safely resume until the remediation plan in Section 8 is reviewed, implemented, and verified.
