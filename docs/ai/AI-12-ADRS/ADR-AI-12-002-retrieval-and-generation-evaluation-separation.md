# ADR-AI-12-002: Independent Retrieval and Generation Evaluation Execution

- **Status:** Accepted
- **Date:** 2026-12-15
- **Milestone:** AI-12.1 — Evaluation Architecture & Contracts

## Context

End-to-end RAG evaluation alone cannot distinguish whether an incorrect answer was caused by poor retrieval, context truncation, or LLM synthesis/citation errors.

## Decision

Evaluation execution is partitioned into three independent modes (`RETRIEVAL_ONLY`, `GENERATION_ONLY`, `END_TO_END`) with mode-scoped configuration (`ModeScopedEvaluationConfig`):

- `RETRIEVAL_ONLY` invokes `ISemanticSearchUseCase` without invoking `IGroundedGenerationPort` or `ILLMProviderPort`.
- `GENERATION_ONLY` invokes `IGroundedGenerationPort` using `ControlledContextFixture` without invoking `ISemanticSearchUseCase`.
- `END_TO_END` executes the full chain while preserving intermediate `NormalizedRetrievalResult`, `EvaluationContextSnapshot`, and `NormalizedGenerationResult` artifacts.

## Alternatives Considered

- **End-to-end-only evaluation via `RAGOrchestratorService` or HTTP `AiRAGController`:** Rejected because `RAGOrchestratorService` always invokes `ISemanticSearchUseCase` and couples retrieval failures with generation outcomes.

## Consequences & Trade-Offs

- **Positive:** Clean root-cause attribution per stage; retrieval benchmarks run without GPU LLM inference.
- **Trade-Off:** Requires maintaining both `RetrievalEvaluationCase` / `GenerationEvaluationCase` and `EndToEndEvaluationCase` schemas in `EvaluationCase` discriminated union.
