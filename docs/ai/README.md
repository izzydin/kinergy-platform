# Kynergy Intelligence — AI Documentation Hub

Welcome to the centralized documentation index for **Kynergy Intelligence** (`apps/api/src/ai/`, `packages/core/src/ai/`, and `apps/web/src/modules/intelligence/`).

---

## 1. Purpose and Scope

This directory contains the architectural specifications, Architecture Decision Records (ADRs), milestone implementation reports, security policies, evaluation benchmarks, and acceptance records for Kynergy's RAG and AI subsystems.

---

## 2. Folder Structure

```text
docs/ai/
├── README.md          # This navigation hub
├── AI-01-ADRS/        # AI-01 bounded context & infrastructure ADRs
├── AI-05-ADRS/        # AI-05 embedding & vector index ADRs
├── AI-06-ADRS/        # AI-06 semantic retrieval ADRs
├── AI-07-ADRS/        # AI-07 hybrid retrieval & FTS ADRs
├── AI-10-ADRS/        # AI-10 security & isolation ADRs
├── AI-09/             # AI-09 frontend & conversation persistence milestone docs
├── AI-10/             # AI-10.0 – AI-10.3 security audits, policies & reports
├── audits/            # Milestone readiness & acceptance audits (AI-06, AI-07)
├── evaluation/        # Retrieval relevance & quality evaluation reports
├── reports/           # Implementation, RAG, and demo acceptance reports (AI-07, AI-08, DEMO)
└── security/          # AI-10.4 – AI-10.6 security policies, audits & acceptance reports
```

_(Legacy milestone specifications for `AI-01` through `AI-06` and `AI-10.1`/`AI-10.2` root-level files remain in `docs/ai/` for historical link compatibility.)_

---

## 3. Primary Architecture Documents

- **Foundation & Domain**:
  - [AI-01-ARCHITECTURE.md](./AI-01-ARCHITECTURE.md)
  - [AI-01-ARCHITECTURE-BASELINE.md](./AI-01-ARCHITECTURE-BASELINE.md)
  - [AI-01-DOMAIN-MODEL.md](./AI-01-DOMAIN-MODEL.md)
- **Infrastructure & Ingestion**:
  - [AI-02-INFRASTRUCTURE.md](./AI-02-INFRASTRUCTURE.md) | [AI-02-HARDWARE-BENCHMARK.md](./AI-02-HARDWARE-BENCHMARK.md) | [AI-02-OPERATIONS.md](./AI-02-OPERATIONS.md)
  - [AI-03-DOCUMENT-APIS.md](./AI-03-DOCUMENT-APIS.md) | [AI-03-INGESTION-LIFECYCLE.md](./AI-03-INGESTION-LIFECYCLE.md) | [AI-03-PERSISTENCE.md](./AI-03-PERSISTENCE.md)
  - [AI-04-EXTRACTION-MODEL.md](./AI-04-EXTRACTION-MODEL.md) | [AI-04-CHUNKING-ALGORITHM.md](./AI-04-CHUNKING-ALGORITHM.md) | [AI-04-PIPELINE-INTEGRATION.md](./AI-04-PIPELINE-INTEGRATION.md)
- **Vector Indexing & Retrieval**:
  - [AI-05-ARCHITECTURE.md](./AI-05-ARCHITECTURE.md) | [AI-05-EMBEDDING-PIPELINE.md](./AI-05-EMBEDDING-PIPELINE.md) | [AI-05-VECTOR-PERSISTENCE.md](./AI-05-VECTOR-PERSISTENCE.md) | [AI-05-VECTOR-BENCHMARK.md](./AI-05-VECTOR-BENCHMARK.md)
  - [AI-06-ARCHITECTURE.md](./AI-06-ARCHITECTURE.md) | [AI-06-QUERY-EMBEDDING.md](./AI-06-QUERY-EMBEDDING.md) | [AI-06-PERSISTENCE.md](./AI-06-PERSISTENCE.md)
- **Frontend & Conversation Architecture**:
  - [AI-09.0-architecture-decisions.md](./AI-09/AI-09.0-architecture-decisions.md)
  - [AI-09.0.07-target-frontend-architecture.md](./AI-09/AI-09.0.07-target-frontend-architecture.md)
- **LangSmith Observability, Evaluation & Regression (`AI-15`)**:
  - [AI-15 Documentation Hub](./AI-15/README.md) (`AI-15-architecture-and-trace-reference.md`, `AI-15-configuration-and-deployment-guide.md`, `AI-15-evaluation-and-regression-guide.md`, `AI-15-security-runbook-and-troubleshooting.md`)

---

## 4. Architecture Decision Records (ADRs)

- **AI-01**: [ADR-AI-001](./AI-01-ADRS/ADR-AI-001-ai-bounded-context.md) (Bounded Context), [ADR-AI-002](./AI-01-ADRS/ADR-AI-002-local-inference-ollama.md) (Ollama), [ADR-AI-003](./AI-01-ADRS/ADR-AI-003-postgresql-pgvector.md) (pgvector), [ADR-AI-004](./AI-01-ADRS/ADR-AI-004-embedding-and-model-abstraction.md), [ADR-AI-005](./AI-01-ADRS/ADR-AI-005-document-processing-architecture.md), [ADR-AI-006](./AI-01-ADRS/ADR-AI-006-rag-security-and-access-control.md), [ADR-AI-007](./AI-01-ADRS/ADR-AI-007-evaluation-and-observability.md)
- **AI-05**: [ADR-AI-05-001](./AI-05-ADRS/ADR-AI-05-001-immutable-embedding-profile-fingerprinting.md), [ADR-AI-05-002](./AI-05-ADRS/ADR-AI-05-002-index-generation-lifecycle-and-atomic-promotion.md), [ADR-AI-05-003](./AI-05-ADRS/ADR-AI-05-003-hexagonal-vector-store-abstraction.md), [ADR-AI-05-004](./AI-05-ADRS/ADR-AI-05-004-model-drift-and-reindexing-versioning-strategy.md)
- **AI-06**: [ADR-AI-06-001](./AI-06-ADRS/ADR-AI-06-001-semantic-retrieval-architecture-and-ports.md), [ADR-AI-06-002](./AI-06-ADRS/ADR-AI-06-002-pgvector-cosine-search-and-relational-join-strategy.md), [ADR-AI-06-003](./AI-06-ADRS/ADR-AI-06-003-tenant-scoped-retrieval-and-visibility-filtering.md), [ADR-AI-06-004](./AI-06-ADRS/ADR-AI-06-004-retrieval-configuration-and-threshold-evaluation.md), [ADR-AI-06-005](./AI-06-ADRS/ADR-AI-06-005-retrieval-provenance-observability-and-benchmark-baseline.md)
- **AI-07**: [ADR-AI-07-001](./AI-07-ADRS/ADR-AI-07-001-postgresql-full-text-search-engine.md), [ADR-AI-07-002](./AI-07-ADRS/ADR-AI-07-002-hybrid-retrieval-and-reciprocal-rank-fusion.md), [ADR-AI-07-003](./AI-07-ADRS/ADR-AI-07-003-production-retrieval-strategy.md)
- **AI-10**: [ADR-AI-10-001](./AI-10-ADRS/ADR-AI-10-001-resource-level-conversation-authorization-and-bola-defense.md), [ADR-AI-10-002](./AI-10-ADRS/ADR-AI-10-002-dynamic-background-worker-identity-rehydration.md), [ADR-AI-10-003](./AI-10-ADRS/ADR-AI-10-003-authoritative-ai-permission-catalog-standardization.md), [ADR-AI-10-004](./AI-10-ADRS/ADR-AI-10-004-document-ownership-and-tenant-isolation-boundary.md)

---

## 5. Reports by Category

### Audits & Readiness

- [AI-06-0-readiness-report.md](./audits/AI-06-0-readiness-report.md) | [AI-07-0-readiness-report.md](./audits/AI-07-0-readiness-report.md)
- [AI-08-0-readiness-audit.md](./reports/AI-08-0-readiness-audit.md) | [DEMO-01-rag-demo-readiness-audit.md](./reports/DEMO-01-rag-demo-readiness-audit.md)
- [AI-10.1-READINESS-AUDIT.md](./AI-10/AI-10.1-READINESS-AUDIT.md) | [AI-10.2-READINESS-AUDIT.md](./AI-10/AI-10.2-READINESS-AUDIT.md) | [AI-10.3-READINESS-AUDIT.md](./AI-10/AI-10.3-READINESS-AUDIT.md)
- [AI-10.4-READINESS-AUDIT.md](./security/AI-10.4-READINESS-AUDIT.md) | [AI-10.5-READINESS-AUDIT.md](./security/AI-10.5-READINESS-AUDIT.md) | [AI-10.6-READINESS-AUDIT.md](./security/AI-10.6-READINESS-AUDIT.md)

### Implementation & Evaluation

- **AI-07 (Hybrid Retrieval)**: [AI-07-1-full-text-search-report.md](./reports/AI-07-1-full-text-search-report.md), [AI-07-2-hybrid-retrieval-report.md](./reports/AI-07-2-hybrid-retrieval-report.md), [AI-07-3-ranking-evaluation-report.md](./reports/AI-07-3-ranking-evaluation-report.md), [AI-07-5-cross-encoder-implementation-report.md](./reports/AI-07-5-cross-encoder-implementation-report.md), [AI-07-6-contextual-multilingual-chunking-report.md](./reports/AI-07-6-contextual-multilingual-chunking-report.md)
- **AI-08 (RAG Generation)**: [AI-08-1-context-builder-report.md](./reports/AI-08-1-context-builder-report.md), [AI-08-2-generation-prompt-report.md](./reports/AI-08-2-generation-prompt-report.md), [AI-08-3-orchestration-report.md](./reports/AI-08-3-orchestration-report.md), [AI-08-4-groundedness-citations-report.md](./reports/AI-08-4-groundedness-citations-report.md), [AI-08-5-conversation-history-report.md](./reports/AI-08-5-conversation-history-report.md), [AI-08-6-resilience-observability-report.md](./reports/AI-08-6-resilience-observability-report.md)
- **Retrieval Evaluation**: [AI-06-retrieval-relevance-report.md](./evaluation/AI-06-retrieval-relevance-report.md)

### Security Policies & Reports

- **AI-10.0 – AI-10.3**: [AI-10-RAG-THREAT-MODEL.md](./AI-10/AI-10-RAG-THREAT-MODEL.md), [AI-10-ATTACK-SURFACE-INVENTORY.md](./AI-10/AI-10-ATTACK-SURFACE-INVENTORY.md), [AI-10.1-AUTHORIZATION-POLICY.md](./AI-10/AI-10.1-AUTHORIZATION-POLICY.md), [AI-10.2-DOCUMENT-ISOLATION-POLICY.md](./AI-10/AI-10.2-DOCUMENT-ISOLATION-POLICY.md), [AI-10.2-POSTGRES-RLS-DECISION.md](./AI-10/AI-10.2-POSTGRES-RLS-DECISION.md), [AI-10.3-FILE-SECURITY-POLICY.md](./AI-10/AI-10.3-FILE-SECURITY-POLICY.md), [AI-10.3-MALWARE-AND-ARCHIVE-DECISION.md](./AI-10/AI-10.3-MALWARE-AND-ARCHIVE-DECISION.md)
- **AI-10.4 (Prompt Injection & Read-Only)**: [AI-10.4-THREAT-MODEL-AND-POLICY.md](./security/AI-10.4-THREAT-MODEL-AND-POLICY.md), [AI-10.4-PROMPT-ISOLATION.md](./security/AI-10.4-PROMPT-ISOLATION.md), [AI-10.4-CONTEXT-INTEGRITY.md](./security/AI-10.4-CONTEXT-INTEGRITY.md), [AI-10.4-READ-ONLY-ORCHESTRATION.md](./security/AI-10.4-READ-ONLY-ORCHESTRATION.md), [AI-10.4-SUSPICIOUS-CONTENT-HANDLING.md](./security/AI-10.4-SUSPICIOUS-CONTENT-HANDLING.md), [AI-10.4-LLM-SECURITY-EVALUATION.md](./security/AI-10.4-LLM-SECURITY-EVALUATION.md)
- **AI-10.5 (Output & Citations)**: [AI-10.5-OUTPUT-VALIDATION-POLICY.md](./security/AI-10.5-OUTPUT-VALIDATION-POLICY.md), [AI-10.5-CITATION-SECURITY.md](./security/AI-10.5-CITATION-SECURITY.md), [AI-10.5-FRONTEND-RENDERING-SECURITY.md](./security/AI-10.5-FRONTEND-RENDERING-SECURITY.md), [AI-10.5-INFORMATION-DISCLOSURE.md](./security/AI-10.5-INFORMATION-DISCLOSURE.md)
- **AI-10.6 (Infrastructure & Secrets)**: [AI-10.6-INFRASTRUCTURE-SECURITY-POLICY.md](./security/AI-10.6-INFRASTRUCTURE-SECURITY-POLICY.md), [AI-10.6-SECRETS-MANAGEMENT.md](./security/AI-10.6-SECRETS-MANAGEMENT.md), [AI-10.6-OLLAMA-AND-INTERNAL-SERVICES.md](./security/AI-10.6-OLLAMA-AND-INTERNAL-SERVICES.md), [AI-10.6-DATABASE-AND-VECTOR-ISOLATION.md](./security/AI-10.6-DATABASE-AND-VECTOR-ISOLATION.md), [AI-10.6-DOCKER-AND-PRODUCTION-HARDENING.md](./security/AI-10.6-DOCKER-AND-PRODUCTION-HARDENING.md)

### Acceptance Reports

- [AI-02-FINAL-ACCEPTANCE-REPORT.md](./AI-02-FINAL-ACCEPTANCE-REPORT.md) | [AI-06-final-acceptance-report.md](./audits/AI-06-final-acceptance-report.md)
- [AI-07-7-final-acceptance-report.md](./reports/AI-07-7-final-acceptance-report.md) | [AI-08-7-rag-acceptance-report.md](./reports/AI-08-7-rag-acceptance-report.md) | [DEMO-04-final-client-demo-acceptance.md](./reports/DEMO-04-final-client-demo-acceptance.md)
- [AI-10.1-FINAL-ACCEPTANCE.md](./AI-10/AI-10.1-FINAL-ACCEPTANCE.md) | [AI-10.3-FINAL-ACCEPTANCE.md](./AI-10/AI-10.3-FINAL-ACCEPTANCE.md)
- [AI-10.4-FINAL-ACCEPTANCE.md](./security/AI-10.4-FINAL-ACCEPTANCE.md) | [AI-10.5-FINAL-ACCEPTANCE.md](./security/AI-10.5-FINAL-ACCEPTANCE.md) | [AI-10.6-FINAL-ACCEPTANCE.md](./security/AI-10.6-FINAL-ACCEPTANCE.md)

---

## 6. Guidance for Future Documentation

- **Do not place AI documentation in the repository root.**
- **Architecture & Operations**: Place durable milestone architecture/operations specs under `docs/ai/` (or milestone folders such as `docs/ai/AI-09/`).
- **ADRs**: Place AI-specific ADRs in the corresponding `docs/ai/AI-*-ADRS/` folder (or `docs/adr/` for platform-wide decisions).
- **Audits & Evaluations**: Place readiness audits in `docs/ai/audits/` and quality/benchmark evaluations in `docs/ai/evaluation/`.
- **Implementation & Acceptance Reports**: Place milestone implementation and acceptance reports in `docs/ai/reports/`.
- **Security Policies & Verification**: Place security policies, threat models, and security test/acceptance reports in `docs/ai/security/`.
