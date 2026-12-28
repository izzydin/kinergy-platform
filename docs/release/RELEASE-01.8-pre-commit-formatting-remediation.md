# RELEASE-01.8 — Pre-Commit Formatting Remediation and Execution Resumption

**Date:** 2026-12-26  
**Final Verdict:** **READY FOR PUSH REVIEW**

---

## 1. Initial Audit & Staged State

- **Branch / HEAD:** `main` at `f1654851bcb208757f557230f356da59872aca70`
- **Initial Staged Files (`4`, exact match to Commit 1):**
  - `M` `apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts`
  - `M` `apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts`
  - `M` `apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts`
  - `M` `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts`
- `git diff --cached --check`: **PASS**
- `docs/release/RELEASE-01.7-controlled-commit-execution.md` initially failed `npx prettier --check` (`exit 1`), so it was included in the explicit formatting set.

---

## 2. Formatting Remediation & JSON Semantic-Equivalence Evidence

Ran `npx prettier --write` on the **8** explicit files only (no wildcards):

1. `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json` — canonical `JSON.stringify(JSON.parse(...))` SHA-256 unchanged: `1dc9d9e4a371ae5bfa041a92de6fe14101e9397370d6a35d1357b0beef2402b9`
2. `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json` — canonical SHA-256 unchanged: `181d333d7382ff96bc323551e8ed1e6361d913bf1f3f8f291d4b6f0b6c6f9cd9`
3. `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json` — canonical SHA-256 unchanged: `a1ccde58db972d992e43e6eb50156f8e27544149be643c989a0ddc860ba4d466`
4. `docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md`
5. `docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md`
6. `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md`
7. `docs/release/RELEASE-01.6-final-commit-manifest-audit.md`
8. `docs/release/RELEASE-01.7-controlled-commit-execution.md`

- **Repository-wide `pnpm format:check`:** **PASS (`FORMAT_CHECK_EXIT=0`)** — `All matched files use Prettier code style!`

---

## 3. Commit Execution Results

1. **Commit 1 (`fcf82862`):** `fix(ai): isolate evaluation test outputs from tracked artifacts` — **4** files committed; Husky `pnpm validate` passed.
2. **Commit 2 (No-op):** `chore(ai): format baseline evaluation artifacts` — after Prettier normalized working-tree line endings (`CRLF` -> `LF`), `git status --short -- apps/api/src/ai/evaluation/results/` showed **0** diff against `HEAD` and `npx prettier --check` passed (`exit 0`). Nothing remained to commit.
3. **Commit 3 (`d41f9612`):** `docs(release): add release audit, remediation, and commit preparation reports` — **10** files (`RELEASE-01.0`..`RELEASE-01.6`) committed; Husky `pnpm validate` passed.
4. **Commit 4 (`d886a32a`):** `feat(scheduling): add recurrence command idempotency and transactional hardening` — **72** files committed; `npx prisma validate` and Husky `pnpm validate` passed.
5. **Commit 5 (`e6bdb2d9`):** `chore(security): enforce production postgres tls and fail-closed compose secrets` — **16** files committed; Husky `pnpm validate` passed.
6. **Commit 6 (`e334b691`):** `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection` — **24** files committed; Husky `pnpm validate` passed.

---

## 4. Final Validation, Git Status & Confirmation

- **`pnpm validate`:** **PASS (`VALIDATE_EXIT=0`)** (`format:check`, `lint`, `typecheck`, `test`, `build` across all 10 projects).
- **`pnpm test:a11y`:** **PASS (`A11Y_EXIT=0`)** (`ui` `2/2` suites / `65` tests, `web` `11/11` suites / `156` tests).
- **Final Git Status:** Clean working tree except for the two intentionally uncommitted post-execution reports (`RELEASE-01.7-controlled-commit-execution.md` and `RELEASE-01.8-pre-commit-formatting-remediation.md`).
- **Push Confirmation:** **No push occurred.**
- **Preserved Limitations:** Live Ollama inference (`RUN_LIVE_OLLAMA_BASELINE=true`) was not verified (`OLLAMA_DOWN`), `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false` remain default, and migration `20261224000003_add_recurrence_command_idempotency` must be deployed before enabling `RECURRENCE_API_ENABLED=true`.
