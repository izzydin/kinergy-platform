# DEMO-04.2.3 — Scheduling Grounding-Banner Correction Report

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2.3 — Scheduling Grounding-Banner Correction`  
**Final Decision:** **`ACCEPTED`**  
**Scope:** Frontend presentation fix in `AssistantMessage` and directly related component regression tests

---

## 1. Confirmed Root Cause

In `apps/web/src/modules/intelligence/assistant/components/assistant-message.tsx`, `isAbstention` triggered on `isTerminalSuccess && (message.grounded === false || ...)` without excluding structured scheduling interactions (`message.schedulingInteraction` or `message.schedulingInteractionInvalid`). Because scheduling turns legitimately carry `grounded: false` (since they are not RAG-grounded), terminal scheduling clarification and invalid-interaction messages rendered `data-testid="insufficient-knowledge-banner"` (`"Conocimiento insuficiente en el repositorio"`).

---

## 2. Frontend Condition Changed

Updated `apps/web/src/modules/intelligence/assistant/components/assistant-message.tsx` (lines 64–74):

```ts
const hasSchedulingInteraction = Boolean(
  message.schedulingInteraction || message.schedulingInteractionInvalid,
);

// Insufficient Knowledge / Abstention detection (ER.06 Condition C)
const isAbstention =
  isTerminalSuccess &&
  !hasSchedulingInteraction &&
  (message.grounded === false ||
    message.metadata?.finishReason === 'insufficient_context' ||
    message.metadata?.finishReason === 'INSUFFICIENT_EVIDENCE' ||
    message.metadata?.finishReason === 'LOW_SIMILARITY');
```

---

## 3. Files Modified

- `apps/web/src/modules/intelligence/assistant/components/assistant-message.tsx`
- `apps/web/src/modules/intelligence/__tests__/intelligence-rag-failure-ux.spec.tsx`
- `docs/demo/DEMO-04-2-3-scheduling-grounding-banner-remediation-report.md` (this report)

---

## 4. Regression Cases Covered

In `apps/web/src/modules/intelligence/__tests__/intelligence-rag-failure-ux.spec.tsx` (`describe('3. Insufficient Knowledge (Abstention) vs Technical Failure', ...)`):

- **Case A — Valid scheduling clarification (`grounded: false` + valid `schedulingInteraction`):** Renders `scheduling-clarification-card`; `insufficient-knowledge-banner` is absent.
- **Case B — Invalid scheduling interaction (`grounded: false` + `schedulingInteractionInvalid: true`):** Preserves `scheduling-interaction-invalid` fallback; `insufficient-knowledge-banner` is absent.
- **Case C — Normal RAG abstention (`grounded: false`, no scheduling interaction):** Existing test continues to verify `insufficient-knowledge-banner` is rendered.
- **Case D — Grounded RAG answer (`grounded: true`, no scheduling interaction):** Existing test continues to verify normal grounded badge and absence of `insufficient-knowledge-banner`.

---

## 5. Verification Results

- **Targeted Jest suites (`pnpm nx test web --testPathPattern="intelligence-rag-failure-ux.spec.tsx|scheduling-message-rendering.component.spec.tsx|scheduling-resilience-accessibility.spec.tsx" --no-coverage --watchAll=false`):**
  - `3 passed, 3 total` suites; `26 passed, 26 total` tests (`0` failed, `0` skipped).
- **Frontend TypeScript check (`npx tsc --noEmit -p apps/web/tsconfig.app.json`):**
  - Passed (`exit code 0`).
- **Frontend ESLint (`pnpm nx lint web`):**
  - Passed (`exit code 0`, `0` errors, `0` warnings).

---

## 6. Confirmations & Limitations

- **Normal RAG abstention intact:** Verified via Case C in `intelligence-rag-failure-ux.spec.tsx`.
- **Backend untouched:** Confirmed that backend `isGrounded` values, RAG abstention policy, citation validation, scheduling graph behavior, database records, and running demo services were not modified.
- **Limitation:** No live browser regression was executed in this task (browser verification is deferred until authorized).
