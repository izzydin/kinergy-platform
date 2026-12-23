# DEMO-04.2.1-R3.2 — Evidence-Based Ollama Adapter Remediation Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R3.2 — Evidence-Based Ollama Adapter Remediation`
**Decision:** **NO REMEDIATION JUSTIFIED — Stopped without modifying application code, tests, or configuration**

---

## 1. Required Decision & Confirmed Root Cause

Per `DEMO-04.2.1-R3.2`:

> _"If R3.1 does not demonstrate an application defect, stop and report that no remediation is justified."_

Based on [DEMO-04-2-1-R3-0-rag-generation-pipeline-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R3-0-rag-generation-pipeline-audit.md) and [DEMO-04-2-1-R3-1-ollama-adapter-diagnostic-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R3-1-ollama-adapter-diagnostic-report.md):

- **No `OllamaLLMAdapter` or `qwen3:4b` RAG generation defect was reproduced.**
- The earlier standalone `/api/generate` observation (~800 `<think>` tokens) occurred because that probe omitted `format: "json"`.
- In actual application execution, `GroundedGenerationService` passes `format: 'json'`, and `OllamaLLMAdapter.generateText()` sends `think: false`, `format: 'json'`, `options.num_predict: 512`, `options.num_ctx: 4096`, and `options.temperature: 0.2`.
- The original DEMO-04.2.1 failure was caused upstream by scheduling routing (`ROUTING_CLASSIFICATION_FAILED` before `RAGOrchestratorService` was invoked) and frontend terminal failure visibility, which were addressed in R1 and R2.

---

## 2. Evidence Supporting the Decision (From R3.1)

Controlled execution of `OllamaLLMAdapter.generateText()` with `qwen3:4b` at `http://127.0.0.1:11434`:

- **Case B** (structured RAG, short context): `1,359 ms`, `finishReason: "stop"`, `completionTokens: 92`, `hasThinkTag: false`, `StructuredOutputValidator`: valid (`grounded: true`, `citedChunkIds: ["S1"]`).
- **Case C** (multi-chunk RAG context, `1,563` prompt tokens): `2,154 ms`, `finishReason: "stop"`, `completionTokens: 185`, `hasThinkTag: false`, `StructuredOutputValidator`: valid (`grounded: true`, `citedChunkIds: ["S1", "S2", "S3"]`).
- **Case D** (original first-session question): `1,013 ms`, `finishReason: "stop"`, `completionTokens: 89`, `hasThinkTag: false`, valid grounded Spanish answer.
- **Case E** (original cancellation-policy question): `896 ms`, `finishReason: "stop"`, `completionTokens: 78`, `hasThinkTag: false`, valid grounded Spanish answer.

All 4 structured RAG cases completed well within `num_predict: 512` and `AI_OLLAMA_REQUEST_TIMEOUT_MS=30000` with zero `<think>` leakage and 100% schema/citation validity.

---

## 3. Files Changed

- **Application / Test / Configuration files modified:** **None.**
- **Documentation created:** `docs/demo/DEMO-04-2-1-R3-2-ollama-generation-remediation-report.md`.

---

## 4. Request Behavior Before and After

- **Before:** `POST /api/generate` with `think: false`, `format: 'json'` (when requested by `GroundedGenerationService`), `options: { temperature: 0.2, num_predict: 512, num_ctx: 4096 }`.
- **After:** Unchanged.

---

## 5. Configuration Impact

- None. `.env`, `apps/api/src/ai/config/ai.config.ts`, `AI_CHAT_MAX_OUTPUT_TOKENS` (default `512`), and `AI_LANGGRAPH_ENABLED=false` remain untouched.

---

## 6. Validation & Existing Regression Test Results

Executed existing deterministic adapter unit tests without modification:

- **Command:** `pnpm nx test api --testFile=ollama-llm.adapter.spec.ts --no-coverage`
- **Result:** `PASS` — `1 passed, 1 total` suite, `12 passed, 12 total` tests (`apps/api/src/ai/adapters/llm/__tests__/ollama-llm.adapter.spec.ts`, `9.815 s`).

_(No new regression tests were added because no code defect or remediation was justified.)_

---

## 7. Remaining Limitations

- R3.1 exercised `OllamaLLMAdapter` and `StructuredOutputValidator` directly rather than the full HTTP `/turns` → `RAGTurnPipelineAdapter` → `bge-m3` retrieval → `RAGOrchestratorService` → browser UI flow. End-to-end verification of Scenarios 1 & 2 remains for R3.3.
