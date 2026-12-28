# AI-15 — LangSmith Security, Governance, Runbook, and Troubleshooting

**Authoritative Sources:** `apps/api/src/ai/observability/langsmith-payload-sanitizer.ts`, `langsmith-metadata.schema.ts`, `langsmith-run-tracer.adapter.ts`, `apps/api/src/ai/config/ai.config.ts`, `apps/api/src/ai/ai.module.ts`

---

## 1. Security Architecture & Dual Fail-Safe Model

Kinergy separates **application reliability** from **telemetry safety**:

- **Application Behavior = Fail-Open:** LangSmith SDK, auth (`401`), rate-limit (`429`), timeout, or queue errors never fail RAG or scheduling requests (`LangSmithRunTracerAdapter` + `LangSmithDeliveryQueue`).
- **Telemetry Export = Fail-Closed:** If `LangSmithPayloadSanitizer` rejects metadata, inputs, outputs, or circular objects, the telemetry event is **dropped** rather than exported unsafely.

### Export-Boundary Controls (AI-15.6)

- **Metadata Allowlisting:** Only static keys in `ALLOWED_LANGSMITH_METADATA_KEYS` (`langsmith-metadata.schema.ts`, max `64` keys, `16_384` bytes/event) are exported; unknown keys are discarded.
- **Input/Output Restrictions:** `AI_LANGSMITH_INPUTS_ENABLED=false` and `AI_LANGSMITH_OUTPUTS_ENABLED=false` by default (`ai.config.ts`). Production content capture is **not authorized**.
- **PII, Clinical & State Redaction:** Strips client names, emails, phones, `lsv2_*` secrets, Bearer tokens, Postgres credentials, clinical/SOAP text, raw graph state, and tool payloads. Native `@langchain/core` callbacks are suppressed in `LangGraphRuntimeAdapter.invoke`.
- **Tenant Isolation:** Raw `tenantId` / `userId` are never exported; HMAC hashing (`AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS`) is `false` by default.

---

## 2. LangSmith Project Separation

| Project           | Environment       | Access & Credentials                                            | Trace-Data Restrictions                                                          | Verification Status                                                        |
| ----------------- | ----------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `kinergy-dev`     | Local / Dev       | Dev-only non-prod `AI_LANGSMITH_API_KEY`; developers            | Synthetic/dev tenants only; metadata-only default                                | Default string in `ai.config.ts`; remote org unverified                    |
| `kinergy-staging` | Testing / Staging | Staging secret in CI/vault; **never** exposed to `pull_request` | Synthetic/staging corpus only                                                    | `EXTERNAL APPROVAL REQUIRED` (unprovisioned)                               |
| `kinergy-prod`    | Production        | Dedicated prod secret (`EXTERNAL APPROVAL REQUIRED`)            | Strict metadata-only (`INPUTS=false`, `OUTPUTS=false`, `ALLOW_HASHED_IDS=false`) | `EXTERNAL APPROVAL REQUIRED` (unprovisioned; `AI_LANGSMITH_ENABLED=false`) |

---

## 3. Credential Management

- **Storage:** Never commit API keys or HMAC secrets to Git, `.env.example`, or CI logs. Use Secret Manager for staging/prod and untracked `.env` for local dev.
- **CI/CD Injection:** `ci.yml` runs secret-free (`AI_LANGSMITH_ENABLED=false`). Only protected `workflow_dispatch` / release environments may inject `AI_LANGSMITH_API_KEY`.
- **Rotation & Revocation:** Rotate keys on schedule or suspected exposure by issuing a new environment-scoped LangSmith key, updating Secret Manager, restarting API pods, and revoking the old key in LangSmith Org settings.
- **Exposure Response:** Immediately set `AI_LANGSMITH_ENABLED=false` (or unset `AI_LANGSMITH_API_KEY`), revoke the exposed key, and audit recent traces.

---

## 4. Production Tracing & Sampling Policy

- **Default State:** `AI_LANGSMITH_ENABLED=false` (`ai.config.ts`). Production activation requires explicit Security, AI Platform, and Compliance sign-off.
- **Emergency Disablement:** Set `AI_LANGSMITH_ENABLED=false` and restart/reload API; `NoopRunTracerAdapter` halts outbound telemetry immediately.
- **Sampling (`langsmith-run-tracer.adapter.ts`, `ai.module.ts`):**
  - Mechanism: **Probabilistic** (`sampleRandom() < langsmithSampleRate`) evaluated once at root span creation and propagated via `preSampled` to child spans (preventing orphaned child spans).
  - Implemented Defaults: `1.0` (100%) in non-production when unset; `0.1` (10%) in `NODE_ENV=production` when `AI_LANGSMITH_SAMPLE_RATE` is unset (clamped `[0, 1]`).
  - **Proposed Production Rate (`0.1`):** **`PENDING APPROVAL`** — not an approved production policy until signed off.
  - **Critical Errors & Evaluation:** Prometheus (`AiMetricsService`) and `StructuredAiLoggerService` record 100% of errors regardless of LangSmith sampling; AI-12 evaluations run deterministically offline.

---

## 5. Retention & Deletion Policy _(Unresolved Production Blocker)_

- **Retention Duration & Provider Controls:** **`UNRESOLVED — EXTERNAL APPROVAL REQUIRED`**. LangSmith Cloud organization retention windows, backup policies, and DSAR/deletion SLAs have **not** been contractually or technically verified in a live LangSmith Cloud org.
- **Mitigation:** Under strict metadata-only defaults (`INPUTS=false`, `OUTPUTS=false`, `ALLOW_HASHED_IDS=false`), no client PII or clinical records leave Kinergy.

---

## 6. External Approvals Register

| Decision Required                     | Technical & Security Impact                      | Required Approver                       | Current Status       | Evidence Required for Closure                                                      |
| ------------------------------------- | ------------------------------------------------ | --------------------------------------- | -------------------- | ---------------------------------------------------------------------------------- |
| LangSmith hosting & data residency    | Determines US/EU/self-hosted endpoint            | Security + Legal/Compliance             | `PENDING`            | Signed residency approval                                                          |
| BAA applicability & execution         | Governs clinical/health adjacent metadata        | Legal / Compliance                      | `PENDING`            | Executed BAA or formal non-PHI waiver                                              |
| Retention & deletion SLA              | Governs trace lifecycle & DSAR compliance        | Security + LangSmith Admin              | `PENDING`            | Verified org retention config & deletion SOP                                       |
| RBAC / SSO access control             | Prevents unauthorized trace access               | Security + IT/Platform                  | `PENDING`            | SSO/RBAC audit screenshot/config                                                   |
| Prod project & credential ownership   | Isolates `kinergy-prod` & `AI_LANGSMITH_API_KEY` | DevOps + Security                       | `PENDING`            | Secret Manager entry & owner record                                                |
| Production tracing & sampling (`0.1`) | Enables live prod telemetry export               | Security + AI Platform Lead             | `PENDING`            | Signed prod activation ticket                                                      |
| Input/output capture (`false`)        | Must remain disabled in prod                     | Security + Privacy Lead                 | `LOCKED FALSE`       | Explicit policy exception if ever changed                                          |
| AI-12 baseline ownership              | Governs CI release-blocking baselines            | AI Platform/Quality/Security/Scheduling | `PARTIALLY APPROVED` | Deterministic baseline `APPROVED`; live Tier 3/4 `ai-ollama-infra.yml` run pending |

---

## 7. Troubleshooting Reference

### 7.1 Configuration Issues

- **Tracing unexpectedly disabled / Missing API key (`LangSmithRunTracerAdapter` warn `AI_LANGSMITH_ENABLED=true but AI_LANGSMITH_API_KEY is missing`):** Verify `AI_LANGSMITH_ENABLED=true` and `AI_LANGSMITH_API_KEY` is set in non-PR environments; remember `DEFAULT_AI_CONFIG.langsmithEnabled` is `false`.
- **Invalid credentials (`401`):** Replace `AI_LANGSMITH_API_KEY` with a valid environment-scoped key (`kinergy-dev` vs `kinergy-staging`). **Never** disable `LangSmithPayloadSanitizer` or fall back to production keys.
- **Invalid env vars / Dev-Prod mismatch:** Ensure boolean flags are strictly `'true'` or `'false'` (`apps/api/src/ai/ai.module.ts`), `AI_LANGSMITH_SAMPLE_RATE` is within `[0, 1]`, and `AI_LANGSMITH_PROJECT` matches the environment.

### 7.2 Trace Delivery Issues

- **Traces not appearing / Delayed delivery / Timeout (`3000 ms`):** Check `AI_LANGSMITH_ENABLED`, `AI_LANGSMITH_SAMPLE_RATE`, and `AI_LANGSMITH_ENDPOINT` reachability. Delivery is asynchronous (`LangSmithDeliveryQueue`, `1` retry).
- **Queue overflow / Shutdown before drain (`500` items, `2 MB`, `16 KB`/event):** Excess or oversized events are dropped deterministically to protect API memory; `OnModuleDestroy` bounds flush to `2000 ms` (`AI_LANGSMITH_FLUSH_TIMEOUT_MS`).
- **Rate limiting (`429`) / API unavailable (`ECONNREFUSED` / `503`):** Business execution continues fail-open; inspect `LangSmithRunTracerAdapter.getQueueStats()` (`failedCount`, `droppedCount`) and `getInternalErrorCount()`.

### 7.3 Instrumentation & Correlation Issues

- **Missing root/child spans or broken parent-child:** Verify `runInSpan` / `startSpan` receives parent context via `AiRunContextStore` (`AsyncLocalStorage`) and `AI_LANGSMITH_SAMPLE_RATE` is sampled once at root (`preSampled`).
- **Missing correlation IDs:** Confirm `CorrelationContext` (`request_id`, `correlation_id`) and `TraceContext` (`w3c_trace_id`) middleware ran before AI invocation.
- **Expected HITL Interruptions (`INTERRUPTED`):** `NEEDS_CLARIFICATION` and `AWAITING_CONFIRMATION` are normal workflow suspensions, **not** incidents.

### 7.4 Security & Evaluation Issues

- **Rejected payload / Sanitization failure:** `LangSmithPayloadSanitizer` drops unknown keys or malformed inputs fail-closed (`getInternalErrorCount()` increments). Never bypass the allowlist to restore a dropped span.
- **Dataset sync failure / Version mismatch:** Ensure `AI_LANGSMITH_DATASET_SYNC_ENABLED=true` and compare `dataset-manifest.json` SHA-256 (`datasetVersionFingerprint`) against AI-12.
- **Evaluator / CI gate failure:** Inspect `artifacts/ai-eval/<tier>/execution-summary.json` and `regression-comparison.json`; distinguish `INFRASTRUCTURE_FAILURE` / `EVALUATOR_ERROR` from `EVALUATION_REGRESSION` and `criticalSafetyFailureCount`.

---

## 8. Operational Health Indicators & Signal Gaps

- **Authoritative Application Monitoring (AI-11 Prometheus, `ai-metrics.types.ts`):**
  - RAG & Request Health: `ai_requests_total`, `ai_requests_failed_total`, `ai_request_duration_ms`, `ai_retrieval_duration_ms`, `ai_generation_duration_ms`, `ai_provider_errors_total`, `ai_provider_timeouts_total`.
  - Scheduling Health: `ai_scheduling_tool_calls_total`, `ai_scheduling_tool_duration_ms`, `ai_scheduling_operations_total`, `ai_scheduling_security_events_total`.
- **LangSmith Telemetry Health (In-Process Only — Gap Noted):**
  - `LangSmithRunTracerAdapter.isEnabled()`, `getInternalErrorCount()`, and `getQueueStats()` (`depth`, `queuedBytes`, `droppedCount`, `deliveredCount`, `failedCount`).
  - **Operational Gap:** Dedicated Prometheus gauges/counters for LangSmith queue depth and dropped telemetry are **not** currently registered in `AI_METRIC_NAMES`; operators inspect structured warnings and in-process stats until added.

---

## 9. Incident Response & Emergency Controls

### Incident Procedures

- **LangSmith Outage / Queue Exhaustion (Severity: Low–Medium, Zero App Impact):** Confirm RAG/Scheduling Prometheus metrics (`ai_requests_total`, `ai_requests_failed_total`) remain healthy; no emergency app rollback required.
- **Credential Compromise / Accidental Sensitive Export / Unauthorized Prod Activation (Severity: Critical):**
  1. **Immediate Containment:** Set `AI_LANGSMITH_ENABLED=false` (and `AI_LANGSMITH_DATASET_SYNC_ENABLED=false`) and restart/reload API.
  2. **Revoke & Rotate:** Revoke the compromised `AI_LANGSMITH_API_KEY` in LangSmith Org settings, issue a new scoped key in Secret Manager, and audit `langsmith-payload-sanitizer.ts` / outbound logs.
  3. **Verify Recovery:** Run `pnpm nx test api --testPathPattern="langsmith-e2e-observability-acceptance.spec.ts"` and confirm RAG/Scheduling + Prometheus remain operational.
- **Evaluation Regression Blocking Release:** Do not weaken thresholds; inspect `CiRegressionReporter` output or invoke explicit `GateOverrideRecord` (`<= 7` days, named approver, `auditRef`) per `AI-15.12.7`.

---

## 10. Operational Responsibilities

| Responsibility                                 | Proposed Owner                      | Current Status                                    |
| ---------------------------------------------- | ----------------------------------- | ------------------------------------------------- |
| AI-11 Prometheus & API availability monitoring | SRE / Platform Operations           | Active (`AI-11.10` runbooks)                      |
| LangSmith credentials & Secret Manager         | DevOps + Security Owner             | `UNASSIGNED_EXTERNAL_APPROVAL` (for prod)         |
| Security & privacy incident response           | Security Owner                      | Active policy (`AI-15.6`)                         |
| AI-12 evaluation & regression triage           | AI Quality Engineering              | Active (`AI-15.12`)                               |
| Production tracing activation approval         | Security + AI Platform + Compliance | `PENDING APPROVAL` (`AI_LANGSMITH_ENABLED=false`) |
| Runbook maintenance                            | AI Platform & SRE                   | Active (`AI-15.14`)                               |

---

## 7. Troubleshooting Reference

### 7.1 Configuration Issues

- **Tracing unexpectedly disabled / Missing API key (`LangSmithRunTracerAdapter` warn `AI_LANGSMITH_ENABLED=true but AI_LANGSMITH_API_KEY is missing`):** Verify `AI_LANGSMITH_ENABLED=true` and `AI_LANGSMITH_API_KEY` is set in non-PR environments; remember `DEFAULT_AI_CONFIG.langsmithEnabled` is `false`.
- **Invalid credentials (`401`):** Replace `AI_LANGSMITH_API_KEY` with a valid environment-scoped key (`kinergy-dev` vs `kinergy-staging`). **Never** disable `LangSmithPayloadSanitizer` or fall back to production keys.
- **Invalid env vars / Dev-Prod mismatch:** Ensure boolean flags are strictly `'true'` or `'false'` (`apps/api/src/ai/ai.module.ts`), `AI_LANGSMITH_SAMPLE_RATE` is within `[0, 1]`, and `AI_LANGSMITH_PROJECT` matches the environment.

### 7.2 Trace Delivery Issues

- **Traces not appearing / Delayed delivery / Timeout (`3000 ms`):** Check `AI_LANGSMITH_ENABLED`, `AI_LANGSMITH_SAMPLE_RATE`, and `AI_LANGSMITH_ENDPOINT` reachability. Delivery is asynchronous (`LangSmithDeliveryQueue`, `1` retry).
- **Queue overflow / Shutdown before drain (`500` items, `2 MB`, `16 KB`/event):** Excess or oversized events are dropped deterministically to protect API memory; `OnModuleDestroy` bounds flush to `2000 ms` (`AI_LANGSMITH_FLUSH_TIMEOUT_MS`).
- **Rate limiting (`429`) / API unavailable (`ECONNREFUSED` / `503`):** Business execution continues fail-open; inspect `LangSmithRunTracerAdapter.getQueueStats()` (`failedCount`, `droppedCount`) and `getInternalErrorCount()`.

### 7.3 Instrumentation & Correlation Issues

- **Missing root/child spans or broken parent-child:** Verify `runInSpan` / `startSpan` receives parent context via `AiRunContextStore` (`AsyncLocalStorage`) and `AI_LANGSMITH_SAMPLE_RATE` is sampled once at root (`preSampled`).
- **Missing correlation IDs:** Confirm `CorrelationContext` (`request_id`, `correlation_id`) and `TraceContext` (`w3c_trace_id`) middleware ran before AI invocation.
- **Expected HITL Interruptions (`INTERRUPTED`):** `NEEDS_CLARIFICATION` and `AWAITING_CONFIRMATION` are normal workflow suspensions, **not** incidents.

### 7.4 Security & Evaluation Issues

- **Rejected payload / Sanitization failure:** `LangSmithPayloadSanitizer` drops unknown keys or malformed inputs fail-closed (`getInternalErrorCount()` increments). Never bypass the allowlist to restore a dropped span.
- **Dataset sync failure / Version mismatch:** Ensure `AI_LANGSMITH_DATASET_SYNC_ENABLED=true` and compare `dataset-manifest.json` SHA-256 (`datasetVersionFingerprint`) against AI-12.
- **Evaluator / CI gate failure:** Inspect `artifacts/ai-eval/<tier>/execution-summary.json` and `regression-comparison.json`; distinguish `INFRASTRUCTURE_FAILURE` / `EVALUATOR_ERROR` from `EVALUATION_REGRESSION` and `criticalSafetyFailureCount`.

---

## 8. Operational Health Indicators & Signal Gaps

- **Authoritative Application Monitoring (AI-11 Prometheus, `ai-metrics.types.ts`):**
  - RAG & Request Health: `ai_requests_total`, `ai_requests_failed_total`, `ai_request_duration_ms`, `ai_retrieval_duration_ms`, `ai_generation_duration_ms`, `ai_provider_errors_total`, `ai_provider_timeouts_total`.
  - Scheduling Health: `ai_scheduling_tool_calls_total`, `ai_scheduling_tool_duration_ms`, `ai_scheduling_operations_total`, `ai_scheduling_security_events_total`.
- **LangSmith Telemetry Health (In-Process Only — Gap Noted):**
  - `LangSmithRunTracerAdapter.isEnabled()`, `getInternalErrorCount()`, and `getQueueStats()` (`depth`, `queuedBytes`, `droppedCount`, `deliveredCount`, `failedCount`).
  - **Operational Gap:** Dedicated Prometheus gauges/counters for LangSmith queue depth and dropped telemetry are **not** currently registered in `AI_METRIC_NAMES`; operators inspect structured warnings and in-process stats until added.

---

## 9. Incident Response & Emergency Controls

### Incident Procedures

- **LangSmith Outage / Queue Exhaustion (Severity: Low–Medium, Zero App Impact):** Confirm RAG/Scheduling Prometheus metrics (`ai_requests_total`, `ai_requests_failed_total`) remain healthy; no emergency app rollback required.
- **Credential Compromise / Accidental Sensitive Export / Unauthorized Prod Activation (Severity: Critical):**
  1. **Immediate Containment:** Set `AI_LANGSMITH_ENABLED=false` (and `AI_LANGSMITH_DATASET_SYNC_ENABLED=false`) and restart/reload API.
  2. **Revoke & Rotate:** Revoke the compromised `AI_LANGSMITH_API_KEY` in LangSmith Org settings, issue a new scoped key in Secret Manager, and audit `langsmith-payload-sanitizer.ts` / outbound logs.
  3. **Verify Recovery:** Run `pnpm nx test api --testPathPattern="langsmith-e2e-observability-acceptance.spec.ts"` and confirm RAG/Scheduling + Prometheus remain operational.
- **Evaluation Regression Blocking Release:** Do not weaken thresholds; inspect `CiRegressionReporter` output or invoke explicit `GateOverrideRecord` (`<= 7` days, named approver, `auditRef`) per `AI-15.12.7`.

---

## 10. Operational Responsibilities

| Responsibility                                 | Proposed Owner                      | Current Status                                    |
| ---------------------------------------------- | ----------------------------------- | ------------------------------------------------- |
| AI-11 Prometheus & API availability monitoring | SRE / Platform Operations           | Active (`AI-11.10` runbooks)                      |
| LangSmith credentials & Secret Manager         | DevOps + Security Owner             | `UNASSIGNED_EXTERNAL_APPROVAL` (for prod)         |
| Security & privacy incident response           | Security Owner                      | Active policy (`AI-15.6`)                         |
| AI-12 evaluation & regression triage           | AI Quality Engineering              | Active (`AI-15.12`)                               |
| Production tracing activation approval         | Security + AI Platform + Compliance | `PENDING APPROVAL` (`AI_LANGSMITH_ENABLED=false`) |
| Runbook maintenance                            | AI Platform & SRE                   | Active (`AI-15.14`)                               |
