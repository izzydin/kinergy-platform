# RELEASE-01.1 — Pre-Commit Validation Remediation Report

**Date:** 2026-12-26  
**Scope:** Remediate pre-commit validation blockers while preserving production SSL rules and release boundaries. No files were staged, committed, or pushed.

---

## 1. Files Changed or Restored

| File                                                                                  | Action                 | Reason                                                                                                                                                                                                                                                              |
| :------------------------------------------------------------------------------------ | :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts`                     | **Modified**           | Updated `validProdBaseEnv.DATABASE_URL` to include `?sslmode=require` (matching `env.validation.ts` production TLS rule) and added a regression assertion verifying missing `sslmode` is rejected in `NODE_ENV=production`.                                         |
| `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`                      | **Modified**           | Scoped `availabilityResult: null` clearing to NL slot resolution in `extractNode` so both `r1-4-lifecycle-state-consistency.integration.spec.ts` (`SELECT_SLOT` re-selection) and `scheduling-availability-conversation.workflow.spec.ts` (NL slot selection) pass. |
| `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json` | **Restored to `HEAD`** | Confirmed to be a tracked file in `HEAD` overwritten by `baseline-generation-evaluation.integration.spec.ts` during `pnpm test:api`. Restored via `git checkout --` rather than deleted.                                                                            |
| `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`               | **Restored to `HEAD`** | Confirmed to be a tracked file in `HEAD` overwritten by `baseline-keyword-evaluation.integration.spec.ts` during `pnpm test:api`. Restored via `git checkout --` rather than deleted.                                                                               |
| `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`          | **Restored to `HEAD`** | Confirmed to be a tracked file in `HEAD` overwritten by `human-review-cli.spec.ts` during `pnpm test:api`. Restored via `git checkout --` rather than deleted.                                                                                                      |
| `docs/release/RELEASE-01.*.md`                                                        | **Formatted**          | Formatted with `prettier --write`.                                                                                                                                                                                                                                  |

---

## 2. Before / After Validation Results

| Gate                                  | Before (`RELEASE-01.0`)                      | After (`RELEASE-01.1`)                                                                                                                                                                                                                  |
| :------------------------------------ | :------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`ai-14-4-canary-controls.spec.ts`** | **FAIL** (missing `sslmode`)                 | **PASS** (4/4 tests)                                                                                                                                                                                                                    |
| **`pnpm test:api`**                   | **FAIL** (`ai-14-4-canary-controls.spec.ts`) | **PASS** (466/466 non-skipped suites, 4,872 tests passed, 5 skipped live-infra suites)                                                                                                                                                  |
| **`pnpm lint`**                       | **PASS** (10/10 projects)                    | **PASS** (10/10 projects, 0 errors)                                                                                                                                                                                                     |
| **`pnpm typecheck`**                  | **PASS** (`tsc --noEmit`)                    | **PASS** (`tsc --noEmit`)                                                                                                                                                                                                               |
| **`pnpm build`**                      | **PASS** (10/10 projects)                    | **PASS** (10/10 projects)                                                                                                                                                                                                               |
| **`pnpm format:check`**               | **FAIL** (3 eval JSONs + 4 new docs)         | **FAIL (ONLY 3 tracked `HEAD` eval JSONs)** — all code & `docs/release/*.md` pass Prettier; the 3 `apps/api/src/ai/evaluation/results/*.json` files are already unformatted in `HEAD` and are rewritten by `pnpm test:api` on each run. |

---

## 3. Remaining Failures & Limitation

- **`pnpm format:check` on 3 `HEAD`-tracked evaluation JSONs:** Even after `git checkout --`, `baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, and `kynergy-eval-v1-preflight-manifest.json` fail `prettier --check .` because their committed `HEAD` contents use compact single-line arrays, and `pnpm test:api` overwrites them on every run. Addressing this requires either formatting those 3 `HEAD` files in a separate commit or updating the evaluation tests to write to a gitignored temp/output path.

---

## 4. Git Status Confirmation

- **Staged changes:** None (`0` files staged).
- **Commits / Pushes:** None (no `git commit` or `git push` executed).
- **Tracked modified:** `72` files (the 3 evaluation JSONs are no longer modified).
- **Untracked:** `45` files (`40` from `RELEASE-01.0` inventory + `5` `docs/release/RELEASE-01.*.md` reports).
