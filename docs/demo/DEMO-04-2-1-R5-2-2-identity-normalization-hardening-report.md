# DEMO-04.2.1-R5.2.2 — Identity Normalization Hardening Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.2.2 — Identity Normalization Hardening`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`)
**Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Explicit Decision

**`IMPLEMENTED`**

---

## 2. Initial Audit Findings

Inspected `scheduling-entity-normalizer.service.ts`, `scheduling-clarification.graph.ts`, `agent-runtime.module.ts`, and `scheduling-clarification.graph.spec.ts` (`[Source-level verification]`):

- **Short non-name gap:** In R5.2.0, `isPlausibleNameMention()` only checked scheduling keywords when `words.length > 2`, so 1–2 word temporal/prepositional fragments (`para mañana`, `para hoy`, `por la tarde`, `disponibilidad`, `cancelar cita`) passed as `VALID` and could reach `identityResolver.resolveClient()` / `resolveProfessional()`.
- **`!norm` checkpoint-resume branch (`resolveEntitiesNode`, `L957-968`):** When `artifacts.normalization` was absent (e.g., checkpoint resume without `normalizeNode`), `resolveEntitiesNode` read `state.untrustedExtraction.rawClientQuery` / `rawProfessionalQuery` directly without re-running `isPlausibleNameMention()`.

---

## 3. Root Cause of Short Non-Name Acceptance

`isPlausibleNameMention()` gated scheduling-keyword rejection behind `words.length > 2` and lacked leading preposition/article checks and standalone temporal/scheduling noun rejection.

---

## 4. Changes to the Normalization Contract

Updated [scheduling-entity-normalizer.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts#L240-L280) (`public isPlausibleNameMention()`):

- Strips optional `SELECT_CANDIDATE` status suffix (`(ACTIVE|INACTIVE|PENDING)`) before checking length/word bounds.
- Rejects empty/whitespace, `> 60` chars, `> 5` words, `?¿!¡`, and ISO dates (`\d{4}-\d{2}-\d{2}`).
- Rejects leading prepositions/articles (`para`, `por`, `con`, `sin`, `sobre`, `hasta`, `desde`, `hacia`, `entre`, `según`, `el`, `la`, `los`, `las`, `un`, `una`, `unos`, `unas`, `al`, `del`, `en`).
- Rejects scheduling/temporal vocabulary (`horarios`, `disponibles`, `disponibilidad`, `agendar`, `reservar`, `reprogramar`, `cancelar`, `cita`, `sesión`, `turno`, `evaluación`, `tratamiento`, `seguimiento`, `mañana`, `hoy`, `ayer`, `próximo/a`, `tarde`, `noche`, `mediodía`, etc.) regardless of word count.
- Preserves particles in the middle of names (`María de la Cruz`, `Ana María de los Ángeles`), hyphens (`Jean-Luc Picard`), apostrophes (`Lic. Ana María O'Connor`), and titles (`Dr. Juan Carlos Soto`).

---

## 5. Checkpoint-Resume Identity-Safety Analysis

Updated `resolveEntitiesNode()` in [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts#L957-L974):

- Both `clientQuery` and `profQuery` (including when `!norm` on checkpoint resume or `SELECT_CANDIDATE`) must now pass `this.normalizer.isPlausibleNameMention(...)` before reaching `identityResolver.resolveClient()` or `identityResolver.resolveProfessional()`.
- `SELECT_CANDIDATE` (`matched.label`, e.g., `"Joan Peterson (ACTIVE)"`) remains valid because status suffixes are stripped before word-count validation.

---

## 6. Before-and-After Examples

| Input                                                                                                                                                                                | Before (R5.2.0)                                             | After (R5.2.2)                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------- |
| `para mañana`, `para hoy`, `el próximo lunes`, `por la tarde`, `con Therapist Demo`, `mañana a las diez`, `disponibilidad`, `cancelar cita`                                          | `VALID` (could reach `resolveClient`/`resolveProfessional`) | `ABSENT` (`normalizedValue: null`, blocked before resolver) |
| `María José González Pérez`, `María de la Cruz`, `Ana María de los Ángeles`, `Dr. Juan Carlos Soto`, `Jean-Luc Picard`, `Therapist Demo`, `Lic. Ana María O'Connor`, `Joan Peterson` | `VALID`                                                     | `VALID`                                                     |

---

## 7. Regression Test Matrix & Actual Results

Added to [scheduling-entity-normalizer.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts) and [scheduling-availability-conversation.workflow.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts) (`[Executed test]`):

- All 8 invalid short values + whitespace-only + 6-word name + >60-char name rejected as `ABSENT` for both `beneficiary` and `assignedProfessional`.
- All 8 valid multi-word/particle/hyphenated/apostrophe/title names preserved as `VALID`.
- Graph Test 18: `beneficiary = "para mañana"` skips client lookup and succeeds with `AVAILABLE` slots; `assignedProfessional = "para mañana"` is blocked before `resolveProfessional()` and clarifies `assignedProfessional`.

---

## 8. Availability Regression Results

`[Executed test]`: Test 17 in `scheduling-availability-conversation.workflow.spec.ts` confirmed polluted-`beneficiary` availability requests skip client lookup, invoke `check_appointment_availability`, and return `AVAILABLE` slots (`phase: 'COMPLETED'`).

---

## 9. Graph Test Baseline Investigation

`[Source-level verification]`:

- Inspected `git log -n 5 -- apps/api/src/ai/agent/agent-runtime.module.ts apps/api/src/ai/agent/__tests__/scheduling-clarification.graph.spec.ts` and `git diff -- apps/api/src/ai/agent/agent-runtime.module.ts`.
- At `HEAD` (`34a901e0`), `AgentRuntimeModule` did **not** import `SchedulingModule`.
- Pre-R5 working-tree edits in `agent-runtime.module.ts` added `imports: [SchedulingModule]`, which pulls in `PrismaAppointmentRepository` → `PrismaService`. Because `scheduling-clarification.graph.spec.ts` (`L70-84`) calls `AgentRuntimeModule.register(...)` without providing `PrismaService`, its DI failure is **confirmed pre-existing relative to R5.2.0 and R5.2.2**.

---

## 10. Exact Validation Commands and Outcomes

| Command                                                                                                                                                                                                                                                                                                                                       | Result                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm nx test api --testFile="scheduling-entity-normalizer.service.spec.ts\|scheduling-availability-conversation.workflow.spec.ts\|check-appointment-availability.tool.spec.ts\|r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch" --no-coverage` | **PASS** (`8/8` suites, `96/96` tests, `0` failed, `0` skipped, `39.536 s`, `TEST_EXIT=0`) |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                                                                     | **PASS** (`TSC_EXIT=0`)                                                                    |
| `pnpm nx lint api`                                                                                                                                                                                                                                                                                                                            | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings)                           |

---

## 11. Architectural and Security Invariant Assessment

- Single validation source of truth (`SchedulingEntityNormalizerService.isPlausibleNameMention()`) reused by `resolveEntitiesNode()`; no Prisma in graph nodes; tenant isolation, authorization, idempotency, `R5.1` precedence, and `AI_LANGGRAPH_ENABLED=false` defaults preserved; `appt_1794326167014_b54pvhh` untouched.

---

## 12. Remaining Limitations

- Legitimate 6+ space-separated word names or >60-char names remain intentionally bounded (`ABSENT` → clarification).
- `scheduling-clarification.graph.spec.ts` remains unpatched for its pre-existing `PrismaService` test-module DI gap.

---

## 13. Recommendation for `R5.2.3`

**Ready for independent verification in `R5.2.3`.** Stopped here without starting `R5.2.3` or `R5.3`.
