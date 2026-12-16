# ADR-AI-12-003: Separation of Deterministic Metrics from LLM-as-a-Judge

- **Status:** Accepted
- **Date:** 2026-12-15
- **Milestone:** AI-12.1 — Evaluation Architecture & Contracts

## Context

Retrieval ranking, token budget compliance, and citation reference integrity are mathematically deterministic, whereas answer correctness and semantic claim faithfulness require semantic reasoning.

## Decision

1. **Strict Separation:** `IDeterministicMetricsEngine` (`packages/core/src/ai/domain/evaluation/`) computes pure, deterministic metrics (`Precision@K`, `Recall@K`, `MRR`, `nDCG@K`, `HitRate@K`, context metrics, `CitationValidatorService` reference integrity) with zero LLM dependency.
2. **Provider-Independent Judge:** Semantic faithfulness and answer quality are evaluated separately by `ILLMJudgeAdapter` via `ILLMProviderPort` (never raw Ollama HTTP), using Zod-validated structured outputs and `temperature: 0.0`.
3. **No Opaque Composite Score:** Results are aggregated per `MetricCategory` (`AggregatedMetricSummary`), excluding `NOT_APPLICABLE` and `FAILED` from means, and preserving `ReproducibilitySnapshot` per run.

## Alternatives Considered

- **Single blended quality score or running LLM-as-a-Judge in standard CI:** Rejected because nondeterministic GPU calls break CI reproducibility and hide individual stage regressions.

## Consequences & Trade-Offs

- **Positive:** Deterministic suites run fast and reliably in CI (`pnpm validate`); judge failures never corrupt deterministic metrics.
- **Trade-Off:** Semantic faithfulness coverage requires explicitly gated live runs (`AI_LIVE_EVAL=true`) and periodic human calibration.
