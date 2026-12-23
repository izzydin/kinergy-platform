# DEMO-04.2.1-R2.2 — Frontend Terminal Turn Failure Visibility Report

**Document ID:** `DEMO-04-2-1-R2-2-frontend-failure-visibility-report`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged)  
**Baseline:** [DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-0-terminal-status-visibility-audit.md) & [DEMO-04-2-1-R2-1-backend-status-projection-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-1-backend-status-projection-report.md)

---

## 1. Root Cause Addressed

`pollBackendTurnCompletion()` in `use-generation-lifecycle.ts` previously polled only `GET /api/v1/ai/conversations/:id/messages`, which omits non-canonical `FAILED` assistant attempts (`isCanonical = false`). When the backend finalized a turn as `FAILED` (e.g., `ROUTING_CLASSIFICATION_FAILED`), the frontend polled `304 Not Modified` until the `35 s` client timeout expired and displayed `"Estado de generación indeterminado. Verificando con el servidor..."` instead of a terminal failure state.

---

## 2. Authoritative Status Source, Correlation & Terminal Behavior

- **Status Source:** `conversationApi.getConversation(targetConvId, { signal })` (`GET /api/v1/ai/conversations/:id`, verified in R2.1).
- **Turn Correlation:** Matches strictly on `convDetail.turns.find((t) => t.id === turnId)` and checks `signal.aborted || activeTurnIdRef.current !== turnId` before dispatching or returning, preventing older `FAILED` turns or stale async responses from affecting a newer turn or unmounted component.
- **Polling Cadence & HTTP 304:** Polls at `750 ms` intervals (bounded by `35_000 ms`) to reduce request volume below `THROTTLE_LIMIT=120/60s`. HTTP `304` cached bodies are handled safely because `getConversation()` evaluates `targetTurn.status` rather than assuming unchanged message history means active generation.
- **Terminal-State Behavior:**
  - `PENDING` / `STREAMING`: Continue bounded polling (`STREAM_START` dispatched once).
  - `COMPLETED`: Fetch `conversationApi.getMessageHistory()`, invalidate conversation/list caches, dispatch `COMPLETE`.
  - `FAILED`: Stop polling immediately, invalidate conversation caches, and surface a safe, localized Spanish error (`"No se pudo completar la respuesta en este momento. Por favor intenta nuevamente."`) without exposing internal error codes (`ROUTING_CLASSIFICATION_FAILED`) or stack traces.
  - `CANCELLED` / `INTERRUPTED`: Stop polling and dispatch `CANCEL` / `INTERRUPT`.
  - `OUTCOME_UNKNOWN`: Preserved on client timeout (`TimeoutError`) or network interruption (`isUnknownOutcome = true`); no blind auto-retry.

---

## 3. Files Changed

- [use-generation-lifecycle.ts](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts#L249-L410) — Updated `pollBackendTurnCompletion()` to poll `conversationApi.getConversation()` by `turnId`, handle all terminal `BackendTurnStatus` values, handle transient `502`/`503`/network errors within bounded limits, and retain safe fallback when `getConversation` is unmocked in legacy tests.
- [generation-lifecycle.spec.tsx](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/__tests__/generation-lifecycle.spec.tsx#L502-L725) — Added regression tests covering `PENDING` → `STREAMING` → `COMPLETED`, immediate `FAILED` detection when `GET /messages` omits the non-canonical assistant attempt, older `FAILED` turn isolation, transient `503` + `OUTCOME_UNKNOWN` timeout preservation, and unmount cleanup.

---

## 4. Validation Results

- `pnpm nx test web --testFile="generation-lifecycle|conversation-and-streaming|recovery-and-reconciliation"`: **`4/4` suites passed (`42/42` tests, `0` failed, `0` skipped)** in `5.078 s`.
- `pnpm nx lint web`: **`WEB_LINT=0`** (`0` errors).
- `pnpm nx build web`: **`WEB_BUILD=0`** (`built in 11.10s`).
- `pnpm tsc --noEmit -p tsconfig.base.json`: **`TSC=0`** (`0` errors).

---

## 5. Remaining Limitations

- Live end-to-end browser verification of R1 + R2 together awaits **R2.3 / DEMO-04.2.1** re-execution against the rebuilt local demo API.
