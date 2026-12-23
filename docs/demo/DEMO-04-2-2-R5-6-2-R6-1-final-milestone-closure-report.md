# DEMO-04.2.2-R5.6.2-R6.1 — Final Milestone Closure Report

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1 — Scheduling Extraction Pipeline`
- **Mode:** Documentation-only closure (no code, test, config, DB, or runtime changes)
- **Final Decision:** **`CLOSED WITH LIMITATIONS`**

---

## 1. Executive Summary and Final Decision

**`CLOSED WITH LIMITATIONS`**

The `DEMO-04.2.2-R5.6.2-R6.1` milestone successfully resolved the `qwen3:4b` scheduling intent-extraction failures (`EXTRACTION_SCHEMA_VALIDATION_FAILED` and `EXTRACTION_TIMEOUT`) that blocked `R5.6.2-R4` and established a deterministic, fail-closed, taxonomy-driven extraction pipeline bounded by the shared `30,000 ms` `SchedulingTurnBudget`.

- **Live Spanish Extraction (`T4.4.6`):** Passed all `9/9` criteria on Attempt 1 (`10,035 ms`) against local `ollama` (`qwen3:4b`), deriving authoritative `metadata.status = 'INCOMPLETE'`.
- **Integrated Browser Regression (`R5.6.2-R4`):** Passed all 3 scenarios (`conversationId: a79c55c3-c8ad-4207-9e41-2f03c4d599ec`): Scenario A (`16,085.72 ms`), Scenario B RAG interruption (`18,012.57 ms`, `hasActiveWorkflow=true`, `1` grounded citation), and Scenario C workflow resumption (`6,908.18 ms`, `CONTINUED_ACTIVE_WORKFLOW`, narrowed to `appointment time`) with zero mutations (`appointments=28`, `ai_scheduling_booking_operations=0`).

The decision is **`CLOSED WITH LIMITATIONS`** rather than `CLOSED` because: (a) direct isolated live verification (`T4.4.6`) covered `CREATE_APPOINTMENT` only, (b) `metadata.missingFields`/`ambiguousFields` remain advisory, and (c) local demo verification does not constitute production readiness (`AI-14` remains separate and `AI_LANGGRAPH_ENABLED=false` remains the repository default).

---

## 2. Milestone Scope and Objectives

- Align Ollama JSON Schema `format` output with authoritative Zod validation without adding runtime dependencies.
- Separate prohibited-field security rejection, conservative field-specific normalization, semantic consistency validation, and completion-state enforcement.
- Eliminate blind tool-call retry instructions and surface PII-safe structured diagnostics.
- Enforce taxonomy-driven deterministic derivation of `metadata.status`.
- Re-verify end-to-end RAG/scheduling coexistence and workflow continuity in `R5.6.2-R4`.

---

## 3. Completed Task Inventory

| Task                                | Scope                                                                                                                | Outcome / Report                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R5.6.2-R5 / R6 / R6.1**           | Diagnostic audit & corrected remediation design                                                                      | [R5 Diagnostic](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R5-scheduling-extraction-diagnostic-report.md), [R6 Design](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-scheduling-extraction-remediation-design.md), [R6.1 Corrections](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-scheduling-extraction-design-corrections.md)                                                                                                                                                   |
| **T1**                              | `ProhibitedExtractionFieldException`, field-specific normalizer, semantic validator                                  | `IMPLEMENTED` — [T1 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T1-implementation-report.md)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T2**                              | JSON Schema `minLength: 1`/pattern hints, JSON-mode prompt, 9-dimension parity suite                                 | `IMPLEMENTED` — [T2 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T2-implementation-report.md)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T3**                              | Prohibited-field bypass, explicit retry eligibility, JSON-mode feedback, PII-safe diagnostics                        | `IMPLEMENTED` — [T3 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T3-implementation-report.md)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T4 / T4 Audit**                   | `doneReason` / `'unknown'` metadata mapping & opt-in Spanish live test; audit caught missing extractor guard         | `IMPLEMENTED` -> Audit `BLOCKED` — [T4 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-implementation-report.md), [T4 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-verification-audit.md)                                                                                                                                                                                                                                                                                           |
| **T4.1 / T4.1 Audit**               | Completion-state enforcement (`length`, `unknown`, `cancelled`) + valid-JSON tests                                   | `IMPLEMENTED` -> `ACCEPTED` — [T4.1 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-1-implementation-report.md), [T4.1 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-1-verification-audit.md)                                                                                                                                                                                                                                                                                        |
| **T4.2 / T4.3 / T4.3.1 / T4.3.1-V** | Entity status prompt rules, `SemanticExtractionValidationException`, `ABSENT` ordering fix & verification            | `IMPLEMENTED` -> `ACCEPTED` — [T4.2 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-2-semantic-contradiction-audit.md), [T4.3 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-3-implementation-report.md), [T4.3.1 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-3-1-implementation-report.md), [T4.3.1-V Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-3-1-V-verification-report.md)                           |
| **T4.4.1–T4.4.5**                   | Metadata status semantics audit, prompt rules, `deriveSchedulingExtractionMetadataStatus()` (`3` suites, `80` tests) | `IMPLEMENTED` — [T4.4.1 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-4-1-metadata-status-audit.md), [T4.4.2 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-4-2-implementation-report.md), [T4.4.4 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-4-4-metadata-status-root-cause-audit.md), [T4.4.5 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-4-5-deterministic-metadata-status-implementation-report.md) |
| **T4.4.6**                          | Opt-in live Spanish extraction verification (`qwen3:4b`, `10,035 ms`, `1` attempt)                                   | `PASS` (`9/9`) — [T4.4.6 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-4-6-live-spanish-deterministic-status-report.md)                                                                                                                                                                                                                                                                                                                                                                                               |
| **T4.5.0**                          | Pre-browser extraction pipeline readiness audit                                                                      | `READY WITH LIMITATIONS` — [T4.5.0 Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-5-0-extraction-pipeline-readiness-audit.md)                                                                                                                                                                                                                                                                                                                                                                                           |
| **R5.6.2-R4**                       | Full integrated browser regression (Scenarios A, B, C) & DB integrity verification                                   | `PASS` — [R5.6.2-R4 Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R4-integrated-browser-regression-report.md)                                                                                                                                                                                                                                                                                                                                                                                                                 |

---

## 4. Final Extraction Architecture and Execution Path

1. `OllamaChatToolLLMAdapter.generateChatWithTools()` clamps timeout to `Math.min(20_000, remainingMs)`, forwards `AbortSignal`, sends `payload['format'] = SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` (`think: false`, `stream: false`), and maps `done_reason`/`done` in `normalizeResponse()`.
2. `SchedulingIntentExtractorService.extract()` enforces pre-attempt `signal.aborted` and `remainingMs <= 0` (`30,000 ms` `SchedulingTurnBudget`), calls `assertAcceptableCompletionState()` (`'length'` -> retryable `EXTRACTION_MALFORMED_OUTPUT`; `'unknown'`/`'cancelled'` -> non-retryable fail-closed), parses JSON in `parseStructuredCandidate()`, and calls `validateSchedulingExtractionResult()`.
3. `validateSchedulingExtractionResult()` executes strictly in order:
   `assertNoProhibitedFields(raw)` -> `normalizeSchedulingExtractionCandidate(raw)` -> `assertNoProhibitedFields(normalized)` -> `schedulingExtractionResultSchema.parse()` -> `validateSchedulingExtractionSemantics()` -> `deriveSchedulingExtractionMetadataStatus()`.

---

## 5. Contract and Taxonomy Design

- **Single Source of Truth:** `SCHEDULING_INTENT_DEFINITIONS` (`scheduling-intent.taxonomy.ts`) supplies `requiredSignals` and `optionalSignals` to both `buildSchedulingExtractionMessages()` and `deriveSchedulingExtractionMetadataStatus()`.
- **Authoritative Status Precedence:** `UNKNOWN` -> `'UNSUPPORTED'`; `!isClear` or any relevant entity `'AMBIGUOUS'` -> `'AMBIGUOUS'`; any `requiredSignal` not `'PRESENT'` -> `'INCOMPLETE'`; otherwise -> `'COMPLETE'`.
- **Workflow Readiness Separation:** `metadata.status = 'COMPLETE'` indicates only that extracted business signals are present in the utterance—it never authorizes or proves an appointment is ready to book. `SchedulingClarificationGraph` independently normalizes values, resolves tenant-scoped client/professional identities, checks availability, and requires explicit confirmation.

---

## 6. Validation, Retry, and Deadline Behavior

- **Bounded Retry (`MAX_EXTRACTION_ATTEMPTS = 2`):** Retries only `EXTRACTION_MALFORMED_OUTPUT` (JSON parse, empty content, `finishReason: 'length'`), `ZodSchemaValidationInternalError`, and sole `SemanticExtractionValidationException('ABSENT_WITH_NON_NULL_RAW_VALUE')`.
- **Non-Retryable (`1` attempt):** `ProhibitedExtractionFieldException`, combined `ABSENT` or other semantic contradictions, `'unknown'`/`'cancelled'` completion, timeouts, caller cancellation, provider unavailability.
- **Shared Deadline:** `RAGTurnPipelineAdapter` creates one `30,000 ms` `SchedulingTurnBudget`; `remainingMs` and `deadlineSignal` propagate across all attempts without resetting.

---

## 7. Consumer Integration

- `SchedulingRoutingClassifierService.mapExtractionToRouting()` uses `if (!isClear && extraction.metadata.status === 'AMBIGUOUS')`, which aligns deterministically with `deriveSchedulingExtractionMetadataStatus()`.
- `SchedulingClarificationGraph` consumes `preExtractedOutcome` (or invokes `extractor.extract()`), ignores `metadata.status`, and determines `NEEDS_CLARIFICATION` / `READY_FOR_ACTION` via `SchedulingEntityNormalizerService` and entity resolution.

---

## 8. Security and Observability

- `assertNoProhibitedFields()` rejects `actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, and `appointmentId` before and after normalization without stripping them.
- `logAttemptFailure()` and corrective retry prompts emit only `errorCode`, `retryReason`, `semanticPath`/`semanticCode`, `prohibitedField`/`prohibitedPath` (no values), capped sanitized Zod `path:code` pairs (max 5), `attemptDurationMs`, `remainingBudgetMs`, `finishReason`, `doneReason`, and token counts—never raw prompts, names, or model JSON.

---

## 9. Consolidated Verification Evidence

_(All evidence below was executed in its respective milestone task and not re-executed during this documentation-only closure.)_

| Evidence Type                | Scope & Result                                                                                                                                                                                             | Source              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| **Unit tests**               | `scheduling-extraction.contract.spec.ts`, `scheduling-intent-extractor.service.spec.ts` (`41/41` in T4.3.1-V); plus `r2-2-nl-intent-routing.spec.ts` (`3` suites, `80/80` in T4.4.5)                       | T4.3.1-V / T4.4.5   |
| **Adapter tests**            | `ollama-chat-tool-llm.adapter.spec.ts` (`finishReason: 'length'` / `'unknown'` / missing metadata / timeout clamping; `3` suites `45` passed + `1` opt-in skipped in T4.1-V)                               | T4.1-V              |
| **Mocked integration tests** | `r2-3-rag-pipeline-routing.integration.spec.ts`, `scheduling-extraction-failure-recovery.spec.ts`, `scheduling-turn-budget.spec.ts` (from prior R5.6.2-R2/R3 milestones)                                   | Prior R2/R3 reports |
| **Live model test**          | `T4.4.6`: `scheduling-extraction.live.integration.spec.ts` (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`) passed `9/9` (`10,035 ms`, `attempts=1`, `qwen3:4b`, `status=INCOMPLETE`)                           | T4.4.6              |
| **Source audit**             | `T4.5.0`: End-to-end execution path and consumer inventory verified (`READY WITH LIMITATIONS`)                                                                                                             | T4.5.0              |
| **Browser regression**       | `R5.6.2-R4`: Scenarios A (`16,085.72 ms`), B (`18,012.57 ms`, RAG `hasActiveWorkflow=true`, `1` citation), C (`6,908.18 ms`, `CONTINUED_ACTIVE_WORKFLOW`) all `COMPLETED` (`PASS`)                         | R5.6.2-R4           |
| **Database integrity**       | `appointments=28` (`0`), `ai_scheduling_booking_operations=0` (`0`), `knowledge_documents=2247` (`0`), `ai_langgraph_checkpoints=55->65` (`+10` for `a79c55c3...`), `appt_1794326167014_b54pvhh` unchanged | R5.6.2-R4           |
| **Static checks**            | `pnpm typecheck` (`0`), `pnpm nx lint api` (`0` errors), `pnpm nx build api` (`0`) in T4.4.5                                                                                                               | T4.4.5              |

---

## 10. Database Integrity and Runtime Safety

- All `R5.6.2-R4` browser scenarios were strictly non-mutating.
- Processes started for `R5.6.2-R4` (`task-2349` API and `task-2350` Vite frontend) were stopped after Phase 4 verification. `.env` and `ai.config.ts` (`AI_LANGGRAPH_ENABLED=false` default) remain untouched.

---

## 11. Known Limitations and Residual Risks

1. **Single-Intent Direct Live Probe (`T4.4.6`):** Only `CREATE_APPOINTMENT` (`Quiero agendar una cita para Joan Peterson el 2026-12-29`) was directly live-verified against `qwen3:4b` in `T4.4.6`.
2. **Aggregate Checkpoint Counts (`R5.6.2-R4`):** Database integrity was captured as pre/post run totals (`55 -> 65`, `+10` rows for `a79c55c3...`), rather than independent per-scenario DB snapshots.
3. **Advisory Sub-Fields:** `metadata.missingFields`, `metadata.ambiguousFields`, `metadata.unrecognizedValues`, and `metadata.sourceEvidence` remain model-populated advisory fields (not used for graph clarification).
4. **Local Demo vs. Production:** Local RTX 3060 Ti / `qwen3:4b` evidence does not establish production capacity, hosting, or SLO readiness.

---

## 12. Final Acceptance Criteria

- [x] Truncated, unknown, and cancelled completion states rejected fail-closed (`T4.1`).
- [x] Status-aware semantic validation and `ABSENT` ordering enforced (`T4.3`, `T4.3.1`).
- [x] Authoritative taxonomy-driven `metadata.status` derivation implemented (`T4.4.5`).
- [x] Live Spanish extraction (`T4.4.6`) passed `9/9` criteria within `30,000 ms`.
- [x] Integrated browser coexistence and continuity (`R5.6.2-R4`) passed Scenarios A, B, and C with zero unintended mutations.

---

## 13. Explicit Production-Readiness Boundary

Closing `DEMO-04.2.2-R5.6.2-R6.1` **does not** authorize production enablement of `AI_LANGGRAPH_ENABLED=true`. Production rollout remains governed by `AI-14` prerequisites (production infrastructure, capacity benchmarking, migration rehearsal, Prometheus alerting/dashboards, canary isolation, live canary observation, and rollback rehearsal).

---

## 14. Recommended Next Milestone

- Proceed with **`DEMO-04` unified client demonstration** in the isolated local demo environment, or resume **`AI-14` production-readiness prerequisites** per client infrastructure approval.
