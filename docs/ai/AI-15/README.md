# AI-15 — LangSmith Observability, Evaluation, and Regression Testing

This directory contains the consolidated operator and developer documentation for Kinergy's AI-15 LangSmith integration, AI-12 evaluation extensions, experimentation, and automated CI regression gates.

> [!IMPORTANT]
> **Production Telemetry Locked Disabled by Default:** `AI_LANGSMITH_ENABLED=false`, `AI_LANGSMITH_INPUTS_ENABLED=false`, `AI_LANGSMITH_OUTPUTS_ENABLED=false`, and `AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false` (`apps/api/src/ai/config/ai.config.ts`). Do **not** enable production tracing without explicit Security, AI Platform, and Compliance approvals.

## Documentation Index

1. [AI-15-architecture-and-trace-reference.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-architecture-and-trace-reference.md) — LangSmith role vs Prometheus/AI-11 & AI-12, hexagonal adapter boundaries, correlation, async queue, RAG 13-span & LangGraph 14-node trace topology.
2. [AI-15-configuration-and-deployment-guide.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-configuration-and-deployment-guide.md) — Installation (`Node 24`, `pnpm@11.17.0`, `langsmith@0.14.6`), complete `AI_LANGSMITH_*` environment-variable reference, safe examples, developer onboarding, and rollback.
3. `AI-15-evaluation-and-regression-guide.md` _(scheduled in AI-15.14.3)_ — AI-12 dataset sync, custom evaluators, experiment manifests, and CI release gates.
4. `AI-15-security-runbook-and-troubleshooting.md` _(scheduled in AI-15.14.4)_ — Privacy/redaction boundary, operational runbook, and troubleshooting.

## Audit & Design Records

- [AI-15.14.0-documentation-and-production-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.0-documentation-and-production-readiness-audit.md)
- [AI-15.14.1-documentation-and-governance-design.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.1-documentation-and-governance-design.md)
