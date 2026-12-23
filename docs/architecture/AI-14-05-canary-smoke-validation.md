# AI-14.5.1 — Controlled Canary Deployment and Smoke Validation Report

**Document ID:** `AI-14-05-canary-smoke-validation`  
**Date:** 2026-12-22  
**Execution Status:** **`BLOCKED` (Pre-Execution Gate Not Met — Canary Deployment & Activation Halted)**  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged; no canary or production activation performed)  
**Git HEAD:** `34a901e02a1d858914bc5762c2468aba9b09ced1` _(with uncommitted AI-13/AI-14 working tree changes; not yet committed/tagged as an immutable release artifact)_

---

## 1. Gate Assessment Summary

AI-14.5.1 requires that all mandatory canary prerequisites in [AI-14-production-prerequisite-register.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-production-prerequisite-register.md) be **`VERIFIED`**, that an approved isolated canary environment exist, and that explicit operational approval be granted prior to activating `AI_LANGGRAPH_ENABLED=true`.

Because those prerequisites remain **`BLOCKED`** or **`OPEN`**, **canary deployment and smoke validation were NOT executed**, and `AI_LANGGRAPH_ENABLED` remains `false`.

---

## 2. Unmet Mandatory Prerequisites (Blocking AI-14.5.1)

| Prerequisite ID                 | Current Status | Blocking Gap                                                                                                                                                                                                                                             |
| ------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PREREQ-INFRA-01`               | `BLOCKED`      | Target production/canary hosting platform, replica count, ingress TLS, and secret manager are unverified (no cloud/cluster IaC in repo).                                                                                                                 |
| `PREREQ-INFRA-02`               | `BLOCKED`      | Dedicated production/canary GPU/Ollama capacity for `qwen3:4b` + `bge-m3:latest` is unprovisioned and unbenchmarked (`AI-14-01-capacity-verification.md` = `BLOCKED`).                                                                                   |
| `PREREQ-INFRA-03..04`           | `OPEN`         | API-to-Ollama TLS/timeouts, API RAM headroom, secret injection, and `STORAGE_PROVIDER=s3` not verified in target environment.                                                                                                                            |
| `PREREQ-DB-01..03`              | `OPEN`         | Target production/canary PostgreSQL host, `prisma migrate deploy`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` health probe, and pool sizing not verified on target DB (only local Docker `:5434` rehearsed in `AI-14-02-migration-rehearsal-report.md`). |
| `PREREQ-OBS-01..04`             | `OPEN`         | No HTTP `/metrics` scrape endpoint exposed yet; Prometheus scraping, Grafana dashboard live data, Alertmanager delivery, and `OUTCOME_UNKNOWN` alert firing not verified in target environment.                                                          |
| `PREREQ-CANARY-01`              | `BLOCKED`      | Server-side allowlist controls (`AI_LANGGRAPH_CANARY_TENANT_IDS` / `USER_IDS`) are implemented and unit-tested (`ai-14-4-canary-controls.spec.ts`), but no isolated canary deployment target or approved canary cohort exists.                           |
| `PREREQ-CANARY-02`              | `OPEN`         | Baseline production deployment with `AI_LANGGRAPH_ENABLED=false` has not been executed.                                                                                                                                                                  |
| **Release Artifact & Approval** | `OPEN`         | Working tree changes are uncommitted (`git status --short` dirty); no immutable CI image tag/digest or operator approval exists.                                                                                                                         |

---

## 3. Executed Scenarios & Database / Metrics Evidence

- **Executed Canary Scenarios:** **None** (halted at pre-execution gate; no synthetic or local staging runs substituted for canary evidence).
- **Database Mutations:** **None** (no production or canary database touched).
- **Operator Approvals:** **None** (pending `AI-14.1`–`AI-14.4` completion).

---

## 4. Required Actions to Unblock AI-14.5.1

1. Commit and CI-build an immutable release artifact (`kinergy-api:${VERSION}`, `kinergy-web:${VERSION}`) via `.github/workflows/ci.yml`.
2. Obtain infrastructure-owner inputs and provision the isolated canary environment, PostgreSQL cluster, dedicated Ollama GPU host, and Prometheus/Alertmanager stack (`PREREQ-INFRA-*`, `PREREQ-DB-*`, `PREREQ-OBS-*`).
3. Expose and secure the `/metrics` HTTP endpoint for `AiMetricsService.renderPrometheusMetrics()` (`PREREQ-OBS-01`).
4. Transition all mandatory `PREREQ-*` items in `AI-14-production-prerequisite-register.md` to `VERIFIED` with linked evidence.
5. Obtain explicit operator approval for the canary tenant/user allowlist (`AI_LANGGRAPH_CANARY_TENANT_IDS`) and re-run AI-14.5.1 against the isolated canary deployment.
