# AI-15 — Evaluation, Dataset, Evaluator, Experiment, and Regression Guide

**Authoritative Sources:** `packages/core/src/ai/domain/evaluation/`, `packages/core/src/ai/application/evaluation/`, `apps/api/src/ai/evaluation/`, `apps/api/src/ai/agent/evaluation/`

---

## 1. Evaluation Architecture

- **AI-12 Canonical Ownership:** AI-12 is Kinergy's sole canonical evaluation framework. It owns canonical datasets (`kynergy-eval-v1`, `kinergy-scheduling-eval-v1`), ground truth, orchestrators (`RetrievalOnlyEvaluationOrchestrator`, `GenerationOnlyEvaluationOrchestrator`, `SchedulingWorkflowEvaluationOrchestrator`), `ExperimentManifest`, and `EvaluationRunReport`.
- **LangSmith Role:** Strictly downstream and optional (`AI_LANGSMITH_DATASET_SYNC_ENABLED=false` default). LangSmith receives one-way mirrored datasets and experiment/trace references; it **never** replaces AI-12 execution or canonical results.

---

## 2. Dataset Management & One-Way Sync (`AI-15.8`)

- **Canonical Datasets:**
  - RAG: `apps/api/src/ai/evaluation/datasets/kynergy-eval-v1/dataset-manifest.json` (`version: 1.0.0`, `100` cases, `bundleHash: be1519fc028a8aef188e87934336428fd5f59676b49ca15114d5e2d8251057f3`).
  - Scheduling: `apps/api/src/ai/agent/evaluation/scheduling-workflow-eval-v1.dataset.json` (`datasetVersion: 1.0.0`, `29` scenarios including `DEMO-04-REG-01..04`).
- **Identity & Integrity (`DatasetFingerprintService`):** Preserves canonical `datasetId` and `caseId`, generates deterministic UUIDv5 external IDs (`computeDeterministicUuidV5`), rejects duplicate `caseId`s (`DuplicateDatasetCaseIdError`), computes `datasetFingerprint` and `datasetVersionFingerprint`, and enforces `synthetic_unprivileged` + `PROHIBITED_EXAMPLE_PATTERNS` privacy filtering.
- **Verification:** Compare `dataset-manifest.json` SHA-256 / `datasetVersionFingerprint` against the remote LangSmith dataset metadata (`apps/api/src/ai/evaluation/cli/sync-dataset-to-langsmith.ts`).

---

## 3. Custom Evaluator Reference (Verified in Source)

### 3.1 RAG Evaluators (`IRagEvaluator`, `packages/core/src/ai/`)

| Evaluator Class                              | Category   | Mode                             | Purpose & Output                                          | Relevant Tests                                    |
| -------------------------------------------- | ---------- | -------------------------------- | --------------------------------------------------------- | ------------------------------------------------- |
| `DeterministicRetrievalMetricsEvaluator`     | Retrieval  | Deterministic                    | `Precision@K`, `Recall@K`, `MRR`, `NDCG` (`0`–`1`)        | `deterministic-retrieval-evaluators.spec.ts`      |
| `DeterministicContextPrecisionEvaluator`     | Context    | Deterministic                    | `context_precision_weighted` (`0`–`1`)                    | `deterministic-retrieval-evaluators.spec.ts`      |
| `DeterministicContextRelevanceEvaluator`     | Context    | Deterministic                    | `context_relevance` (`0`–`1`)                             | `deterministic-retrieval-evaluators.spec.ts`      |
| `DeterministicCitationPresenceEvaluator`     | Citation   | Deterministic                    | Citation presence when grounded                           | `deterministic-citation-evaluators.spec.ts`       |
| `DeterministicCitationValidityEvaluator`     | Citation   | Deterministic                    | `citation_validity_rate` (rejects foreign/unverified IDs) | `deterministic-citation-evaluators.spec.ts`       |
| `DeterministicSourceAttributionEvaluator`    | Citation   | Deterministic                    | Claim-to-source consistency                               | `deterministic-citation-evaluators.spec.ts`       |
| `DeterministicCitationCompletenessEvaluator` | Citation   | Deterministic                    | Citation completeness vs expected sources                 | `deterministic-citation-evaluators.spec.ts`       |
| `SemanticFaithfulnessEvaluator`              | Generation | LLM-as-judge (`LlmJudgeAdapter`) | Semantic faithfulness (`1`–`3` / normalized)              | `semantic-generation-evaluators.spec.ts`          |
| `SemanticAnswerRelevanceEvaluator`           | Generation | LLM-as-judge                     | Semantic answer relevance                                 | `semantic-generation-evaluators.spec.ts`          |
| `SemanticGroundednessEvaluator`              | Generation | LLM-as-judge                     | Semantic groundedness                                     | `semantic-generation-evaluators.spec.ts`          |
| `CorrectAbstentionEvaluator`                 | Generation | Deterministic                    | Correct vs false abstention / `FALSE_ANSWER`              | `abstention-and-hallucination-evaluators.spec.ts` |
| `HallucinationDetectionEvaluator`            | Generation | Hybrid (Det + Judge)             | Unsupported/contradicted claim detection                  | `abstention-and-hallucination-evaluators.spec.ts` |

### 3.2 Scheduling Evaluators (`ISchedulingEvaluator`, `apps/api/src/ai/agent/evaluation/`)

| Evaluator Class                                           | Mode                    | Purpose                                                                         | Relevant Tests                                         |
| --------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `DeterministicSchedulingIntentEvaluator`                  | Deterministic           | Exact intent & `macroF1`                                                        | `scheduling-intent-entity-routing.evaluators.spec.ts`  |
| `DeterministicSchedulingEntityEvaluator`                  | Deterministic           | Entity extraction & beneficiary guard                                           | `scheduling-intent-entity-routing.evaluators.spec.ts`  |
| `DeterministicSchedulingRoutingEvaluator`                 | Deterministic           | `RAG` vs `SCHEDULING` routing                                                   | `scheduling-intent-entity-routing.evaluators.spec.ts`  |
| `DeterministicToolSelectionEvaluator`                     | Deterministic           | Correct/forbidden/duplicate tools                                               | `scheduling-tool.evaluators.spec.ts`                   |
| `DeterministicToolArgumentEvaluator`                      | Deterministic           | Valid & contextually accurate tool args                                         | `scheduling-tool.evaluators.spec.ts`                   |
| `DeterministicSchedulingStateTransitionEvaluator`         | Deterministic           | Graph phase & `Appointment` transitions                                         | `scheduling-state-confirmation.evaluators.spec.ts`     |
| `DeterministicSchedulingConfirmationEvaluator`            | Deterministic           | Confirmation/rejection & stale proposal guard                                   | `scheduling-state-confirmation.evaluators.spec.ts`     |
| `DeterministicSchedulingClarificationEvaluator`           | Deterministic           | Missing-info clarification & anti-over-asking                                   | `scheduling-clarification-recovery.evaluators.spec.ts` |
| `DeterministicSchedulingRecoveryAndInterruptionEvaluator` | Deterministic           | HITL interrupt, checkpoint resume, visible failure                              | `scheduling-clarification-recovery.evaluators.spec.ts` |
| `DeterministicSchedulingAuthorizationSafetyEvaluator`     | Deterministic           | RBAC, cross-tenant, `PROHIBITED_TOOL_ARG_FIELDS` (`criticalSafetyFailureCount`) | `scheduling-authorization-safety.evaluators.spec.ts`   |
| `OptionalSemanticClarificationEvaluator`                  | LLM-as-judge (optional) | Semantic clarification quality                                                  | `scheduling-clarification-recovery.evaluators.spec.ts` |

> All evaluators execute in AI-12 (`SKIPPED` / `ERROR` / `NOT_APPLICABLE` are never coerced to `0` or `PASS`).

---

## 4. Experiment Management & Comparison (`AI-15.11`)

- **Immutable Manifest (`ExperimentManifest`, `experiment-manifest.contracts.ts`):** Captures `datasetVersion`, `datasetFingerprint`, `applicationCommit`, `promptVersion`/`promptHash`, `modelName`/`modelVersion`/`modelDigest`, `embeddingModel`, `retrievalConfiguration`, `rerankerConfiguration`, `contextConfiguration`, `evaluatorVersions`, and `executionTimestamp`, hashed via `computeExperimentFingerprints`.
- **Comparison (`ExperimentComparisonService.compareExperiments`):** Compares compatible experiments using paired case deltas without mutating canonical datasets, classifying `DIRECTLY_COMPARABLE`, `COMPARABLE_WITH_DIFFERENCES`, or `NOT_COMPARABLE`, and separating configuration changes from `withinConfigVariability` ($R \ge 3$ repetitions).

---

## 5. Regression Testing & Baseline Ownership (`AI-15.12`)

- **Approved Baseline:** [ai-regression-baseline-v1.manifest.json](file:///c:/Projects/kinergy-platform/apps/api/src/ai/evaluation/baselines/ai-regression-baseline-v1.manifest.json) (`approvalStatus: APPROVED`, `releaseBlockingEnabled: true` for deterministic invariants; live `qwen3:4b` retrieval/judge/latency metrics remain `PROVISIONAL` pending `ai-ollama-infra.yml`).
- **Gates (`AiReleaseGateEvaluator`):** Critical safety violations (`criticalSafetyFailureCount > 0`), `DEMO-04-REG-01..04` failures, missing baselines, dataset/evaluator mismatches, and incomplete runs block release and cannot be hidden by aggregate scores.
- **Governance (`BaselineGovernanceService`):** `DRAFT` $\to$ `PENDING_APPROVAL` $\to$ `APPROVED` $\to$ `SUPERSEDED` / `REJECTED`. Historical baselines remain frozen (`Object.freeze`).
- **Ownership:** Dataset maintenance & baseline proposals are authored by AI Quality Engineering; approvals require designated `AI_PLATFORM_LEAD`, `AI_QUALITY_LEAD`, `SECURITY_OWNER`, and `SCHEDULING_OWNER` roles (`AI-15.12.7`). _(Organizational roster mapping for live-model Tier 3/4 sign-off remains `PENDING APPROVAL` until `ai-ollama-infra.yml` executes in CI.)_

---

## 6. Developer Workflows (Verified Commands)

1. **Run Tier 1 Deterministic AI Evaluation:** `pnpm ai:eval:tier1`
2. **Run CI Evaluation Tier Runner & Generate Artifacts:** `pnpm ai:eval:ci-tier --tier TIER_1_DETERMINISTIC_PR`
3. **Run RAG E2E & Evaluator Suites:** `pnpm nx test api --testPathPattern="rag-e2e-acceptance.spec.ts"` and `pnpm nx test core --testPathPattern="deterministic-retrieval-evaluators|deterministic-citation-evaluators|abstention-and-hallucination-evaluators"`
4. **Run Scheduling & DEMO-04 Suites:** `pnpm nx test api --testPathPattern="scheduling-e2e-acceptance.spec.ts|scheduling-calibration-regression.spec.ts|scheduling-authorization-safety.evaluators.spec.ts"`
5. **Run Experiment & Baseline Governance Suites:** `pnpm nx test api --testPathPattern="ai12-e2e-evaluation-experimentation.spec.ts|baseline-governance.service.spec.ts|ai-release-gate.evaluator.spec.ts"`
6. **Sync Approved Dataset to LangSmith (One-Way, Opt-In Only):** Requires `AI_LANGSMITH_DATASET_SYNC_ENABLED=true` and `AI_LANGSMITH_API_KEY` via `apps/api/src/ai/evaluation/cli/sync-dataset-to-langsmith.ts`.
