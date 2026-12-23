# DEMO-04.2.2-R5.6.2-R6.1-T4.4.2 — Implementation Report: Metadata Status Prompt Semantics & Live Test Ordering

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.2
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Source Audit

- Inspected `scheduling-extraction.prompt.ts`, `scheduling-intent.taxonomy.ts`, `scheduling-extraction.live.integration.spec.ts`, and `scheduling-extraction.contract.spec.ts`.
- Confirmed `SCHEDULING_INTENT_DEFINITIONS` in `scheduling-intent.taxonomy.ts` defines `requiredSignals` and `optionalSignals` for all 5 intents (`CHECK_AVAILABILITY`, `CREATE_APPOINTMENT`, `RESCHEDULE_APPOINTMENT`, `CANCEL_APPOINTMENT`, `UNKNOWN`).
- Confirmed `buildSchedulingExtractionMessages()` had no `metadata.status` instructions, and `scheduling-extraction.live.integration.spec.ts` checked `metadata.status` before `beneficiary` and `requestedDate`.

---

## 2. Exact Prompt Changes & Taxonomy Sourcing

In [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts):

- Imported `SCHEDULING_INTENT_DEFINITIONS` from `../contracts/scheduling-intent.taxonomy`.
- Dynamically formatted `Intent Required & Optional Signals` from `SCHEDULING_INTENTS` + `SCHEDULING_INTENT_DEFINITIONS` (`requiredSignals` / `optionalSignals`), avoiding any duplicated or invented field lists.
- Added `Metadata Status Rules` defining business-information completeness in strict precedence:
  1. `UNSUPPORTED`: `intent === 'UNKNOWN'` or unsupported operation.
  2. `AMBIGUOUS`: `isClear === false` or any relevant entity has status `'AMBIGUOUS'`.
  3. `INCOMPLETE`: one or more `requiredSignals` are `'ABSENT'` or unresolved without ambiguity (missing `optionalSignals` do **not** make an extraction `INCOMPLETE`).
  4. `COMPLETE`: supported intent, no relevant ambiguity, and **every** `requiredSignal` is `'PRESENT'` (never `COMPLETE` merely because JSON extraction finished; never invent values).
  5. `FAILED`: never use `FAILED` for missing business information or an incomplete request.
- Explicitly preserved independence between entity-level statuses and `metadata.status`.

---

## 3. Live Test Assertion Ordering

In [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts):

1. Valid extraction and `schemaVersion === 1`.
2. Prohibited-field absence.
3. `assignedProfessional`, `requestedTime`, and `serviceType` remain `ABSENT` and `null`.
4. `intentClassification.intent === 'CREATE_APPOINTMENT'`.
5. `beneficiary.status === 'PRESENT'` and `rawMention` matches `/joan|peterson/i`.
6. `requestedDate.status === 'PRESENT'` and `normalizedIsoDate === '2026-12-29'` (or `rawMention` includes `'2026-12-29'`).
7. `expect(validated.metadata.status).toBe('INCOMPLETE')`.

---

## 4. Files Modified

| File                                                                                                                                                                  | Purpose                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts)                                 | Sourced `requiredSignals`/`optionalSignals` from `SCHEDULING_INTENT_DEFINITIONS` and added 5-status `Metadata Status Rules` precedence.    |
| [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts) | Reordered assertions so `beneficiary` and `requestedDate` are verified before `metadata.status === 'INCOMPLETE'`.                          |
| [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts)                 | Added assertions verifying all 5 metadata status rules, precedence, and taxonomy-sourced signals in `buildSchedulingExtractionMessages()`. |

---

## 5. Verification Results (Post-Final-Edit; Live Test Not Executed)

- **Focused Jest Suites (`scheduling-extraction.contract.spec|scheduling-extraction.live.integration.spec`):**
  - Command: `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-extraction.live.integration.spec" --no-coverage`
  - **Result:** Exit `0` — `1 passed, 1 skipped` suites (`21 passed, 1 skipped` tests, `0` failed; `scheduling-extraction.live.integration.spec.ts` remained skipped by default).
- **Typecheck (`pnpm typecheck`):** Exited `0` (also typechecked `scheduling-extraction.live.integration.spec.ts`).
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0`.

---

## 6. Untouched Scope & Limitations

- **Untouched:** `scheduling-extraction.contract.ts` semantic validation, retry allowlist/logic, shared deadline/cancellation, `OllamaChatToolLLMAdapter`, LangGraph, scheduling services, DB/migrations, `.env`, API `PID 23208`, frontend `task-716`.
- **Limitations:** Live Ollama execution (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`) was not run in this task and remains pending explicit authorization.

---

## 7. Final Decision

**`IMPLEMENTED`**
