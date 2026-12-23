# DEMO-04.2.1-R2.3 — Terminal Turn Failure Visibility Acceptance Report

**Document ID:** `DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in `.env` and `ai.config.ts`)  
**Final Acceptance Decision:** **`ACCEPTED`**

---

## 1. Verification Scope

Independent verification of R2 remediation ([DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md), [DEMO-04-2-1-R2-1-backend-status-projection-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-1-backend-status-projection-report.md), [DEMO-04-2-1-R2-2-frontend-failure-visibility-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-2-frontend-failure-visibility-report.md)) across backend status projection, frontend polling lifecycle, turn correlation, `OUTCOME_UNKNOWN` safeguards, automated tests, and live browser execution.

---

## 2. Backend Projection Results

Verified via `GetConversationUseCase` (`GET /api/v1/ai/conversations/:id`) and `conversation-and-message-workflows.use-cases.spec.ts`:

- `PENDING`, `STREAMING`, `COMPLETED`, and `FAILED` are projected accurately from PostgreSQL.
- `FAILED` remains observable in `turns[]` even when the assistant attempt is non-canonical (`isCanonical = false`) and omitted from `GET /messages`.
- `activeTurnId` is `null` once all turns are terminal; persisted terminal states are not projected as `STREAMING`.
- `TrustedAi` (`tenantId`, `actorId`) and `ConversationNotFoundError` reject unauthorized and cross-tenant access; internal exception details are not exposed on `TurnSummaryDto`.

---

## 3. Frontend Lifecycle Results

Verified via `use-generation-lifecycle.ts`, `generation-lifecycle.spec.tsx`, and live browser testing:

- Polls `conversationApi.getConversation(targetConvId, { signal })` at `750 ms` intervals (bounded by `35_000 ms`).
- Continues polling on `PENDING` and `STREAMING`.
- Stops polling on `COMPLETED`, fetches `getMessageHistory()`, and renders the assistant response once.
- Stops polling immediately on `FAILED` without relying on `GET /messages`, clears indeterminate loading state, and displays a safe Spanish error without exposing `ROUTING_CLASSIFICATION_FAILED`.

---

## 4. Exact Turn-Correlation Results

Verified in `generation-lifecycle.spec.tsx`:

- Matches strictly by `convDetail.turns.find((t) => t.id === turnId)` and checks `signal.aborted || activeTurnIdRef.current !== turnId`.
- An older `FAILED` or `COMPLETED` turn in the same conversation cannot terminate or resolve a newer active turn.
- Unmount / conversation switch aborts the `AbortController` and prevents stale async state updates.

---

## 5. HTTP 304 Behavior

- Browser `fetch` serves cached `200` JSON bodies transparently on `304 Not Modified`; polling `getConversation()` evaluates `targetTurn.status` rather than treating unchanged `GET /messages` history as active generation.

---

## 6. `OUTCOME_UNKNOWN` Safeguards

Verified in `use-generation-lifecycle.ts`, `generation-lifecycle.spec.tsx`, and `scheduling-resilience-accessibility.spec.tsx`:

- Client timeout (`TimeoutError`) and network interruptions (`isUnknownOutcome = true`) remain distinct from `FAILED` (`status: 'unknown'`, `dispatch({ type: 'MARK_UNKNOWN', error })`).
- No automatic blind retry is performed on uncertain mutations.

---

## 7. Browser Verification Evidence (`http://localhost:4200/intelligence/chat`)

1. **Scenario A (Normal Completion):**
   - Prompt: `"¿Qué es una contractura muscular?"` (`conversationId: 061cdebc-5d02-414e-bdc6-d724e3c7ca5c`).
   - `GET /api/v1/ai/conversations/061cdebc-...` returned `turn.status: COMPLETED` (`turnIndex: 1`, `activeTurnId: null`, `messageCounter: 2`).
   - Assistant response rendered once (`"2 mensajes"`, status `"Respuesta clínica generada con éxito."`) and polling stopped.
2. **Scenario B & C (Terminal Failure with Non-Canonical Attempt against pre-R1.1 `:3000` server):**
   - Prompt: `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"` (`conversationId: 2d84dfb8-36d4-4d70-855e-2dbd4eaec171`).
   - `GET /api/v1/ai/conversations/2d84dfb8-...` returned `turn.status: FAILED` (`turnIndex: 1`, `activeTurnId: null`, `messageCounter: 2`).
   - Polling stopped immediately upon `FAILED`, UI showed `"Error al generar la respuesta."`, no raw `ROUTING_CLASSIFICATION_FAILED` code appeared, and no duplicate assistant message rendered (`"1 mensaje"` in feed).
3. **Scenario D (`OUTCOME_UNKNOWN`):** Verified via `generation-lifecycle.spec.tsx` and `scheduling-resilience-accessibility.spec.tsx` without mutating real appointments.

---

## 8. Automated Test Results

- `pnpm nx test web --testFile="generation-lifecycle|conversation-and-streaming|recovery-and-reconciliation|conversation-contracts|scheduling-resilience"`: **`6/6` suites passed (`75/75` tests, `0` failed, `0` skipped)** in `5.458 s`.
- `pnpm nx test core --testFile="conversation-and-message-workflows.use-cases"`: **`1/1` suite passed (`24/24` tests, `0` failed, `0` skipped)** in `1.929 s`.
- Previously observed post-R2.2-edit checks: `pnpm nx lint web` (`0` errors), `pnpm nx build web` (`built in 11.10s`), `pnpm tsc --noEmit -p tsconfig.base.json` (`0` errors), and `pnpm nx test api --testFile="ai-conversation.controller|ai-conversation-security"` (`2/2` suites, `45/45` tests).

---

## 9. Configuration Verification

- `.env` unchanged; `apps/api/src/ai/config/ai.config.ts:146` keeps `langgraphEnabled: false`.
- No database migrations, production config changes, or appointment mutations performed.

---

## 10. Remaining Defects

- None blocking R2. Note that the local `:3000` API process must be rebuilt (`pnpm nx build api`) and restarted to pick up R1.1 before resuming DEMO-04.2.1.

---

## 11. Final Acceptance Decision

**`ACCEPTED`** — Stopping here as instructed without proceeding to R3 or resuming DEMO-04.2.1.
