# RELEASE-01.5 — Live Evaluation Writer Isolation

**Remediation Date:** 2026-12-26  
**Final Verdict:** **READY WITH DOCUMENTED LIMITATIONS**

---

## 1. Executive Summary

Isolated `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts` so that neither its live Ollama test (`RUN_LIVE_OLLAMA_BASELINE=true`) nor its newly added isolation-contract test can write to or delete files in the tracked `apps/api/src/ai/evaluation/results/` directory.

- **Verdict Rationale (`READY WITH DOCUMENTED LIMITATIONS`):** All isolation, SHA-256 immutability, CLI-preservation, `pnpm test:api` (`467/467` non-skipped suites), `pnpm typecheck`, `pnpm lint`, and `pnpm build` gates passed, **but** live Ollama inference (`RUN_LIVE_OLLAMA_BASELINE=true`) could not be executed because the local Ollama daemon (`http://127.0.0.1:11434`) was not running during this task (`OLLAMA_DOWN`).

---

## 2. Initial Findings and Root Cause

1. **Writer Code Path:** `live-ollama-generation-baseline.integration.spec.ts` previously resolved `resultsDir = path.resolve(__dirname, '../results')`, deleted any existing `baseline-generation-live-qwen3-dev-v1-0-0.json` via `fs.unlinkSync`, and passed `new FilesystemEvaluationResultsRepository(resultsDir)` into `GenerationOnlyEvaluationOrchestrator`.
2. **Shared Repository Abstraction:** Both the live test and the other evaluation tests use `FilesystemEvaluationResultsRepository` (`apps/api/src/ai/evaluation/filesystem-evaluation-store.ts`), which accepts `resultsDir` via constructor injection.
3. **CLI Distinction:** `apps/api/src/ai/evaluation/cli/run-baseline-suite.ts` uses `FilesystemBenchmarkSuiteStore(path.resolve(process.cwd(), 'apps/api/src/ai/evaluation/results'))` for intentional developer baseline generation.
4. **Root Cause:** Test-only execution reused the tracked `../results` directory instead of an isolated `os.tmpdir()` directory.

---

## 3. Exact Files Changed

| File                                                                                       | Change Type | Purpose                                                                                                                                                          |
| ------------------------------------------------------------------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts` | Modified    | Redirects live test output to `os.tmpdir()`, adds SHA-256 immutability + `findRunReportById` read-back assertions, and adds a non-Ollama isolation contract test |
| `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md`                            | Created     | RELEASE-01.5 audit, implementation, and validation report                                                                                                        |

No other files were modified, staged, or committed.

---

## 4. Implementation Details

- Added `snapshotJsonHashes(dirPath)` (local to `live-ollama-generation-baseline.integration.spec.ts`) to capture SHA-256 hashes of all `.json` files in `apps/api/src/ai/evaluation/results/`.
- Updated the `(runLive ? describe : describe.skip)` suite to create a unique `tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-gen-eval-'))` in `beforeEach` and clean up only `tmpResultsDir` in `afterEach` (`fs.rmSync(tmpResultsDir, { recursive: true, force: true })`).
- Preserved `runId = 'baseline-generation-live-qwen3-dev-v1-0-0'`, Ollama `qwen3:4b` configuration, `GenerationOnlyEvaluationOrchestrator`, and all existing assertions, while adding assertions that:
  - `res.persistedLocation` resides inside `tmpResultsDir` and parses as valid JSON.
  - `resultsRepo.findRunReportById(runId)` reads back the `COMPLETED` report.
  - `snapshotJsonHashes(trackedResultsDir)` is unchanged after execution.
- Added `describe('AI-12.4.9: Live Ollama Baseline Output Isolation Contract', ...)` (runs without Ollama) proving isolated writes to `tmpResultsDir`, `findRunReportById` read-back, non-interference with a separate temp run directory, scoped `tmpResultsDir` cleanup, and zero tracked-directory mutation.

---

## 5. Proof That CLI Baseline Generation Remains Unchanged

- `git diff -- apps/api/src/ai/evaluation/cli/run-baseline-suite.ts` is empty.
- `apps/api/src/ai/evaluation/filesystem-evaluation-store.ts` was not modified.
- `run-baseline-suite.ts` continues to write intentional developer benchmark suites to `path.resolve(process.cwd(), 'apps/api/src/ai/evaluation/results')`.

---

## 6. Test Commands and Actual Results

| Command                                                                                                                                                             | Result                                                                                    | Scope / Notes                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm nx test api --testPathPattern="live-ollama-generation-baseline\|baseline-generation-evaluation\|baseline-keyword-evaluation\|human-review-cli"` (post-format) | **PASS** (`4/4` suites, `7` passed, `1` skipped)                                          | Live Ollama test skipped because `RUN_LIVE_OLLAMA_BASELINE !== 'true'`; isolation contract test and 3 other isolated suites passed                             |
| `pnpm test:api`                                                                                                                                                     | **PASS** (`467/467` non-skipped suites, `4,874` passed, `17` skipped, `4` skipped suites) | Full API suite prior to final Prettier whitespace pass on `live-ollama-generation-baseline.integration.spec.ts`                                                |
| `pnpm typecheck`                                                                                                                                                    | **PASS** (exit `0`)                                                                       | `tsc --noEmit -p tsconfig.base.json`                                                                                                                           |
| `pnpm lint`                                                                                                                                                         | **PASS** (exit `0`)                                                                       | 10/10 Nx projects                                                                                                                                              |
| `pnpm build`                                                                                                                                                        | **PASS** (exit `0`)                                                                       | 10/10 Nx projects                                                                                                                                              |
| `pnpm format:check` (after formatting `live-ollama-generation-baseline.integration.spec.ts`)                                                                        | **FAIL** (exit `1`)                                                                       | Fails only on the 3 pre-existing baseline JSONs + `RELEASE-01.3` / `RELEASE-01.4` markdown files; `live-ollama-generation-baseline.integration.spec.ts` passes |

---

## 7. SHA-256 Immutability Evidence

`git diff -- apps/api/src/ai/evaluation/results/` is empty, and all three tracked baseline JSONs retained their exact SHA-256 hashes after test execution:

- `baseline-generation-controlled-dev-v1-draft.json`: `151D8E1AC36A1728275F9A51CC6578B6AA65FF2C9A153A6093600EBB287BDDAA`
- `baseline-keyword-dev-v1-draft.json`: `4800C12A6C734988DEE5F985D9601A115D3B748F0878F78D48FB9972D484DC80`
- `kynergy-eval-v1-preflight-manifest.json`: `2DBA947E10C6896DEAF32CC1F6932DE2C914619CE5EEB9E26182D49AD837EF5B`

---

## 8. Ollama Availability and Live-Test Execution Status

- Checked `http://127.0.0.1:11434/api/tags`: **unavailable** (`OLLAMA_DOWN`).
- Therefore, `RUN_LIVE_OLLAMA_BASELINE=true` was **not** executed against live `qwen3:4b`. Live-inference execution of the updated test remains **NOT VERIFIED** until Ollama is running locally.

---

## 9. Final Working-Tree Inventory

- **Staged:** `0`
- **Modified tracked:** `77` (`76` pre-existing + `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts`)
- **Untracked:** `48` (`47` from `RELEASE-01.4` + `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md`)
- **Total changed/untracked:** `125`

---

## 10. Updated Commit-Boundary Implications

- `live-ollama-generation-baseline.integration.spec.ts` should be added to **Commit 1** (`fix(ai): isolate evaluation test outputs from tracked artifacts`), bringing Commit 1 from `3` files to **`4` files**.
- `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md` belongs in **Commit 3** (`docs(release): ...`), bringing Commit 3 from `8` files to **`9` files**.
- Commits 2, 4, 5, and 6 are unaffected (`0` overlap).
- A fresh read-only commit-manifest audit should confirm the updated 6-commit manifest before executing commits.

---

## 11. Remaining Limitations and Follow-Up Actions

1. Live execution of `live-ollama-generation-baseline.integration.spec.ts` with `RUN_LIVE_OLLAMA_BASELINE=true` was not run because local Ollama was stopped.
2. `RELEASE-01.3-final-worktree-and-commit-audit.md` and `RELEASE-01.4-commit-preparation-and-boundary-verification.md` (along with the 3 baseline JSONs) still require Prettier formatting before `pnpm format:check` passes repo-wide.
3. Proceed to a fresh read-only commit-manifest update incorporating `RELEASE-01.5` before staging/committing.
