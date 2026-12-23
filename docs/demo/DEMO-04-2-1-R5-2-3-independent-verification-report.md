# DEMO-04.2.1-R5.2.3 — Independent Verification Report: Identity Normalization Hardening

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.2.3 — Independent Verification: Identity Normalization Hardening`
**Mode:** Verification-only (zero code, test, configuration, or database changes)
**Explicit Decision:** **`PASS`**
**Recommendation:** **`R5.3` may begin.**

---

## 1. Explicit Decision

**`PASS`** — R5.2.2 completely and safely resolves both R5.2.1 findings: short temporal/prepositional fragments (`para mañana`, etc.) are rejected for both `beneficiary` and `assignedProfessional`, and both normal and `!norm` checkpoint-resume paths in `resolveEntitiesNode()` enforce `SchedulingEntityNormalizerService.isPlausibleNameMention()` before invoking `identityResolver.resolveClient()` or `identityResolver.resolveProfessional()`.

---

## 2. Scope and Verification Methodology

Independently inspected the working tree, Git history (`34a901e0`), normalizer contract, graph resolver entry points, and PostgreSQL/config invariants, and executed all 8 relevant test suites, `scheduling-clarification.graph.spec.ts`, `tsc`, and `lint api`.

---

## 3. Repository and Git Change Audit

- `[Direct source inspection]` + `[Git history evidence]`:
  - `R5.2.2` modified [scheduling-entity-normalizer.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts#L240-L280), [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts#L957-L974), [scheduling-entity-normalizer.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts), and [scheduling-availability-conversation.workflow.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts).
  - `SchedulingEntityNormalizerService.isPlausibleNameMention()` is the single shared validation boundary; no duplicated identity validation exists in graph nodes.

---

## 4. Identity Normalizer Results

- **Invalid values rejected (`[Executed test]`):** `para mañana`, `para hoy`, `el próximo lunes`, `por la tarde`, `con Therapist Demo`, `mañana a las diez`, `disponibilidad`, `cancelar cita`, whitespace-only (`'   '`), `> 5` words (`María de los Ángeles del Carmen`), `> 60` chars, plus `[Direct source inspection]` for `?¿!¡` and `\d{4}-\d{2}-\d{2}` — all normalize to `ABSENT` (`normalizedValue: null`) for both `beneficiary` and `assignedProfessional`.
- **Valid names preserved (`[Executed test]`):** `María José González Pérez`, `María de la Cruz`, `Ana María de los Ángeles`, `Dr. Juan Carlos Soto`, `Jean-Luc Picard`, `Therapist Demo`, `Lic. Ana María O'Connor`, `Joan Peterson` — all normalize to `VALID` for both `beneficiary` and `assignedProfessional`.

---

## 5. False-Positive and False-Negative Review

- `[Direct source inspection]`:
  - Middle-name particles (`de`, `del`, `de la`, `de los`) remain valid because preposition/article rejection uses `^` (start of string only).
  - Optional `SELECT_CANDIDATE` suffix (`(ACTIVE|INACTIVE|PENDING)`) is stripped before length/word checks, so an invalid base name (e.g., `para mañana (ACTIVE)`) is still rejected.
  - **Residual limitations:** (a) Legitimate 6+ word or >60-char names are rejected as `ABSENT` (clarification fallback); (b) a rare surname identical to a Spanish temporal noun (e.g., `Mañana` / `Tarde`) would be rejected, whereas short 2-word non-prepositional non-temporal noise (e.g., `muy bien`) falls back to `resolveClient()` (`NOT_FOUND`). Plausibility checks do not replace backend identity resolution or authorization.

---

## 6. Normalized Execution-Path Verification

- `[Direct source inspection]` + `[Executed test]`: `normalizeNode()` runs before `routeAfterNormalize()` → `resolveEntitiesNode()`. When `norm` exists, `resolveEntitiesNode()` (`L957-974`) reads `norm.*.normalizedValue` only when `status === 'VALID'` and re-checks `this.normalizer.isPlausibleNameMention()`. `ABSENT`, `AMBIGUOUS`, `INVALID`, and `UNSUPPORTED` never fall back to `rawClientQuery` / `rawProfessionalQuery`.

---

## 7. Checkpoint-Resume (`!norm`) Verification

- `[Direct source inspection]`: In the `!norm` branch of `resolveEntitiesNode()` (`L961-974`), both `rawClient` (`state.untrustedExtraction.rawClientQuery`) and `rawProf` (`state.untrustedExtraction.rawProfessionalQuery`) must pass `this.normalizer.isPlausibleNameMention(...)` before reaching `resolveClient()` or `resolveProfessional()`. Restored invalid strings evaluate to `null` and cannot reach either resolver.

---

## 8. `SELECT_CANDIDATE` Continuity Verification

- `[Direct source inspection]` + `[Executed test]`: `r1-2-structured-action-dispatch.integration.spec.ts` and `r2-5-acceptance-matrix.integration.spec.ts` passed (`[Executed test]`); `isPlausibleNameMention()` strips trailing `(ACTIVE|INACTIVE|PENDING)` (`L246`) so legitimate `SELECT_CANDIDATE` labels such as `Joan Peterson (ACTIVE)` remain valid.

---

## 9. Availability Workflow Regression Results

- `[Executed test]` (`scheduling-availability-conversation.workflow.spec.ts` Tests 17 & 18):
  - Polluted `beneficiary` (`¿Qué horarios hay disponibles...` and `para mañana`) leaves `clientRef: null`, resolves valid professional, invokes `check_appointment_availability`, and returns `AVAILABLE` slots (`phase: 'COMPLETED'`).
  - `assignedProfessional = "para mañana"` is blocked before `resolveProfessional()`, leaving `professionalRef: null` and requesting `assignedProfessional` clarification (`NEEDS_CLARIFICATION`).
  - Live `qwen3:4b` + browser execution of `R5.2.2` is `[Not verified]` here and scheduled for `R5.6`.

---

## 10. DI Baseline Investigation and Evidence

- `[Git history evidence]` + `[Direct source inspection]` + `[Executed test]`:
  - `git show 34a901e0:apps/api/src/ai/agent/agent-runtime.module.ts` contains **`0`** matches for `SchedulingModule`.
  - Pre-R5 uncommitted working-tree edits in `agent-runtime.module.ts` added `imports: [SchedulingModule]`, pulling in `PrismaAppointmentRepository` → `PrismaService`.
  - `scheduling-clarification.graph.spec.ts` (`L70-84`) registers `AgentRuntimeModule.register(...)` without `PrismaService`, causing `GRAPH_SPEC_EXIT=1` (`4/4` failed). Conclusively classified as **pre-existing uncommitted test-module DI debt**, unrelated to `R5.2.0` or `R5.2.2`.

---

## 11. Exact Test, Typecheck, and Lint Outcomes

| Command                                                                                                                                                                                                                                                                                                                                       | Result                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `pnpm nx test api --testFile="scheduling-entity-normalizer.service.spec.ts\|scheduling-availability-conversation.workflow.spec.ts\|check-appointment-availability.tool.spec.ts\|r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch" --no-coverage` | **PASS** (`8/8` suites, `96/96` tests, `0` failed, `0` skipped, `39.536 s`, `SUITE_A_EXIT=0`) `[Executed test]` |
| `pnpm nx test api --testFile="scheduling-clarification.graph.spec.ts" --no-coverage`                                                                                                                                                                                                                                                          | **FAIL (Pre-existing DI)** (`1/1` suite, `4/4` failed, `8.817 s`, `GRAPH_SPEC_EXIT=1`) `[Executed test]`        |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                                                                     | **PASS** (`TSC_EXIT=0`) `[Executed test]`                                                                       |
| `pnpm nx lint api`                                                                                                                                                                                                                                                                                                                            | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings) `[Executed test]`                              |

---

## 12. Architectural and Security Invariant Assessment

- `[Direct source inspection]` + `[Executed test]`: DDD/hexagonal boundaries preserved; zero Prisma in graph nodes; tenant isolation, `TrustedGraphExecutionContext`, R5.1 routing precedence, structured-action confirmation, and read-only availability invariants remain intact.

---

## 13. Data Safety and Feature-Flag Status

- `[Runtime verification]` + `[Direct source inspection]`:
  - `.env` and `apps/api/src/ai/config/ai.config.ts:146` keep `AI_LANGGRAPH_ENABLED=false`.
  - `kinergy_dev`: `appointments_count = 28`, `booking_ops_count = 0`, `appt_1794326167014_b54pvhh` untouched (`RESCHEDULED`, `version = 2`).

---

## 14. Remaining Limitations and Risks

- Legitimate 6+ word / >60-char names and temporal-homonym surnames remain bounded (`ABSENT` → clarification).
- Pre-existing `scheduling-clarification.graph.spec.ts` `PrismaService` DI setup remains unpatched.
- Live Ollama + browser execution deferred to `R5.6`.

---

## 15. Explicit Recommendation

**`PASS`** — **`R5.3` (Active Workflow Continuation & Interruption Routing) may begin.**
