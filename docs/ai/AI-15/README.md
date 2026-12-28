# AI-15 — LangSmith Observability, Evaluation, and Regression Testing

This directory contains the consolidated operator and developer documentation for Kinergy's AI-15 LangSmith integration, AI-12 evaluation extensions, experimentation, and automated CI regression gates.

> [!IMPORTANT]
> **Production Telemetry Locked Disabled by Default:** `AI_LANGSMITH_ENABLED=false`, `AI_LANGSMITH_INPUTS_ENABLED=false`, `AI_LANGSMITH_OUTPUTS_ENABLED=false`, and `AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false` (`apps/api/src/ai/config/ai.config.ts`). Do **not** enable production tracing without explicit Security, AI Platform, and Compliance approvals.

## Documentation Index

1. [AI-15-architecture-and-trace-reference.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-architecture-and-trace-reference.md) — LangSmith role vs Prometheus/AI-11 & AI-12, hexagonal adapter boundaries, correlation, async queue, RAG 13-span & LangGraph trace topology.
2. [AI-15-configuration-and-deployment-guide.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-configuration-and-deployment-guide.md) — Installation (`Node 24`, `pnpm@11.17.0`, `langsmith@0.14.6`), `AI_LANGSMITH_*` & `OBSERVABILITY_ENABLED` reference, deployment sequence, rollback, and production authorization gate.
3. [AI-15-evaluation-and-regression-guide.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-evaluation-and-regression-guide.md) — AI-12 dataset sync, custom RAG & scheduling evaluators, experiment manifests, and CI release gates.
4. [AI-15-security-runbook-and-troubleshooting.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15-security-runbook-and-troubleshooting.md) — Privacy/redaction boundary, governance approvals register, operational runbook, and troubleshooting.

## Audit, Design & Assessment Records

- [AI-15.14.0-documentation-and-production-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.0-documentation-and-production-readiness-audit.md)
- [AI-15.14.1-documentation-and-governance-design.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.1-documentation-and-governance-design.md)
- [AI-15.14.2-architecture-installation-and-configuration-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.2-architecture-installation-and-configuration-report.md)
- [AI-15.14.3-trace-and-instrumentation-documentation-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.3-trace-and-instrumentation-documentation-report.md)
- [AI-15.14.4-security-and-production-governance-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.4-security-and-production-governance-report.md)
- [AI-15.14.5-evaluation-and-regression-documentation-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.5-evaluation-and-regression-documentation-report.md)
- [AI-15.14.6-operational-runbook-and-troubleshooting-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.6-operational-runbook-and-troubleshooting-report.md)
- [AI-15.14.7-deployment-and-rollback-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.7-deployment-and-rollback-report.md)
- [AI-15.14.8-documentation-quality-and-readiness-verification.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14.8-documentation-quality-and-readiness-verification.md)
- [AI-15.14-final-release-readiness-assessment.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.14/AI-15.14-final-release-readiness-assessment.md)

## Post-Assessment Remediation (`AI-15.15`)

- [AI-15.15.0-remediation-audit.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.0-remediation-audit.md) — Read-only remediation audit (`READY WITH CONDITIONS`).
- [AI-15.15.1-documentation-remediation-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.1-documentation-remediation-report.md) — Documentation cleanup & discoverability (`COMPLETE`).
- [AI-15.15.2-prometheus-queue-metrics-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.2-prometheus-queue-metrics-report.md) — Prometheus LangSmith queue metrics (`COMPLETE`).
- [AI-15.15.3-live-ollama-tier3-tier4-evaluation-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.3-live-ollama-tier3-tier4-evaluation-report.md) — Live `qwen3:4b` Tier 3/4 baseline execution (`BLOCKED` — requires running Ollama / GitHub Actions `ai-ollama-infra.yml`).
- [AI-15.15.4-regression-operational-validation-report.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.4-regression-operational-validation-report.md) — Combined remediation regression & operational validation (`VALIDATION INCOMPLETE`).
- [AI-15.15.F-final-remediation-closure-assessment.md](file:///c:/Projects/kinergy-platform/docs/ai/AI-15/AI-15.15/AI-15.15.F-final-remediation-closure-assessment.md) — Final AI-15.15 closure assessment (`INCOMPLETE` — `BLK-EVAL-01` blocked; production tracing `NOT APPROVED`).
