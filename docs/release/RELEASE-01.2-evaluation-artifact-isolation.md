# RELEASE-01.2 — Evaluation Artifact Isolation

**Date:** 2026-12-26  
**Final Verdict:** **`READY WITH DOCUMENTED LIMITATIONS`**

---

## 1. Executive Summary

- **Problem Addressed:** Running `pnpm test:api` overwrote three Git-tracked JSON files in `apps/api/src/ai/evaluation/results/` with new runtime timestamps and unformatted JSON, contaminating the working tree and breaking `pnpm format:check`.
- **Root Cause:** `baseline-generation-evaluation.integration.spec.ts`, `baseline-keyword-evaluation.integration.spec.ts`, and `human-review-cli.spec.ts` wrote test-run outputs directly to `apps/api/src/ai/evaluation/results/` instead of isolated `os.tmpdir()` directories.
- **Remediation Implemented:** Redirected all three test suites' runtime outputs to per-test `os.tmpdir()` directories (matching the existing convention in `retrieval-only-orchestration.integration.spec.ts`), added SHA-256 immutability, schema-readback, repeatability, and error-visibility assertions, and verified that `pnpm test:api` (`466/466` non-skipped suites, `4,873` tests) leaves `git diff -- apps/api/src/ai/evaluation/results/` completely empty.
- **Remaining Limitation:** The three JSON files in `HEAD` were already committed without Prettier formatting, so `pnpm format:check` (and therefore `pnpm validate`) still flags those 3 `HEAD` files until a separate formatting commit or `.prettierignore` decision is made.

---

## 2. Artifact Lifecycle Findings

| Artifact (`apps/api/src/ai/evaluation/results/...`) | Original Role                        | Readers                                                       | Writers (Before)                                     | Previous Behavior                                             | New Behavior                                                                                               |
| :-------------------------------------------------- | :----------------------------------- | :------------------------------------------------------------ | :--------------------------------------------------- | :------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------- |
| `baseline-generation-controlled-dev-v1-draft.json`  | Committed AI-12.4 baseline report    | Documentation (`AI-12.4-Generation-Baseline-Report.md`)       | `baseline-generation-evaluation.integration.spec.ts` | Deleted & overwrote tracked file on every test run.           | Writes to `os.tmpdir()/kyn-gen-eval-*`; verified & cleaned up in `afterEach`; tracked file untouched.      |
| `baseline-keyword-dev-v1-draft.json`                | Committed AI-12.3 retrieval baseline | Documentation (`AI-12.3-Retrieval-Baseline-Report.md`)        | `baseline-keyword-evaluation.integration.spec.ts`    | Deleted & overwrote tracked file when local DB was reachable. | Writes to `os.tmpdir()/kyn-kw-eval-*`; verified & cleaned up in `finally`; tracked file untouched.         |
| `kynergy-eval-v1-preflight-manifest.json`           | Committed AI-12.4 preflight manifest | Documentation (`AI-12.4-Temporary-Human-Review-CLI-Guide.md`) | `human-review-cli.spec.ts`                           | Overwrote tracked file when local DB was reachable.           | Writes to `os.tmpdir()/kyn-cli-preflight-*`; verified & cleaned up in `afterEach`; tracked file untouched. |

---

## 3. Files Changed

- `apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts` — Isolated `FilesystemEvaluationResultsRepository` to `os.tmpdir()/kyn-gen-eval-*`, added SHA-256 baseline immutability check, `findRunReportById` readback check, duplicate-`runId` rejection test, and invalid-path error-visibility test.
- `apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts` — Isolated `FilesystemEvaluationResultsRepository` to `os.tmpdir()/kyn-kw-eval-*` with `finally` cleanup, added SHA-256 baseline immutability check and `findRunReportById` readback check.
- `apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts` — Redirected preflight manifest output to `os.tmpdir()/kyn-cli-preflight-*` with `afterEach` cleanup, added schema/counts readback assertions and SHA-256 tracked manifest immutability check.

---

## 4. Architecture and Design Decisions

- **Fixture / Output Separation:** Tracked `HEAD` baselines in `apps/api/src/ai/evaluation/results/` remain untouched; test-generated outputs go to `os.tmpdir()`.
- **Cleanup Strategy:** `afterEach` / `finally` removes only the test-created `os.tmpdir()` directories via `fs.rmSync(..., { recursive: true, force: true })`.
- **Git Ignore:** No `.gitignore` change was needed because `os.tmpdir()` is outside the repository working tree.
- **CLI Behavior Preservation:** Explicit developer CLI scripts (`run-baseline-suite.ts`, `human-review-cli.ts`) and `FilesystemEvaluationResultsRepository` were not modified.

---

## 5. Regression Coverage

- **Scenario A (Baseline Immutability):** SHA-256 hashes of all three tracked files are captured before and asserted equal after test execution.
- **Scenario B (Runtime Output Generation):** Generated JSON reports in `os.tmpdir()` are verified to exist and be readable via `FilesystemEvaluationResultsRepository.findRunReportById`.
- **Scenario C (Human-Review CLI Behavior):** Preflight manifest generation and counts (`totalCases: 100`, `technicallyValidCount: 97`, `needsRevisionCount: 3`) are verified in `tmpPreflightDir`.
- **Scenario D (Repeatability):** Ran the 3 targeted suites twice consecutively; both runs passed with zero tracked file diffs.
- **Scenario E (Failure Visibility):** Verified `FilesystemEvaluationResultsRepository.saveRunReport` throws on duplicate `runId` and on invalid/file-blocked output paths.

---

## 6. Validation Results

| Check                                                 | Result                        | Details                                                                                                                                                           |
| :---------------------------------------------------- | :---------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Targeted 3 Suites (Run 1 & Run 2)**                 | **PASS**                      | `3/3` suites, `6/6` tests passed on both consecutive runs.                                                                                                        |
| **`pnpm test:api`**                                   | **PASS**                      | `466/466` non-skipped suites passed (`4,873` tests passed); `5` live-infra suites skipped (`17` tests skipped, gated by `RUN_OLLAMA_LIVE_TESTS` / live DB flags). |
| **`git diff -- apps/api/src/ai/evaluation/results/`** | **EMPTY**                     | Zero modifications to the 3 tracked evaluation JSONs after `pnpm test:api`.                                                                                       |
| **`pnpm format:check`**                               | **FAIL (3 `HEAD` files)**     | Fails solely on the 3 `HEAD`-committed JSONs in `apps/api/src/ai/evaluation/results/` that were already unformatted in `HEAD` (not modified by tests).            |
| **`pnpm validate`**                                   | **BLOCKED AT `format:check`** | `lint`, `typecheck`, `build`, and `test:api` all pass; `format:check` fails only on the 3 `HEAD`-committed JSONs above.                                           |

---

## 7. Git Integrity

- `git diff -- apps/api/src/ai/evaluation/results/` is empty.
- No unrelated workstream files were modified.
- No files were staged, committed, or pushed.

---

## 8. Remaining Risks and Limitations

- **Pre-Existing `HEAD` Formatting of the 3 JSONs:** Because the 3 JSONs are unformatted in `HEAD` itself, `pnpm format:check` and `.husky/pre-commit` (`pnpm validate`) will continue to fail until those 3 files are either formatted in a dedicated commit or added to `.prettierignore`.
- **`live-ollama-generation-baseline.integration.spec.ts`:** Skipped unless `RUN_OLLAMA_LIVE_TESTS=true`; still points to `../results` when run manually for live baseline generation.

---

## 9. Final Verdict

**`READY WITH DOCUMENTED LIMITATIONS`** — Test-time contamination of the three tracked evaluation artifacts is completely eliminated and verified across full `pnpm test:api`; only the pre-existing `HEAD` formatting of those three JSON files remains for a separate formatting/ignore decision.
