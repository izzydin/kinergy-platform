# DEMO-04.2.1-R3.0 — Actual RAG Generation Pipeline Audit

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R3.0 — Actual RAG Generation Pipeline Audit`
**Mode:** Read-only architectural and runtime audit (no application code, tests, `.env`, `ai.config.ts`, models, or database records modified)
**Status:** Complete

---

## Executive Summary

This audit traces Kynergy's actual RAG generation pipeline from `RAGTurnPipelineAdapter.executeTurn()` through `RAGOrchestratorService`, `GroundedGenerationService`, `OllamaLLMAdapter`, `StructuredOutputValidator`, and `CitationValidatorService`.

Key findings:

1. **Verified implementation behavior:** `OllamaLLMAdapter.generateText()` calls Ollama `POST /api/generate` (not `/api/chat`) with `stream: false`, `think: false`, `options.temperature: 0.2`, `options.num_ctx: 4096`, `options.num_predict: 512` (default from `DEFAULT_AI_CONFIG.chatMaxTokens`, as `AI_CHAT_MAX_OUTPUT_TOKENS` is not set in `.env`), and `format: 'json'` (supplied by `GroundedGenerationService`).
2. **Runtime observation:** A controlled read-only probe against local Ollama (`http://127.0.0.1:11434/api/generate`) using `OllamaLLMAdapter`'s exact parameters (`model: "qwen3:4b"`, `stream: false`, `think: false`, `format: "json"`, `options: { temperature: 0.2, num_predict: 512, num_ctx: 4096 }`) completed in **883 ms** with `done_reason: "stop"`, `eval_count: 73`, `thinking_len: 0`, and valid JSON output.
3. **Why the earlier standalone probe differed:** The standalone `/api/generate` probe in `DEMO-04.2.1` omitted `format: "json"`, which allowed `qwen3:4b` to emit ~800 tokens of `<think>...</think>` reasoning despite `think: false`. In grammar-constrained `format: "json"` mode used by `GroundedGenerationService`, the model is constrained to emit JSON directly and did not emit `<think>` tokens in the controlled probe.
4. **Remaining hypothesis requiring reproduction:** Although `format: "json"` prevented `<think>` preamble in the single-chunk probe, `num_predict: 512` remains a tight ceiling for multi-chunk Spanish RAG responses. If a response exceeds 512 tokens (`done_reason === 'length'`), truncated JSON fails `StructuredOutputValidator.validate()`, triggers one retry, and falls back to `StructuredGenerationResult.malformed(...)` (a safe Spanish abstention message rather than an empty response).

---

## 1. End-to-End RAG Execution Trace

When `SchedulingRoutingClassifierService` returns `NON_SCHEDULING`, execution proceeds through the following verified stages:

| Stage                      | Component & File                                                                                                              | Input Contract                                                                                                                              | Output / Side Effect                                                                                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Routing                 | `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`)                          | `query`, `authContext`, `conversationHistory`, `signal`, `searchMode`, `topK`, `minSimilarity`, `documentIds`, `requestId`, `correlationId` | Invokes `this.ragOrchestrator.execute(...)`; maps abstention `finishReason`s (`insufficient_context`, `LOW_SIMILARITY`, `CONTEXT_BUDGET_EXCEEDED`, `INSUFFICIENT_EVIDENCE`, `EMPTY_CHUNK_CONTENT`) to `ABSTAINED`, else `SUCCESS`. |
| 2. Orchestration & Timeout | `RAGOrchestratorService.execute()` (`apps/api/src/ai/services/rag/rag-orchestrator.service.ts`)                               | `RAGQueryCommand`                                                                                                                           | Creates `pipelineController` bounded by `overallTimeoutMs = this.config.requestTimeoutMs ?? 30000`. Runs retrieval → context building → grounded generation → citation validation → privacy guard.                                 |
| 3. Context Assembly        | `ContextBuilderService.buildContext()` (`apps/api/src/ai/services/rag/rag-orchestrator.service.ts`)                           | Retrieved chunks, `maxSources: 5`, `maxChunksPerSource: 3`, `filterSuspiciousContent: true`                                                 | Produces `ConstructedContext` with `includedChunks` and `excludedChunks`.                                                                                                                                                          |
| 4. Prompt & Aliasing       | `GroundedGenerationService.generateGroundedAnswer()` (`apps/api/src/ai/services/rag/grounded-generation.service.ts`)          | `query`, `constructedContext`, `conversationHistory`, `signal`                                                                              | Builds `KINERGY_RAG_PROMPT_VERSION` system prompt and `EvidenceAliasRegistry` (`S1..Sn`), wraps untrusted history/context, and calls `this.llmProvider.generateText(...)`.                                                         |
| 5. LLM Inference           | `OllamaLLMAdapter.generateText()` (`apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts`)                                      | `userPrompt`, `{ systemPrompt, temperature: 0.2, maxTokens: 512, format: 'json', signal }`                                                  | Enforces circuit breaker + `chatMaxConcurrent`, POSTs to `${ollamaBaseUrl}/api/generate`, returns `LLMGenerationResult` (`text`, `promptTokens`, `completionTokens`, `finishReason`).                                              |
| 6. Schema Validation       | `StructuredOutputValidator.validate()` (`packages/core/src/ai/domain/services/structured-output-validator.service.ts`)        | `result.text`                                                                                                                               | Sanitizes control chars, strips markdown fences, extracts outermost `{ ... }`, parses JSON, validates `StructuredOutputSchema` via Zod. On failure after retry, returns `StructuredGenerationResult.malformed(...)`.               |
| 7. Citation & Safety       | `CitationValidatorService.validateResponse()` (`apps/api/src/ai/services/rag/citation-validator.service.ts`) + `PrivacyGuard` | `StructuredGenerationResult`, `constructedContext`                                                                                          | Resolves `citedChunkIds` to authoritative `RAGSourceCitation`s, overrides `grounded = false` on abstention phrasing, caps answer at 4,000 chars, strips markdown/HTML exfiltration tags.                                           |

---

## 2. Ollama Adapter Request & Response Contract

Verified in `apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts` (L290–322, L446–505):

- **Endpoint:** `POST ${this.config.ollamaBaseUrl}/api/generate` (does **not** use `/api/chat`).
- **Request Payload:**
  ```json
  {
    "model": "<this.config.llmModel>",
    "prompt": "<userPrompt>",
    "system": "<options.systemPrompt>",
    "stream": false,
    "think": false,
    "options": {
      "temperature": 0.2,
      "num_predict": 512,
      "stop": "<options.stopSequences>",
      "num_ctx": 4096
    },
    "format": "json"
  }
  ```
  `format` is included conditionally when `options?.format` is provided; `GroundedGenerationService` always passes `format: 'json'`.
- **Response Extraction:**
  - `text = typeof data.response === 'string' ? data.response : ''`
  - `OllamaLLMAdapter` does **not** read `data.thinking` and does **not** strip `<think>...</think>` blocks from `data.response`.
  - `finishReason = data.done_reason === 'length' ? 'length' : 'stop'`.
  - Token counts map from `data.prompt_eval_count` and `data.eval_count`.

---

## 3. Configuration Precedence & Effective Local Values

Inspected from `.env`, `apps/api/src/ai/config/ai.config.ts` (`DEFAULT_AI_CONFIG`), and `apps/api/src/ai/ai.module.ts` (`AI_CONFIG_TOKEN` factory):

| Setting                             | `.env` Value             | `DEFAULT_AI_CONFIG`        | Effective Local Value      | Source Precedence                                               |
| ----------------------------------- | ------------------------ | -------------------------- | -------------------------- | --------------------------------------------------------------- |
| `AI_ENABLED`                        | `true`                   | `false`                    | `true`                     | `.env`                                                          |
| `AI_LLM_PROVIDER`                   | `ollama`                 | `'ollama'`                 | `'ollama'`                 | `.env`                                                          |
| `AI_EMBEDDING_PROVIDER`             | `ollama`                 | `'ollama'`                 | `'ollama'`                 | `.env`                                                          |
| `AI_OLLAMA_BASE_URL`                | `http://127.0.0.1:11434` | `'http://127.0.0.1:11434'` | `'http://127.0.0.1:11434'` | `.env`                                                          |
| `AI_CHAT_MODEL`                     | `qwen3:4b`               | `'qwen3:4b'`               | `'qwen3:4b'`               | `AI_CHAT_MODEL ?? AI_LLM_MODEL`                                 |
| `AI_CHAT_TEMPERATURE`               | `0.2`                    | `0.2`                      | `0.2`                      | `.env`                                                          |
| `AI_CHAT_CONTEXT_WINDOW`            | `4096`                   | `4096`                     | `4096`                     | `.env`                                                          |
| `AI_CHAT_MAX_OUTPUT_TOKENS`         | _(unset)_                | `512`                      | `512`                      | `DEFAULT_AI_CONFIG.chatMaxTokens`                               |
| `AI_CHAT_MAX_CONCURRENT_REQUESTS`   | `2`                      | `1`                        | `2`                        | `AI_CHAT_MAX_CONCURRENT_REQUESTS ?? AI_MAX_PARALLEL_GENERATION` |
| `AI_OLLAMA_REQUEST_TIMEOUT_MS`      | _(unset)_                | `30000`                    | `30000`                    | `DEFAULT_AI_CONFIG.requestTimeoutMs`                            |
| `AI_GENERATION_TIMEOUT_MS`          | _(unset)_                | `20000`                    | `20000`                    | `DEFAULT_AI_CONFIG.generationTimeoutMs`                         |
| `AI_GENERATION_MAX_RETRIES`         | _(unset)_                | `1`                        | `1`                        | `DEFAULT_AI_CONFIG.generationMaxRetries`                        |
| `AI_GENERATION_RETRY_BASE_DELAY_MS` | _(unset)_                | `200`                      | `200`                      | `DEFAULT_AI_CONFIG.generationRetryBaseDelayMs`                  |
| `AI_EMBEDDING_MODEL`                | `bge-m3:latest`          | `'bge-m3:latest'`          | `'bge-m3:latest'`          | `.env`                                                          |
| `AI_LANGGRAPH_ENABLED`              | `false`                  | `false`                    | `false`                    | `.env` (must remain `false` in repo defaults)                   |

---

## 4. Output Token Budget & `<think>` Hypothesis Analysis

### Verified Implementation Behavior

- `OllamaLLMAdapter.generateText()` explicitly sends `think: false` and `options.num_predict: 512` (when `chatMaxTokens` is default `512`).
- `GroundedGenerationService` always passes `format: 'json'`.
- `OllamaLLMAdapter` reads only `data.response` and does not strip `<think>` tags if present inside `data.response`.

### Runtime Observation (Controlled Probe)

A read-only probe was executed against `http://127.0.0.1:11434/api/generate` using the exact adapter flags (`model: "qwen3:4b"`, `stream: false`, `think: false`, `format: "json"`, `options: { temperature: 0.2, num_predict: 512, num_ctx: 4096 }`) for the Scenario 1 prompt:

- `elapsed_ms`: `883`
- `done`: `true`, `done_reason`: `"stop"`
- `prompt_eval_count`: `125`, `eval_count`: `73`
- `has_thinking`: `false`, `thinking_len`: `0`
- `response`: Valid 217-character JSON matching `StructuredOutputSchema` (`answer`, `grounded`, `citedChunkIds`, `abstentionReason`, `confidence`).

### Hypothesis Assessment

- **Disproved for simple JSON-constrained calls:** The earlier `DEMO-04.2.1` `/api/generate` observation (~800 `<think>` tokens) occurred because that standalone probe **omitted `format: "json"`**. With `format: "json"`, Ollama's grammar constraint forces output to begin with `{` and suppressed `<think>` preamble in our probe.
- **Remaining hypothesis requiring reproduction:** Under full multi-chunk RAG prompts (`maxSources: 5`, `maxChunksPerSource: 3`, `KINERGY_RAG_PROMPT_VERSION` system prompt, conversation history), if `qwen3:4b` generates a verbose `answer` plus `citedChunkIds` exceeding `num_predict: 512`, `done_reason` becomes `'length'` and the JSON object is cut off before the closing `}`. That causes `StructuredOutputValidator.validate()` to fail (`JSON_SYNTAX_ERROR` / `NO_JSON_OBJECT_FOUND`), triggering a retry and then `StructuredGenerationResult.malformed(...)`.

---

## 5. Structured Output Parsing & Validation

Verified in `packages/core/src/ai/domain/services/structured-output-validator.service.ts` and `structured-generation-result.model.ts`:

1. `StructuredOutputValidator.validate(rawText)` checks non-empty string (`EMPTY_PAYLOAD`).
2. `sanitizeEncoding()` strips ASCII control chars (`0x00–0x08`, `0x0B–0x0C`, `0x0E–0x1F`, `0x7F`), bidirectional overrides, and zero-width chars.
3. `extractJsonCandidate()` strips leading/trailing markdown code fences (` ```json ... ``` `) and slices from the first `{` to the last `}` (`NO_JSON_OBJECT_FOUND` if missing).
4. `JSON.parse()` validates syntax (`JSON_SYNTAX_ERROR` on truncated or malformed JSON).
5. `StructuredOutputSchema.safeParse()` enforces `.strict()` object keys:
   - `answer`: `string` (`1..32768` chars)
   - `grounded`: `boolean`
   - `citedChunkIds`: `string[]` (max `20`, regex `/^[a-zA-Z0-9_\-:.]{1,128}$/`)
   - `abstentionReason`: `string | null | undefined` (max `1024`)
   - `confidence`: `'high' | 'medium' | 'low'` (default `'medium'`)
6. **Fallback on failure:** After `maxRetries` (`1`), `GroundedGenerationService` returns `StructuredGenerationResult.malformed(...)` with:
   - `grounded: false`
   - `abstentionReason: 'MALFORMED_OUTPUT'`
   - `answer`: `'No se pudo generar una respuesta verificada debido a un formato no estructurado en la salida del modelo.'`
   - This is a **non-empty** fallback result, not a silent empty response.

---

## 6. Citation Validation & Abstention Behavior

Verified in `apps/api/src/ai/services/rag/citation-validator.service.ts`:

- Resolves `citedChunkIds` against `includedMap` / `excludedMap` and reconstructs authoritative `RAGSourceCitation.fromEvidenceChunk(evidence)` metadata (ignoring model-supplied titles, pages, or scores).
- Detects explicit abstention phrasing (`ABSTENTION_PATTERNS`), overriding `isGrounded = false`, setting `abstentionReason ??= 'INSUFFICIENT_EVIDENCE'`, and clearing `verifiedCitations` to `[]`.
- Truncates `adjustedAnswer` at `4,000` characters and strips markdown image/HTML `<img src="http...">`/`<script>` exfiltration vectors.

---

## 7. Timeout, Concurrency & Retry Boundaries

- **Pipeline-wide timeout:** `RAGOrchestratorService` enforces `overallTimeoutMs = requestTimeoutMs ?? 30000` (30,000 ms) via `pipelineController`, passed as `signal` to `GroundedGenerationService` and `OllamaLLMAdapter`.
- **Adapter timeout & concurrency:** `OllamaLLMAdapter.executeGenerateText()` checks `this.activeGenerations >= this.config.chatMaxConcurrent` (`2` in `.env`, `1` in `DEFAULT_AI_CONFIG`) and throws `LLMProviderUnavailableException` (`LLM_CAPACITY_SATURATED`) immediately without queuing. It also enforces `this.config.timeoutMs` (`30000` ms) and circuit-breaker checks.
- **Retries:** `GroundedGenerationService` retries transient failures up to `generationMaxRetries = 1` with exponential backoff (`generationRetryBaseDelayMs = 200` ms). Note that `overallTimeoutMs` (30,000 ms) spans embedding + vector search + initial attempt + retry.

---

## 8. Observability & Error Surface

`OllamaLLMAdapter` and `GroundedGenerationService` emit:

- OpenTelemetry span `ai.generation` (`ai.provider: 'ollama'`, `ai.model`, `ai.generation.streaming: false`).
- Structured logs: `ai.generation.started`, `ai.generation.completed`, `ai.generation.failed`, `ai.generation.cancelled`, `ai.provider.unavailable` with `errorCategory` and `errorCode` (`LLM_CAPACITY_SATURATED`, `LLM_PROVIDER_UNAVAILABLE`, `GENERATION_CANCELLED`, etc.).

---

## 9. Likely Failure Points (Ranked)

1. **Confirmed primary cause in DEMO-04.2.1 (Resolved in R1/R2):** `SchedulingRoutingClassifierService` / `SchedulingIntentExtractorService` intercepted informational queries and returned `ROUTING_CLASSIFICATION_FAILED` before `RAGOrchestratorService` was invoked; `use-generation-lifecycle.ts` then failed to surface `FAILED` status.
2. **Conditional risk (Hypothesis requiring full-pipeline reproduction):** `num_predict: 512` truncating long multi-chunk Spanish JSON answers (`done_reason === 'length'`), resulting in `JSON_SYNTAX_ERROR` and `StructuredGenerationResult.malformed(...)` (`MALFORMED_OUTPUT`).
3. **Timeout budget compression under cold model load:** A 30,000 ms `overallTimeoutMs` shared across retrieval, `bge-m3:latest` embedding, and up to two `qwen3:4b` generation attempts (`maxRetries = 1`) can time out if Ollama is cold-loading models or under concurrent load (`chatMaxConcurrent = 2`).

---

## 10. Controlled Diagnostic Experiments (Read-Only / Next Steps)

To verify end-to-end RAG generation without modifying code:

1. Run the two DEMO-04.2.1 Spanish informational prompts through the local demo API (with R1+R2 fixes active) and inspect:
   - `ai_conversation_turns.status` (`COMPLETED` vs `FAILED`)
   - Assistant message `content`, `citations`, and `abstentionReason` (confirming it is neither empty nor `MALFORMED_OUTPUT`)
   - API logs for `ai.generation.completed` duration, `promptTokens`, `completionTokens`, and `finishReason`.
2. If any response returns `MALFORMED_OUTPUT` with `finishReason: 'length'`, capture the exact `completionTokens` (`512`) and `rawText` truncation point before proposing a `AI_CHAT_MAX_OUTPUT_TOKENS` adjustment.

---

## 11. Files Expected to Change If Remediation Is Required

_(No files were modified during this read-only audit.)_

- `apps/api/src/ai/config/ai.config.ts` (and process-scoped demo env): only if reproduction shows `num_predict: 512` (`chatMaxTokens`) or `requestTimeoutMs` (`30000`) is insufficient for grounded multi-chunk Spanish answers.
- `apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts`: only if `<think>` content ever leaks into `data.response` despite `format: 'json'`, or if `done_reason === 'length'` needs explicit structured telemetry/handling before `StructuredOutputValidator`.
