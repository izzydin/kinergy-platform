# ADR-AI-12-001: Evaluation Module Placement, Dataset Storage, and Production Isolation

- **Status:** Accepted
- **Date:** 2026-12-15
- **Milestone:** AI-12.1 — Evaluation Architecture & Contracts

## Context

Kynergy Intelligence requires a structured RAG evaluation framework. We must decide whether to create a new Nx workspace package and/or dedicated PostgreSQL tables, or place evaluation inside existing modules with filesystem-backed datasets and artifacts.

## Decision

1. **Module Placement:** Place pure evaluation contracts, validators, and deterministic metrics in `packages/core/src/ai/domain/evaluation/` (exported via `@kinergy-platform/core`), and evaluation orchestration, adapters, seeders, and report generators in `apps/api/src/ai/evaluation/`.
2. **Dataset & Results Storage:** Store versioned evaluation datasets (`EvaluationDataset`) and immutable run reports (`EvaluationRunReport`) on the filesystem (`apps/api/src/ai/evaluation/corpus/` and `docs/ai/evaluation/runs/`).
3. **Production Isolation:** DB-backed retrieval evaluations seed synthetic `EVALUATION_CORPUS` data into ephemeral `eval-${runId}` tenants in `pgvector` and clean up in `finally`/`afterAll`, never mutating production `KnowledgeDocument`s or writing to `AiConversation*` tables.

## Alternatives Considered

- **Separate Nx package (`packages/ai-eval`):** Rejected as premature; `@kinergy-platform/core` and `apps/api/src/ai/evaluation/` already house evaluation primitives without needing a separate deployment boundary.
- **Dedicated PostgreSQL evaluation tables / separate DB:** Rejected for AI-12 to avoid unnecessary Prisma migrations and maintain Git-tracked, diffable datasets and reports.

## Consequences & Trade-Offs

- **Positive:** Zero Prisma schema changes, zero new Nx build targets, full Git version control over datasets and baseline reports.
- **Trade-Off:** No SQL querying across historical evaluation runs (mitigated by `IEvaluationResultsRepository`, which allows a future DB adapter without changing domain/application layers).
