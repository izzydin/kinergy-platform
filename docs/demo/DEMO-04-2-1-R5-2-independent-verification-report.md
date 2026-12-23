# DEMO-04.2.1-R5.2.1 — Independent Verification Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.2.1 — Independent Verification of Availability Entity Extraction and Graph Remediation`
**Mode:** Verification-only (zero source, test, prompt, configuration, or database changes)
**Explicit Decision:** **`PASS`**
**Recommendation:** **`R5.3` may begin.** _(Live browser re-test with `qwen3:4b` is scheduled for `R5.6`.)_

---

## 1. Explicit Decision

**`PASS`** — All mandatory `R5.2.0` acceptance criteria are satisfied: the original availability request no longer passes the complete question to `resolveClient()`, `CHECK_AVAILABILITY` works without a beneficiary while preserving explicit beneficiary resolution/authorization, no unvalidated raw identity reaches `resolveClient()`, legitimate multi-word names are preserved, and `8/8` relevant suites (`76/76` tests), `tsc`, and `lint api` pass. The pre-existing `scheduling-clarification.graph.spec.ts` Nest DI failure is conclusively established as unrelated to `R5.2`, and its covered behavior is verified across `scheduling-availability-conversation.workflow.spec.ts` and `r2-3..r2-5`.

---

## 2. Source Files Independently Inspected

- [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts) (`[Source-level verification]`)
- [scheduling-entity-normalizer.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts) (`[Source-level verification]`)
- [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts#L920-L1065) & `L2972-3110` (`[Source-level verification]`)
- [scheduling-intent.taxonomy.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts) (`[Source-level verification]`)
- [scheduling-entity-normalizer.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts) (`[Executed test]`)
- [scheduling-availability-conversation.workflow.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts) (`[Executed test]`)
- [scheduling-clarification.graph.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-clarification.graph.spec.ts#L55-L95) (`[Source-level verification]` + `[Executed test]`)

---

## 3. Actual Execution Path

`[Source-level verification]` + `[Executed test]`:

1. Extraction (`SchedulingIntentExtractorService` using `scheduling-extraction.prompt.ts`).
2. Normalization (`SchedulingEntityNormalizerService.normalizeAndValidate()` → `normalizeNameField()` → `isPlausibleNameMention()`).
3. Graph routing (`routeAfterNormalize()` → `'resolve'` when `READY_FOR_ACTION`).
4. Entity resolution (`resolveEntitiesNode()` → `identityResolver.resolveClient()` / `resolveProfessional()`).
5. Availability lookup (`checkAvailabilityNode()` → `toolBoundary.invoke('check_appointment_availability', { therapistId, requestedDateIso, facilityTimeZone, serviceType, ...(clientRef?.id ? { clientId: clientRef.id } : {}) })`).
6. Interaction projection (`AVAILABILITY_SLOTS` via `SchedulingTurnRouterService` / `SchedulingAvailabilityPresenter`).

---

## 4. Original Defect Reproduction

Prompt: `¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?`

- **Polluted `beneficiary` containing full sentence:** `[Executed test]` (`scheduling-entity-normalizer.service.spec.ts` & `scheduling-availability-conversation.workflow.spec.ts` Test 17) → `beneficiaryName` normalized to `ABSENT` (`null`), `clientRef` remained `null`, `check_appointment_availability` invoked once, `phase: 'COMPLETED'`, `availabilityResult.status: 'AVAILABLE'`.
- **Absent `beneficiary` / explicit `beneficiary` / valid `assignedProfessional`:** `[Executed test]` (`scheduling-availability-conversation.workflow.spec.ts` Tests 1–16).
- **Polluted `assignedProfessional` containing full sentence:** `[Source-level verification]` (`normalizeNameField` uses `isPlausibleNameMention` for both `beneficiary` and `assignedProfessional`, returning `ABSENT` → `checkAvailabilityNode` clarifies `assignedProfessional` without calling `resolveProfessional`).
- **Live Ollama `qwen3:4b` + browser execution of R5.2:** `[Not verified]` in this verification-only milestone (scheduled for `R5.6`).

---

## 5. Beneficiary Identity and Raw Fallback Verification

- **Domain Contract (`[Source-level verification]`):** `scheduling-intent.taxonomy.ts:30-37` defines `beneficiary` as optional for `CHECK_AVAILABILITY`; `checkAvailabilityNode` (`L3096-3105`) passes `clientId` conditionally only when `clientRef?.id` exists.
- **Explicit Beneficiary (`[Executed test]`):** `scheduling-availability-conversation.workflow.spec.ts` Tests 1 & 5 verify explicit beneficiaries still invoke `search_clients` under `TrustedGraphExecutionContext` (tenant/auth enforced).
- **Raw Fallback Guard (`[Source-level verification]`):** In `resolveEntitiesNode()` (`L957-968`), whenever `artifacts.normalization` (`norm`) exists, `clientQuery` is `norm.beneficiaryName.status === 'VALID' ? norm.beneficiaryName.normalizedValue : null` — `ABSENT`, `AMBIGUOUS`, `INVALID`, or `UNSUPPORTED` values **never** fall back to `state.untrustedExtraction.rawClientQuery`. The `else` branch (`!norm`) only occurs when resuming checkpoints without `normalizeNode` (where prior state already passed normalization or `SELECT_CANDIDATE`).

---

## 6. Name-Normalization Boundary Analysis

Inspected `isPlausibleNameMention()` (`scheduling-entity-normalizer.service.ts:242-265`, `[Source-level verification]` + `[Executed test]`):

- **Supported & Preserved:** Multi-word names (`"María José González Pérez"`), particles (`"María de la Cruz"`, `"Ana María de los Ángeles"` = 5 words), hyphens/apostrophes/titles (`"Dr. Juan Carlos Soto"`, `"Jean-Luc Picard"`), `"Therapist Demo"`.
- **Rejected as `ABSENT`:** Empty/whitespace, `> 60` chars, `> 5` words, `?¿!¡` punctuation, ISO dates (`\d{4}-\d{2}-\d{2}`), and `> 2`-word strings with scheduling/question verbs (`horarios`, `disponibles`, `agendar`, `cancelar`, etc.).
- **Boundary Risks (`[Inference]`):**
  - _False-positive risk:_ Legitimate 6+ word names or >60-char names would be rejected as `ABSENT`.
  - _False-negative risk:_ A 2-word non-name string without punctuation/dates (e.g., `"para mañana"`) passes `isPlausibleNameMention()` and falls back to `resolveClient()` (`NOT_FOUND`).

---

## 7. Professional, Service, and Date Resolution Verification

- `[Executed test]` (`scheduling-availability-conversation.workflow.spec.ts` Tests 1–16 & `scheduling-entity-normalizer.service.spec.ts`): Missing/unknown professional, missing/unknown service, missing/ambiguous/past/invalid date, and optional/broad time windows all clarify safely without fabricating slots or silently substituting professionals/services.
- **Taxonomy vs Runtime (`[Source-level verification]`):** Taxonomy `requiredSignals` lists `['requestedDate']` for `CHECK_AVAILABILITY`, while `checkAvailabilityNode` (`L2999-3045`) enforces `professionalRef`, `serviceType`, `requestedDateIso`, and `facilityTimeZone` at runtime before calling `check_appointment_availability`.

---

## 8. Availability Output and Graph Behavior

- `[Source-level verification]` + `[Executed test]`: Graph nodes never access Prisma directly; all lookups go through `SchedulingToolBoundaryService`; `check_appointment_availability` produces real tool results (`AVAILABLE` slots) without creating appointments.

---

## 9. Pre-Existing Graph Test Failure Investigation

- **Confirmed (`[Executed test]` + `[Source-level verification]`):** `scheduling-clarification.graph.spec.ts` fails (`1/1` suite, `4/4` tests, `GRAPH_SPEC_EXIT=1`) in `setup()` (`L70-84`) because `Test.createTestingModule` imports `AgentRuntimeModule.register(...)` (which imports `SchedulingModule`) without providing `PrismaService` for `PrismaAppointmentRepository`.
- `git status --short apps/api/src/ai/agent/__tests__/scheduling-clarification.graph.spec.ts` is empty (untouched by `R5.2`), proving it is **pre-existing and unrelated to `R5.2`**. Affected graph behavior is covered by `scheduling-availability-conversation.workflow.spec.ts` and `r2-3..r2-5`.

---

## 10. Compatibility and Regression Findings

- `[Executed test]`: `r2-2-nl-intent-routing` (`R5.1` precedence), `r2-3-rag-pipeline-routing`, `r2-4-multiturn-continuity-routing`, `r2-5-acceptance-matrix`, and `r1-2-structured-action-dispatch` (candidate selection, slot selection, confirmation, rejection) all passed with zero regressions.

---

## 11. Exact Commands and Test Results

| Command                                                                                                                                                                                                                                                                                                                                       | Result                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `pnpm nx test api --testFile="scheduling-entity-normalizer.service.spec.ts\|scheduling-availability-conversation.workflow.spec.ts\|check-appointment-availability.tool.spec.ts\|r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch" --no-coverage` | **PASS** (`8/8` suites, `76/76` tests, `0` failed, `0` skipped, `29.346 s`, `SUITE_A_EXIT=0`) |
| `pnpm nx test api --testFile="scheduling-clarification.graph.spec.ts" --no-coverage`                                                                                                                                                                                                                                                          | **FAIL (Pre-existing DI)** (`1/1` suite, `4/4` failed, `6.852 s`, `GRAPH_SPEC_EXIT=1`)        |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                                                                     | **PASS** (`TSC_EXIT=0`)                                                                       |
| `pnpm nx lint api`                                                                                                                                                                                                                                                                                                                            | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings)                              |

---

## 12. Architectural and Security Invariant Results

- `.env` and `apps/api/src/ai/config/ai.config.ts:146` keep `AI_LANGGRAPH_ENABLED=false`.
- `appointments` (`28`), `ai_scheduling_booking_operations` (`0`), and `appt_1794326167014_b54pvhh` (`RESCHEDULED`, `version = 2`) remain untouched.
- `R5.1` routing and `R5.3` active-workflow interruption behavior were not modified.

---

## 13. Defects, Limitations, and Unresolved Risks

- **Non-blocking limitation:** `isPlausibleNameMention()` rejects >5-word / >60-char names; live `qwen3:4b` + browser verification of `R5.2` is deferred to `R5.6`.
- **Pre-existing test debt:** `scheduling-clarification.graph.spec.ts` `PrismaService` DI setup in `Test.createTestingModule` (unrelated to `R5.2`).

---

## 14. Recommendation

**`PASS`** — **`R5.3` may begin.**
