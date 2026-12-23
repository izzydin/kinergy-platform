# DEMO-04.2.1-R5.4.2 — Independent Verification of Visible Terminal Failure Presentation

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.4.2` (Independent Verification — Verification-Only)
- **Implementation Under Review:** `DEMO-04.2.1-R5.4.1` (`docs/demo/DEMO-04-2-1-R5-4-1-visible-terminal-failure-implementation-report.md`)
- **Architecture Baseline:** `docs/demo/DEMO-04-2-1-R5-4-0-terminal-failure-presentation-architecture-audit.md`
- **Explicit Decision:** **`PASS WITH LIMITATIONS`**

---

## 1. Explicit Decision

**`PASS WITH LIMITATIONS`**

The `R5.4.1` implementation in `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`) resolves the visible terminal `FAILED` and `OUTCOME_UNKNOWN` presentation defect, correlates persisted `FAILED` turns safely on reload, preserves `OUTCOME_UNKNOWN` non-retry reconciliation semantics, passes all targeted component/unit tests (`5/5` suites, `53/53` tests), `tsc`, `lint web`, and `build web`, and respects all backend/database/feature-flag boundaries.

Three non-blocking edge-case limitations were identified during static inspection (detailed in Section 12):

1. `.sr-only` `statusAnnouncement` can announce `'Error al generar la respuesta.'` if `state.status === 'FAILED'` for conversation A while viewing conversation B.
2. `useGenerationLifecycle.reconcileGeneration()` does not guard its post-await `dispatch(...)` against `currentConversationIdRef.current !== activeConvId`.
3. `hasSchedulingOutcomeUnknownCard` falls back to `true` if `state.turnId` is `null` or `m.turnId` is `undefined`.

---

## 2. Baseline and Git Status

- **Baseline Commit (`HEAD`):** `34a901e02a1d858914bc5762c2468aba9b09ced1`
- **R5.4.1 Files in Working Tree:**
  - `M apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`
  - `?? apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx`
  - `?? docs/demo/DEMO-04-2-1-R5-4-1-visible-terminal-failure-implementation-report.md`
- **Pre-existing Unrelated Working-Tree Changes:** Multiple modified/untracked files from earlier `AI-13`, `AI-14`, and `DEMO-04.2.1` (`R1`–`R5.3`) milestones exist in `apps/api/`, `packages/core/`, `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`, `apps/web/src/modules/intelligence/assistant/__tests__/generation-lifecycle.spec.tsx`, `infrastructure/observability/`, and `docs/`. None were modified by `R5.4.1` or `R5.4.2`.
- **R5.4.2 Modification Check:** Zero production code, test, configuration, or database changes were made during this verification.

---

## 3. Source Files and Actual Implementation Inspected

- `apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx` (full diff + lines `230–315`, `510–635`, `682–725`)
- `apps/web/src/modules/intelligence/assistant/__tests__/chat-workspace-failure-visibility.spec.tsx`
- `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts` (lines `85–145`, `1190–1296`, plus `isUnknownOutcome` / `reconcileGeneration` call sites)
- `apps/web/src/modules/intelligence/assistant/types/conversation-contract.types.ts` (lines `170–230`, `TurnSummaryResponse`, `ConversationDetailResponse`)
- `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx` (lines `1–95`)
- `packages/ui/src/components/alert/alert.tsx` (lines `1–81`)
- `apps/api/src/ai/config/ai.config.ts` and `.env`

---

## 4. `FAILED` Lifecycle Presentation Findings

Verified in `chat-workspace.tsx` and `chat-workspace-failure-visibility.spec.tsx`:

- When `state.status === 'FAILED'` and `state.conversationId` matches the active `conversationId` (or `null` / `'new'` on a new thread), `isLifecycleFailedState` is `true` and `showVisibleFailedAlert` renders `<Alert variant="destructive" data-testid="generation-failed-alert">` above `<ChatComposer>`.
- The alert is rendered inside `<div className="px-4 pb-2" data-testid="generation-failed-banner-container">`, **outside** `.sr-only` (`generation-live-region`).
- Copy is fixed and safe:
  - Title: `No se pudo generar la respuesta`
  - Description: `No se pudo completar la respuesta en este momento. Por favor intenta nuevamente.`
  - Internal `Error` messages, stack traces, SQL, and raw error codes are never rendered.
- `statusAnnouncement` returns `''` for `FAILED` when `showVisibleFailedAlert` is `true`, avoiding simultaneous duplicate announcements with `role="alert"`.
- Subsequent `PENDING` (`SUBMIT`) sets `isGenerating = true`, clearing `showVisibleFailedAlert`; subsequent `COMPLETED` keeps `showVisibleFailedAlert` false.
- A lifecycle `FAILED` state whose `state.conversationId` belongs to a different conversation evaluates `isLifecycleFailedState = false` and does not render visibly.

---

## 5. Persisted `FAILED` Turn Correlation Findings

Verified in `chat-workspace.tsx` (`hasPersistedLatestTurnFailure`) and `conversation-contract.types.ts` (`TurnSummaryResponse.turnIndex`):

1. **Active conversation scoping:** Guards `if (!conversationId || !persistentConversation || persistentConversation.id !== conversationId) return false;` — persisted failures from another conversation cannot leak.
2. **Latest turn selection:** Uses `turns.reduce((latest, t) => (t.turnIndex > latest.turnIndex ? t : latest))`, matching the monotonically increasing `turnIndex` contract on `TurnSummaryResponse`.
3. **Reload visibility:** If `latestTurn.status === 'FAILED'` and no canonical `assistant` message exists in `activeConversation?.messages` with `m.turnId === latestTurn.id`, `hasPersistedLatestTurnFailure` is `true` and renders `generation-failed-alert`.
4. **Canonical assistant reply / older failed turn:** If a canonical `assistant` message exists for `latestTurn.id`, or if a newer turn has `turnIndex > failedTurn.turnIndex` with `status === 'COMPLETED'`, `hasPersistedLatestTurnFailure` is `false`.
5. **Active newer turn suppression:** `showVisibleFailedAlert` checks `!isGenerating` and `state.status !== 'COMPLETED' && state.status !== 'CANCELLED' && state.status !== 'INTERRUPTED'`, suppressing stale persisted failures while a new turn is active or just completed.
6. **Single-alert guarantee:** Both `isLifecycleFailedState` and `hasPersistedLatestTurnFailure` feed the single boolean `showVisibleFailedAlert`, preventing duplicate alerts for the same failed turn.

---

## 6. `OUTCOME_UNKNOWN` and Reconciliation Findings

Verified in `use-generation-lifecycle.ts`, `chat-workspace.tsx`, and `scheduling-outcome-card.tsx`:

- `isUnknownOutcome` in `use-generation-lifecycle.ts` (`L1298`) is `state.status === 'UNKNOWN'`, entered on `MARK_UNKNOWN` (e.g., polling timeout / `OUTCOME_UNKNOWN`).
- `showVisibleUnknownAlert` renders `<Alert variant="warning" data-testid="generation-unknown-alert">` with `AlertTriangle`, title `Resultado pendiente de verificación`, and guidance `No se pudo confirmar si la solicitud se completó en el servidor. Verifica el estado antes de volver a enviar la misma operación.`
- **No blind retry button** is rendered; the only action is `Verificar estado` (`data-testid="generation-unknown-reconcile-button"`), which calls `reconcileGeneration(conversationId)`.
- `reconcileGeneration()` (`use-generation-lifecycle.ts:1197–1292`) performs a read-only `GET /api/v1/ai/conversations/:id/messages` (`conversationApi.getMessageHistory(activeConvId)`):
  - Never resubmits the scheduling mutation.
  - Dispatches `COMPLETE` only if `latestAssistant.status === 'SUCCESS'`.
  - Dispatches `CANCEL` or `FAIL` if `latestAssistant.status` is `'CANCELLED'` or `'FAILED'`.
  - Returns `false` silently if still unresolved or unreachable, never falsely displaying success.

---

## 7. Duplicate-Presentation Analysis

- `hasSchedulingOutcomeUnknownCard` checks `activeConversation?.messages` for an item with `m.schedulingInteraction?.kind === 'OPERATION_ERROR' && m.schedulingInteraction.errorCode === 'OUTCOME_UNKNOWN' && (!state.turnId || !m.turnId || m.turnId === state.turnId)`.
- When both `state.turnId` and `m.turnId` are present and match (verified in `chat-workspace-failure-visibility.spec.tsx` test 4), `showVisibleUnknownAlert` becomes `false` and `SchedulingOutcomeCard` (`data-testid="scheduling-error-card"`) is the sole `OUTCOME_UNKNOWN` UI.
- When `m.turnId` is a different turn ID from `state.turnId`, the unrelated card does not suppress the active turn's `generation-unknown-alert`.
- **Limitation:** See Section 12.3 regarding `state.turnId === null` or missing `m.turnId`.

---

## 8. Accessibility Findings

Verified against `packages/ui/src/components/alert/alert.tsx` and rendered DOM assertions in `chat-workspace-failure-visibility.spec.tsx`:

- `Alert` defaults to `role="alert"` (`alert.tsx:44`).
- `FAILED` uses `variant="destructive"` (`border-destructive/50 text-destructive bg-destructive/10`).
- `OUTCOME_UNKNOWN` uses `variant="warning"` (`border-status-warning-border text-status-warning bg-status-warning-surface`).
- Both alerts sit directly above `<ChatComposer>` inside `px-4 pb-2` containers, preserving responsive flex layout (`flex-col gap-2 sm:flex-row sm:items-center sm:justify-between` on the unknown-outcome description/button).
- `Verificar estado` is a native `<Button type="button">` (keyboard focusable and activatable via Enter/Space).
- No programmatic `.focus()` calls were added, avoiding unexpected focus steals.
- **Limitation:** See Section 12.1 regarding `.sr-only` `statusAnnouncement` across conversation switches.

---

## 9. Conversation-Switching Findings

1. **Visible `FAILED` alert on switch (A -> B):** `isLifecycleFailedState` checks `state.conversationId === conversationId`, so A's visible alert disappears on B.
2. **Visible `UNKNOWN` alert on switch (A -> B):** `isUnknownOutcomeState` checks `state.conversationId === conversationId`, so A's visible alert disappears on B.
3. **Persisted `FAILED` detection on B:** `hasPersistedLatestTurnFailure` requires `persistentConversation.id === conversationId`, so it evaluates B's turns once B loads.
4. **Returning to A:** Displays A's persisted failure only if A's latest turn by `turnIndex` is still `FAILED` with no canonical `assistant` message.
5. **Stale async `reconcileGeneration()` from A resolving on B:** `useGenerationLifecycle.reconcileGeneration()` (`L1197–1292`) does **not** check `currentConversationIdRef.current === activeConvId` before dispatching `COMPLETE`/`CANCEL`/`FAIL`. `chat-workspace.tsx` still prevents visible alert leakage via `state.conversationId === conversationId`, but the hook's `state.status` can be mutated by A's late response (see Section 12.2).

---

## 10. Exact Independent Test and Build Results

All commands were executed independently with zero code modifications:

| Check                      | Command                                                         | Exit Code            | Result                   |
| -------------------------- | --------------------------------------------------------------- | -------------------- | ------------------------ |
| Targeted Web Jest Suites   | `pnpm nx test web --testFile="chat-workspace-failure-visibility | generation-lifecycle | conversation-retrieval   | scheduling-confirmation-lifecycle" --no-coverage` | `0` | **5 passed, 5 total** suites; **53 passed, 53 total** tests (`0` failed, `0` skipped) |
| Workspace TypeScript Check | `pnpm tsc --noEmit -p tsconfig.base.json`                       | `0`                  | Passed (`0` errors)      |
| Web ESLint                 | `pnpm nx lint web`                                              | `0`                  | `All files pass linting` |
| Web Production Build       | `pnpm nx build web`                                             | `0`                  | `vite build` succeeded   |

_(Note: These targeted Jest suites validate the `intelligence/assistant` module with mocked API/lifecycle dependencies in JSDOM; they do not represent a full-workspace frontend regression or live browser E2E run, which belongs to `R5.5`.)_

---

## 11. Feature-Flag and Data-Safety Confirmation

- `apps/api/src/ai/config/ai.config.ts` (`L146`) retains `langgraphEnabled: false` by default; `.env` contains no `AI_LANGGRAPH_ENABLED` override.
- Backend persistence, turn-status projections, RAG execution, LangGraph scheduling execution, booking operations, checkpoints, and `reconcileGeneration()` semantics were untouched.
- Zero real booking, cancellation, or rescheduling operations and zero database modifications were performed.

---

## 12. Defects, Limitations, and Recommended Remediation

No blocking defects were found. Three non-blocking limitations were observed:

1. **Cross-conversation `.sr-only` `statusAnnouncement` (`chat-workspace.tsx:356–361`):** If `state.status === 'FAILED'` or `'UNKNOWN'` for conversation A and the user navigates to conversation B, `showVisibleFailedAlert` / `showVisibleUnknownAlert` is `false` for B, causing `statusAnnouncement` to emit `'Error al generar la respuesta.'` or `'Estado de generación indeterminado...'` into `generation-live-region`.
   - _Recommended remediation (optional follow-up):_ Gate `statusAnnouncement` on `state.conversationId === (conversationId ?? 'new')` (or reset lifecycle state on `conversationId` change).
2. **Missing conversation-match guard in `reconcileGeneration()` (`use-generation-lifecycle.ts:1197–1292`):** After `await conversationApi.getMessageHistory(activeConvId)`, `dispatch` executes without verifying `currentConversationIdRef.current === activeConvId`.
   - _Recommended remediation (optional follow-up):_ Guard `if (currentConversationIdRef.current !== activeConvId) return false;` before `dispatch(...)`.
3. **Null `turnId` fallback in `hasSchedulingOutcomeUnknownCard` (`chat-workspace.tsx:309`):** `(!state.turnId || !m.turnId || m.turnId === state.turnId)` allows an older `OUTCOME_UNKNOWN` card to suppress a generation-level `UNKNOWN` alert if `state.turnId` is `null`.
   - _Recommended remediation (optional follow-up):_ Require `state.turnId && m.turnId === state.turnId` once `turnId` is always populated prior to `UNKNOWN`.

---

## 13. Acceptance and Authorization

- **R5.4 Acceptance:** **ACCEPTED (with documented non-blocking limitations)**.
- **R5.5 Authorization:** **`R5.5` is AUTHORIZED** to proceed with integrated browser verification.
