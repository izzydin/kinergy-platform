# DEMO-04.2.1-R3.1 — Ollama Adapter Diagnostic & Controlled Reproduction Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R3.1 — Ollama Adapter Diagnostic & Controlled Reproduction`
**Mode:** Diagnostic-only (no source code, tests, configuration, environment variables, model parameters, or database records modified)
**Status:** Complete — No Ollama adapter generation defect found

---

## Executive Summary

Controlled diagnostics against Kynergy's actual `OllamaLLMAdapter` (`apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts`) and `StructuredOutputValidator` (`packages/core/src/ai/domain/services/structured-output-validator.service.ts`) using `GroundedGenerationService`'s exact prompt builders (`buildRAGSystemPrompt`, `buildRAGUserPrompt`) and local `qwen3:4b` (`http://127.0.0.1:11434`) **reject the hypothesis that Qwen3 `<think>` tokens exhaust the 512-token output budget or break RAG JSON generation**.

Across all four structured RAG cases (Cases B, C, D, E), `OllamaLLMAdapter.generateText()` completed in **896–2,154 ms** with `finishReason: "stop"`, `completionTokens: 78–185`, `hasThinkTag: false`, and `StructuredOutputValidator.validate()` returned `success: true` with `grounded: true` and valid `citedChunkIds`. Both original DEMO-04.2.1 Spanish questions (Cases D and E) produced complete, accurate Spanish answers.

_(Note: Cases D and E were executed via an adapter-level test seam using `buildRAGSystemPrompt`, `buildRAGUserPrompt`, and synthetic `KYN-DOC-DEMO-03` / `KYN-DOC-DEMO-04` excerpts; end-to-end routing and vector retrieval were not exercised in this adapter diagnostic.)_

---

## 1. Environment Baseline

Verified before executing diagnostics (no production or shared services targeted; `appt_1794326167014_b54pvhh` untouched; no appointments created, rescheduled, or canceled):

- **PostgreSQL Demo Container:** `kinergy-demo-postgres` — `Up 3 hours (healthy)`, `0.0.0.0:5433->5432/tcp` (also `kinergy-staging-postgres` on `5434` and `kinergy-postgres` healthy).
- **Ollama Version:** `0.40.16` (CLI and `GET http://127.0.0.1:11434/api/version`).
- **Installed Models (`ollama list`):**
  - `qwen3:4b` (`359d7dd4bcda`, `2.5 GB`)
  - `bge-m3:latest` (`790764642607`, `1.2 GB`)
- **Loaded Model State (`ollama ps`):** `qwen3:4b` loaded (`3.2 GB`, `100% GPU`, `CONTEXT: 4096`, `RUNNER: llamacpp`).
- **GPU & Memory:**
  - GPU: `NVIDIA GeForce RTX 3060 Ti`, `8192 MiB` total (`4666 MiB` used, `3359 MiB` free).
  - System RAM: `15.86 GB` total (`2.74 GB` free physical memory).
- **Effective Non-Secret AI Configuration (`.env` + `DEFAULT_AI_CONFIG`):**
  - `AI_ENABLED=true`
  - `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`
  - `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`
  - `AI_CHAT_MODEL=qwen3:4b`
  - `AI_CHAT_TEMPERATURE=0.2`
  - `AI_CHAT_CONTEXT_WINDOW=4096`
  - `AI_CHAT_MAX_OUTPUT_TOKENS`: unset in `.env` → `DEFAULT_AI_CONFIG.chatMaxTokens = 512`
  - `AI_CHAT_MAX_CONCURRENT_REQUESTS=2`
  - `AI_OLLAMA_REQUEST_TIMEOUT_MS=30000` (`AI_OLLAMA_HEALTH_TIMEOUT_MS=3000`)
  - `AI_LANGGRAPH_ENABLED=false` (unchanged in `.env` and `ai.config.ts`)

---

## 2. Actual Adapter Request Characteristics

Inspected in `apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts` (L290–322, L446–505) and `GroundedGenerationService` (`apps/api/src/ai/services/rag/grounded-generation.service.ts`):

- **Health Check (`adapter.checkHealth()`):** `GET http://127.0.0.1:11434/api/tags` → `{ isHealthy: true, model: "qwen3:4b", latencyMs: 35 }`.
- **Generation Endpoint:** `POST http://127.0.0.1:11434/api/generate`
- **Effective Request Options:**
  - `model: "qwen3:4b"`
  - `stream: false`
  - `think: false`
  - `format: "json"` (passed by `GroundedGenerationService` for Cases B–E; omitted in Case A)
  - `options: { temperature: 0.2, num_predict: 512, num_ctx: 4096 }`
- **Adapter Return Contract:**
  - `text`: extracted from `data.response` (`typeof data.response === 'string' ? data.response : ''`); `data.thinking` is not read and `<think>` tags are not stripped.
  - `finishReason`: `data.done_reason === 'length' ? 'length' : 'stop'`.
  - `promptTokens` / `completionTokens`: mapped from `data.prompt_eval_count` / `data.eval_count`.
  - **Observability limitation:** `OllamaLLMAdapter` does not expose raw HTTP status codes, Ollama internal `total_duration`/`load_duration`, or `data.thinking` on `LLMGenerationResult` (though `finishReason`, `promptTokens`, and `completionTokens` are exposed).

---

## 3. Test Cases and Results

All 5 cases were executed directly against `new OllamaLLMAdapter(...)` using a temporary scratch runner outside the repository:

| Case       | Description                                                       | `format`    | Status | `finishReason` | `isEmpty` | `hasThinkTag` | Text Len | Validation                                                                                     |
| ---------- | ----------------------------------------------------------------- | ----------- | ------ | -------------- | --------- | ------------- | -------: | ---------------------------------------------------------------------------------------------- |
| **Case A** | Simple Spanish generation (no context)                            | _(omitted)_ | `OK`   | `length`       | `false`   | `false`       |    2,276 | N/A (unstructured)                                                                             |
| **Case B** | Structured generation (short context)                             | `'json'`    | `OK`   | `stop`         | `false`   | `false`       |      219 | `StructuredOutputValidator`: `success=true`, `grounded=true`, `citedChunkIds=["S1"]`           |
| **Case C** | RAG-sized context (3 chunks, ~1.5k prompt tokens)                 | `'json'`    | `OK`   | `stop`         | `false`   | `false`       |      570 | `StructuredOutputValidator`: `success=true`, `grounded=true`, `citedChunkIds=["S1","S2","S3"]` |
| **Case D** | Original first-session question (`KYN-DOC-DEMO-03` excerpt)       | `'json'`    | `OK`   | `stop`         | `false`   | `false`       |      284 | `StructuredOutputValidator`: `success=true`, `grounded=true`, `citedChunkIds=["S1"]`           |
| **Case E** | Original cancellation-policy question (`KYN-DOC-DEMO-04` excerpt) | `'json'`    | `OK`   | `stop`         | `false`   | `false`       |      263 | `StructuredOutputValidator`: `success=true`, `grounded=true`, `citedChunkIds=["S1"]`           |

**Answer Previews (Cases D & E):**

- **Case D:** `"Para su primera sesión de kinesiología, debe llevar ropa deportiva cómoda y zapatillas limpias (calzado deportivo). Debe llegar al menos 10 minutos antes de la sesión."`
- **Case E:** `"Debes notificar la cancelación de la cita con al menos 24 horas continuas de anticipación a la hora pactada para evitar el descuento de la sesión."`

---

## 4. Provider Completion Metadata

From `LLMGenerationResult` returned by `OllamaLLMAdapter.generateText()`:

- **Case A:** `finishReason: "length"`, `promptTokens: 31`, `completionTokens: 512` (hit `num_predict: 512` on a verbose free-form Spanish essay, not `<think>` tokens).
- **Case B:** `finishReason: "stop"`, `promptTokens: 1144`, `completionTokens: 92`.
- **Case C:** `finishReason: "stop"`, `promptTokens: 1563`, `completionTokens: 185`.
- **Case D:** `finishReason: "stop"`, `promptTokens: 1161`, `completionTokens: 89`.
- **Case E:** `finishReason: "stop"`, `promptTokens: 1178`, `completionTokens: 78`.

---

## 5. Thinking-Token Observations

- `hasThinkTag` (`/<\s*\/?\s*think\s*>/i.test(res.text)`) was **`false`** across **all 5 cases** (including Case A without `format: 'json'`).
- In structured RAG mode (`format: 'json'`, `think: false`), `qwen3:4b` on Ollama `0.40.16` emitted concise JSON directly (`78–185` completion tokens) with zero `<think>` markers in `res.text`.
- No evidence of output-budget exhaustion by thinking tokens was observed in `OllamaLLMAdapter`.

---

## 6. Structured-Output Parsing Results

`StructuredOutputValidator.validate(res.text)` succeeded (`success: true`, zero schema issues) for every structured case (B, C, D, E):

- All outputs satisfied `StructuredOutputSchema` (`answer`, `grounded: true`, `citedChunkIds`, `abstentionReason: null`, `confidence: "high"`).
- No truncated JSON, empty payloads, or parser rejections occurred.

---

## 7. Performance Measurements

| Case       | End-to-End Adapter Duration | Prompt Tokens | Completion Tokens | Completion Status | Parsing / Validation | Error Category |
| ---------- | --------------------------: | ------------: | ----------------: | ----------------- | -------------------- | -------------- |
| **Case A** |                  `5,024 ms` |            31 |               512 | `length`          | N/A                  | None           |
| **Case B** |                  `1,359 ms` |         1,144 |                92 | `stop`            | Valid JSON + Schema  | None           |
| **Case C** |                  `2,154 ms` |         1,563 |               185 | `stop`            | Valid JSON + Schema  | None           |
| **Case D** |                  `1,013 ms` |         1,161 |                89 | `stop`            | Valid JSON + Schema  | None           |
| **Case E** |                    `896 ms` |         1,178 |                78 | `stop`            | Valid JSON + Schema  | None           |

_(Note: Provider-internal `total_duration` and TTFT are not exposed by `OllamaLLMAdapter` and are not fabricated.)_

---

## 8. Confirmed Root Cause & Hypothesis Evaluation

| Hypothesis                                                                      | Verdict       | Evidence                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Qwen3 thinking tokens exhaust the configured output budget                   | **REJECTED**  | `hasThinkTag=false` in all 5 cases; structured cases B–E used only `78–185` of `512` tokens (`finishReason: "stop"`).                                                                                                                                                  |
| 2. Model returns valid output but application parser rejects it                 | **REJECTED**  | `StructuredOutputValidator.validate()` returned `success: true` on all 4 structured cases.                                                                                                                                                                             |
| 3. Model returns incomplete JSON                                                | **REJECTED**  | All 4 structured cases returned complete, valid JSON (`finishReason: "stop"`).                                                                                                                                                                                         |
| 4. Request times out before completion                                          | **REJECTED**  | All cases finished in `896–5,024 ms` vs `30,000 ms` timeout.                                                                                                                                                                                                           |
| 5. Model responds correctly and the failure lies elsewhere                      | **CONFIRMED** | `OllamaLLMAdapter` + `qwen3:4b` + `StructuredOutputValidator` succeeded on both original questions (Cases D & E). The DEMO-04.2.1 failure occurred upstream in scheduling routing (`ROUTING_CLASSIFICATION_FAILED`) and frontend status polling (resolved in R1 & R2). |
| 6. Standalone diagnostic request differs materially from actual adapter request | **CONFIRMED** | The earlier standalone `/api/generate` probe omitted `format: "json"` and `GroundedGenerationService` prompt wrapping, whereas the actual adapter sends `think: false` and `format: "json"` with `num_ctx: 4096`.                                                      |

---

## 9. Unresolved Hypotheses

- **Multi-turn / very long synthesis ceiling:** While Case C (3 chunks, 1,563 prompt tokens) completed in 185 completion tokens, `AI_CHAT_MAX_OUTPUT_TOKENS` remains `512` by default. Unusually long multi-document answers could theoretically approach `512` tokens (`finishReason: "length"`), though no failure occurred in any realistic demo case.
- **Full end-to-end live API + retrieval verification:** Because this task exercised `OllamaLLMAdapter` directly (not HTTP `/turns` + `bge-m3` retrieval + `RAGOrchestratorService`), live end-to-end RAG verification in the running API/browser remains the natural next verification step once reviewed.

---

## 10. Recommended Minimal Remediation

- **No code or configuration change is required for `OllamaLLMAdapter` or `qwen3:4b`**, as no adapter generation defect was reproduced.
- Proceed to end-to-end verification of Scenarios 1 & 2 (Cases D & E) through the running demo API/frontend with the R1 + R2 fixes active.

---

## 11. Confirmation of Clean Workspace

Confirmed that no application code, tests, `.env`, `ai.config.ts`, model parameters, or database records were modified during this diagnostic. Only this report file was created.
