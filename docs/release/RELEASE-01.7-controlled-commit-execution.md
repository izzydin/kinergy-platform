# RELEASE-01.7 — Controlled Commit Execution

**Execution Date:** 2026-12-26  
**Final Verdict:** **READY FOR PUSH REVIEW**

---

## 1. Initial Baseline

Verified before any staging occurred:

- **Branch:** `main`
- **HEAD:** `f1654851bcb208757f557230f356da59872aca70` (`feat(scheduling): enforce tenant ownership and transactional recurrence uow`)
- **Staged Files:** `0`
- **Modified Tracked Files:** `77`
- **Untracked Files:** `49`
- **Deleted / Renamed Files:** `0`
- **Evaluation JSON Parse Check:** All 3 baseline JSONs parsed cleanly (`13`, `13`, `12` top-level keys).

---

## 2. Initial Hook Failure & Remediation Summary

- **Initial Commit 1 Attempt:** Staged Commit 1's 4 evaluation test files (`EXACT_MATCH_COUNT=4`), passed `git diff --cached --check`, passed the 4 targeted evaluation suites (`4/4` suites, `7` passed, `1` skipped), and confirmed `git diff -- apps/api/src/ai/evaluation/results/` was empty.
- **Husky Pre-Commit Failure:** `git commit` exited `1` because Husky runs repo-wide `pnpm validate` (`prettier --check .`), which failed on 7 unstaged files (the 3 Commit 2 JSONs and `RELEASE-01.3`–`RELEASE-01.6` markdown reports).
- **Remediation (`RELEASE-01.8`):** Formatted only those explicit files (plus `RELEASE-01.7`), verified canonical JSON semantic equality for all 3 JSONs, verified `pnpm format:check` passed (`exit 0`), and resumed the exact approved sequence.

---

## 3. Resumed Commit Execution Log

| Step         | Commit Hash | Message                                                                                           | Exact Count        | Notes                                                                                                                |
| ------------ | ----------- | ------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Commit 1** | `fcf82862`  | `fix(ai): isolate evaluation test outputs from tracked artifacts`                                 | `4`                | Exact path match verified (`Compare-Object`); Husky `pnpm validate` passed                                           |
| **Commit 2** | _(No-op)_   | `chore(ai): format baseline evaluation artifacts`                                                 | `0` diff vs `HEAD` | After Prettier `LF` normalization, the 3 JSONs had zero diff against `HEAD` and passed `prettier --check` (`exit 0`) |
| **Commit 3** | `d41f9612`  | `docs(release): add release audit, remediation, and commit preparation reports`                   | `10`               | Exact path match verified (`RELEASE-01.0`..`01.6`); Husky `pnpm validate` passed                                     |
| **Commit 4** | `d886a32a`  | `feat(scheduling): add recurrence command idempotency and transactional hardening`                | `72`               | Exact path match verified; `npx prisma validate` passed; Husky `pnpm validate` passed                                |
| **Commit 5** | `e6bdb2d9`  | `chore(security): enforce production postgres tls and fail-closed compose secrets`                | `16`               | Exact path match verified; Husky `pnpm validate` passed                                                              |
| **Commit 6** | `e334b691`  | `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection` | `24`               | Exact path match verified; Husky `pnpm validate` passed                                                              |

---

## 4. Final Validation After All Commits

- **`pnpm validate`:** **PASS** (`VALIDATE_EXIT=0`)
  - `format:check`: `All matched files use Prettier code style!`
  - `lint` & `typecheck` & `build`: `10/10` projects passed
  - `test:client-domain`: `22/22` suites, `161/161` tests passed
  - `test:core`: `402/402` non-skipped suites (`2` skipped), `5,452` passed, `14` skipped
  - `test:ui`: `10/10` suites, `176/176` tests passed
  - `test:web`: `287/287` suites, `3,331/3,331` tests passed
  - `test:api`: `467/467` non-skipped suites (`4` skipped), `4,874` passed, `17` skipped
- **`pnpm test:a11y`:** **PASS** (`A11Y_EXIT=0`) — `ui` (`2/2` suites, `65/65` tests) + `web` (`11/11` suites, `156/156` tests).
- **Feature Flags:** `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false` remain default.
- **Push Status:** **No push occurred.**
- **Uncommitted Post-Execution Artifacts:** `docs/release/RELEASE-01.7-controlled-commit-execution.md` and `docs/release/RELEASE-01.8-pre-commit-formatting-remediation.md` remain intentionally uncommitted.
