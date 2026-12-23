# DEMO-04.2.2 — Privacy Guard False-Positive Remediation Report

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2.2 — Privacy Guard False-Positive Remediation`  
**Final Decision:** **`ACCEPTED`**  
**Scope:** Narrowly scoped backend fix in `ConversationPrivacyGuardService` and directly related unit tests

---

## 1. Root Cause & Corrected Boundary Behavior

### 1.1 Root Cause

In `apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts`, `CI_DNI_MRN_PATTERN` previously combined `c\.?i\.?` with `\s*[:#-]?\s*[a-z0-9-]{5,20}\b` under `/gi`. Because `\s*[:#-]?\s*` matched zero delimiter characters, bare `ci` matched the beginning of ordinary Spanish words (e.g., `"ci"` + `"rcuitos"` = `"circuitos"`), causing false-positive `[REDACTED_ID]` replacement and false-positive prompt/history blocking.

### 1.2 Corrected Boundary

Updated `CI_DNI_MRN_PATTERN` (`apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts:32-33`) so:

- A punctuated `C.I.` prefix (`c\.i\.`) continues to match both delimited forms (`C.I.: 4829103-LP`) and compact forms (`C.I.12345678`).
- An unpunctuated `CI` prefix (`c\.?i`) requires an explicit whitespace or separator delimiter (`(?:\s+|[:#-]\s*)`) before `[a-z0-9-]{5,20}\b` (matching `CI 12345678`, `CI: 12345678`, `CI-12345678`, while rejecting `circuitos`, `ciudadano`, `cinturón`, `científico`).
- All other identifier families (`cédula`, `dni`, `mrn`, `historia clínica`, `nro. de ficha`, `ssn`, `pasaporte`) retain their existing pattern definitions unchanged.

---

## 2. Files Changed

- `apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts`
- `apps/api/src/ai/__tests__/conversation-privacy-boundaries.spec.ts`
- `docs/demo/DEMO-04-2-2-privacy-guard-false-positive-remediation-report.md` (this report)

---

## 3. Regression Cases Added & Call Paths Covered

Added `describe('7. CI Prefix Boundary Regression (DEMO-04.2.2)', ...)` in `apps/api/src/ai/__tests__/conversation-privacy-boundaries.spec.ts` covering all three `CI_DNI_MRN_PATTERN` consumer paths:

1. **`evaluatePrompt()`** (repeated 2–3x to verify deterministic `lastIndex` reset).
2. **`sanitizeHistoryMessages()`**.
3. **`validateAndSanitizeResponse()`** (repeated 2–3x).

Cases verified:

- **Ordinary Spanish words (must remain unredacted & `OPERATIONAL_SAFE`):** `circuitos`, `ciudadano`, `cinturón`, `científico`.
- **Valid identifiers (must remain blocked in prompt/history & `[REDACTED_ID]` in response):** `CI 12345678`, `CI: 12345678`, `C.I.12345678`, `DNI-12345678`, `MRN 998877`, `SSN 123-45-6789`, plus all existing `cédula`, `C.I.:`, and `Historia clínica` cases.

---

## 4. Verification Results

- **Targeted Jest suites (`pnpm nx test api --testPathPattern="conversation-privacy-boundaries.spec.ts|accidental-disclosure-containment.spec.ts" --no-coverage --watchAll=false`):**
  - `2 passed, 2 total` suites; `18 passed, 18 total` tests (`0` skipped, `0` failed).
- **API TypeScript typecheck (`npx tsc --noEmit -p apps/api/tsconfig.app.json`):**
  - Passed (`exit code 0`; note `pnpm nx typecheck api` has no configured Nx target in this workspace, so `tsc --noEmit` was run directly).
- **API ESLint (`pnpm nx lint api`):**
  - Passed (`exit code 0`, `0` errors; `12` pre-existing warnings in unrelated files).

---

## 5. Remaining Identifier-Format Limitations & Security Assessment

- **Remaining limitation:** Compact unpunctuated `CI12345678` (with no period after `C` or `I` and no space/colon/hyphen) is no longer matched so that ordinary `ci*` words are not corrupted; punctuated `C.I.12345678` and delimited `CI 12345678` / `CI: 12345678` / `CI-12345678` remain fully covered.
- **Security regression assessment:** No privacy guard was disabled or bypassed, no raw identifiers are logged, `lastIndex` remains deterministic across repeated calls, and all existing PII/PHI, SOAP, and provider-boundary protections remain intact.

---

## 6. Scope & State Confirmation

Confirmed that no database records, migrations, `.env`/persistent configuration, frontend code, demo documentation, or running demo processes were modified.
