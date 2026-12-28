# AI-15 — LangSmith Installation, Configuration, and Deployment Guide

**Authoritative Sources:** `.nvmrc`, `package.json`, `apps/api/src/ai/config/ai.config.ts`, `apps/api/src/ai/ai.module.ts`

---

## 1. Installation & Prerequisites

- **Runtime & Package Manager:** Node.js `24` (`.nvmrc`), `pnpm@11.17.0` (`package.json`).
- **SDK Dependency:** `langsmith@0.14.6` (already declared in root `package.json`).
- **Install & Verify Commands:**
  ```powershell
  pnpm install --frozen-lockfile
  pnpm prisma:generate
  pnpm nx test api --testPathPattern="langsmith-e2e-observability-acceptance.spec.ts"
  ```

---

## 2. Environment Variable Reference (`apps/api/src/ai/ai.module.ts` & `ai.config.ts`)

| Variable                                 | Type      | Default                                  | Accepted / Validation Behavior                                                                                                                                                                                                                       | Env Applicability             | Security             |
| ---------------------------------------- | --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------- |
| `AI_LANGSMITH_ENABLED`                   | `boolean` | `false`                                  | Set `'true'` or `'false'`; parsed as `raw === 'false' \|\| raw === false ? false : Boolean(raw)`. Requires `AI_LANGSMITH_API_KEY` when `'true'`.                                                                                                     | Dev / Staging / Prod          | Public flag          |
| `AI_LANGSMITH_API_KEY`                   | `string`  | `undefined`                              | Required if `AI_LANGSMITH_ENABLED=true` or `AI_LANGSMITH_DATASET_SYNC_ENABLED=true`; missing key disables tracing with warning.                                                                                                                      | Secret Manager / Local `.env` | **SECRET**           |
| `AI_LANGSMITH_ENDPOINT`                  | `string`  | `'https://api.smith.langchain.com'`      | Valid HTTP(S) LangSmith collector URL.                                                                                                                                                                                                               | All                           | Internal config      |
| `AI_LANGSMITH_PROJECT`                   | `string`  | `'kinergy-dev'`                          | Project name (`kinergy-dev`, `kinergy-staging`, `kinergy-prod`).                                                                                                                                                                                     | All                           | Internal config      |
| `AI_LANGSMITH_SAMPLE_RATE`               | `number`  | `1.0` (`0.1` in `production` when unset) | Clamped to `[0, 1]`; non-finite values fall back to `0.1` (`production`) or `1.0`.                                                                                                                                                                   | All                           | Public config        |
| `AI_LANGSMITH_INPUTS_ENABLED`            | `boolean` | `false`                                  | Set `'true'` or `'false'`; must remain `'false'` in production.                                                                                                                                                                                      | Dev only                      | **HIGH SENSITIVITY** |
| `AI_LANGSMITH_OUTPUTS_ENABLED`           | `boolean` | `false`                                  | Set `'true'` or `'false'`; must remain `'false'` in production.                                                                                                                                                                                      | Dev only                      | **HIGH SENSITIVITY** |
| `AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS` | `boolean` | `false`                                  | Set `'true'` or `'false'`; enables HMAC-hashed IDs only when explicitly authorized.                                                                                                                                                                  | Dev / Staging                 | **HIGH SENSITIVITY** |
| `AI_LANGSMITH_HMAC_SECRET`               | `string`  | `undefined`                              | Optional HMAC key for `tenant_id_hash` / `actor_id_hash` when `AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=true`.                                                                                                                                         | Secret Manager                | **SECRET**           |
| `AI_LANGSMITH_TIMEOUT_MS`                | `number`  | `3000`                                   | HTTP request timeout in milliseconds.                                                                                                                                                                                                                | All                           | Public config        |
| `AI_LANGSMITH_FLUSH_TIMEOUT_MS`          | `number`  | `2000`                                   | Shutdown flush deadline in milliseconds.                                                                                                                                                                                                             | All                           | Public config        |
| `AI_LANGSMITH_MAX_QUEUE_SIZE`            | `number`  | `500`                                    | Max queued telemetry events before bounded drop.                                                                                                                                                                                                     | All                           | Public config        |
| `AI_LANGSMITH_MAX_RETRIES`               | `number`  | `1`                                      | Max delivery retries per batch/event.                                                                                                                                                                                                                | All                           | Public config        |
| `AI_LANGSMITH_DATASET_SYNC_ENABLED`      | `boolean` | `false`                                  | Strict `'true'` check (`=== true \|\| === 'true'`); gates one-way AI-12 dataset sync CLI.                                                                                                                                                            | Staging / Release             | Controlled flag      |
| `OBSERVABILITY_ENABLED`                  | `boolean` | `undefined` (active unless `'false'`)    | Global kill-switch: `'false'` disables Prometheus (`AiMetricsService`), AI-11 (`AiTracingService`, W3C `CorrelationContext`), **and** LangSmith (`LangSmithRunTracerAdapter`, `LangSmithDatasetSyncAdapter`). Overrides `AI_LANGSMITH_ENABLED=true`. | All                           | Operational switch   |

> [!NOTE]
> `.env.example`, `docker-compose.staging.yml`, and `docker-compose.production.yml` do not currently declare `AI_LANGSMITH_*` keys; defaults from `ai.config.ts` (`false`) apply automatically until explicitly wired.

---

## 3. Safe Configuration Examples

### Local Development (Metadata-Only Tracing Enabled)

```env
AI_LANGSMITH_ENABLED=true
AI_LANGSMITH_API_KEY=<local-dev-langsmith-api-key-placeholder>
AI_LANGSMITH_PROJECT=kinergy-dev
AI_LANGSMITH_SAMPLE_RATE=1.0
AI_LANGSMITH_INPUTS_ENABLED=false
AI_LANGSMITH_OUTPUTS_ENABLED=false
AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false
AI_LANGSMITH_DATASET_SYNC_ENABLED=false
```

### Testing / CI (Strictly Disabled & Secret-Free)

```env
AI_LANGSMITH_ENABLED=false
AI_LANGSMITH_DATASET_SYNC_ENABLED=false
```

### Production Reference _(NOT AUTHORIZED — Requires External Approval)_

```env
# Do NOT enable without Security, AI Platform, and Compliance/BAA sign-off
AI_LANGSMITH_ENABLED=false
AI_LANGSMITH_PROJECT=kinergy-prod
AI_LANGSMITH_SAMPLE_RATE=0.1
AI_LANGSMITH_INPUTS_ENABLED=false
AI_LANGSMITH_OUTPUTS_ENABLED=false
AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false
```

---

## 4. Developer Onboarding Walkthrough

1. Install dependencies: `pnpm install --frozen-lockfile && pnpm prisma:generate`.
2. Configure local `.env` with `AI_LANGSMITH_ENABLED=true`, `AI_LANGSMITH_PROJECT=kinergy-dev`, and a non-prod `AI_LANGSMITH_API_KEY` (keep `INPUTS=false`, `OUTPUTS=false`).
3. Start local Postgres (`pnpm docker:up`) and API (`pnpm dev:api`).
4. Execute a RAG request or scheduling turn; verify `rag.execute` / `scheduling.execute` traces in `kinergy-dev` contain metadata only.
5. Verify fail-open resilience locally without external network calls:
   ```powershell
   pnpm nx test api --testPathPattern="langsmith-e2e-observability-acceptance.spec.ts"
   ```

---

## 5. Configuration Safety & Emergency Rollback

- **Emergency Disablement / Rollback:** Set `AI_LANGSMITH_ENABLED=false` (or remove `AI_LANGSMITH_API_KEY`) and restart the API process. `LangSmithRunTracerAdapter` immediately falls back to `NoopRunTracerAdapter` with zero impact on RAG, Scheduling, AI-12, or Prometheus.

---

## 6. Environment Deployment Model

| Environment                 | Project           | Default Tracing             | Sampling                   | Credentials & Approver                                                                  |
| --------------------------- | ----------------- | --------------------------- | -------------------------- | --------------------------------------------------------------------------------------- |
| **Local Dev**               | `kinergy-dev`     | `false` (`true` opt-in)     | `1.0`                      | Local untracked `.env`; Developer                                                       |
| **Automated CI (`ci.yml`)** | None              | **`false`** (locked)        | `N/A`                      | **Zero secrets**; `pnpm validate` + `ai:eval:ci-tier`                                   |
| **Staging / Test**          | `kinergy-staging` | `false` (controlled opt-in) | `1.0` / `0.1`              | Staging Secret Manager (`EXTERNAL APPROVAL REQUIRED`); DevOps + Security                |
| **Production**              | `kinergy-prod`    | **`false`** (locked)        | `0.1` (`PENDING APPROVAL`) | Prod Secret Manager (`EXTERNAL APPROVAL REQUIRED`); Security + AI Platform + Compliance |

---

## 7. Deployment Prerequisites & Safe Sequence

### Prerequisites (Verified Repository Commands)

- `pnpm install --frozen-lockfile` (`Node 24`, `pnpm@11.17.0`, `langsmith@0.14.6`)
- `pnpm validate` (`format:check`, `lint`, `typecheck`, `test`, `build`)
- `pnpm ai:eval:tier1` & `pnpm ai:eval:ci-tier --tier TIER_1_DETERMINISTIC_PR`
- Security & resilience suites: `langsmith-final-export-enforcement.spec.ts`, `langsmith-adversarial-privacy.spec.ts`, `langsmith-network-resilience.spec.ts`, `langsmith-prometheus-logging-independence.spec.ts`

### 10-Step Safe Deployment Sequence

1. **Pre-deployment review:** Verify commit SHA, baseline `ai-regression-baseline-v1.manifest.json` (`APPROVED`), and `AI_LANGSMITH_ENABLED=false` in prod config.
2. **Configuration validation:** Confirm `AI_LANGSMITH_INPUTS_ENABLED=false`, `AI_LANGSMITH_OUTPUTS_ENABLED=false`, `AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS=false`.
3. **Credential validation (no secret printing):** Verify secret existence in Secret Manager for target non-prod environment only.
4. **Deploy with tracing disabled:** Roll out `apps/api` (`docker-compose.staging.yml` / `docker-compose.production.yml`) with `AI_LANGSMITH_ENABLED=false`.
5. **Verify baseline app health:** Confirm `/health` and Prometheus (`ai_requests_total`) operate normally.
6. **Controlled non-prod activation (staging only, if approved):** Enable `AI_LANGSMITH_ENABLED=true` in staging.
7. **Trace & redaction check:** Confirm metadata-only spans in `kinergy-staging` with zero PII/clinical text.
8. **AI-12 verification:** Run `pnpm ai:eval:tier1`.
9. **Operational health check:** Confirm zero spike in `ai_requests_failed_total` and bounded `LangSmithRunTracerAdapter.getQueueStats()`.
10. **Release approval & evidence retention:** Archive commit SHA, config version (excluding secrets), timestamp, approver record, and CI artifacts.

---

## 8. Rollback Strategy

| Action                               | When to Use                                                                                   | Procedure                                                                                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **1. Emergency Tracing Disablement** | API outage, queue exhaustion, excessive volume, invalid creds, or accidental sensitive export | Set `AI_LANGSMITH_ENABLED=false` (and `AI_LANGSMITH_DATASET_SYNC_ENABLED=false`) and restart/reload API. |
| **2. Revert Configuration**          | Bad `AI_LANGSMITH_SAMPLE_RATE`, project ID, or timeout value                                  | Restore prior Secret Manager / env config version and reload API.                                        |
| **3. Rotate / Revoke Credentials**   | Suspected key exposure or unauthorized project access                                         | Disable tracing, revoke exposed `AI_LANGSMITH_API_KEY` in LangSmith Org, issue new key, re-verify.       |
| **4. Revert Application Code**       | Application/performance/evaluation regression or SDK incompatibility                          | Roll back to prior verified Git commit / container image and re-run `pnpm ai:eval:tier1`.                |

_(Note: Emergency disablement via `AI_LANGSMITH_ENABLED=false` is verified in `langsmith-disabled-and-sampling.spec.ts`; live production rollback has not been executed.)_

---

## 9. Production Authorization Gate Checklist _(All Items Required Before Prod Activation)_

- [ ] Hosting & data residency approved (`Legal / Security`)
- [ ] Provider retention & deletion SLA verified (`Security / LangSmith Admin`)
- [ ] RBAC / SSO access control verified (`Security / IT`)
- [ ] Production project `kinergy-prod` isolated & credential owner assigned (`DevOps / Security`)
- [ ] Production sampling policy (`0.1`) approved (`AI Platform / Security`)
- [ ] Content-capture restriction (`INPUTS=false`, `OUTPUTS=false`) affirmed (`Security / Privacy`)
- [ ] Security, RAG, Scheduling & AI-12 suites passing (`AI Quality`)
- [ ] Incident response & runbook ownership signed off (`SRE / Security`)
- [ ] Explicit written production tracing authorization issued (`Security + AI Platform + Compliance`)
