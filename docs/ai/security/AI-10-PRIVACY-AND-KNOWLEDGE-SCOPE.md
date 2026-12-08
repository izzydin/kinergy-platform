# AI-10 — Privacy Boundaries and Initial Knowledge Scope Policy

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-04 (Consolidating AI-10.9 & AI-10.10-05/07 evidence)  
**Document ID:** `AI-10-PRIVACY-AND-KNOWLEDGE-SCOPE`  
**Date:** 2026-12-08  
**Sources:** `docs/ai/security/AI-10.9-INITIAL-KNOWLEDGE-SCOPE.md`, `AI-10.9-CLINICAL-DATA-EXPANSION-GOVERNANCE.md`, `AI-10.9-CONVERSATION-PRIVACY-BOUNDARIES.md`, `AI-10.9-ACCIDENTAL-DISCLOSURE-RESPONSE.md`

---

## 1. Initial Knowledge Scope (Non-Clinical Only)

In the initial release, Kynergy Intelligence is **strictly restricted to non-sensitive operational and organizational knowledge**.

- **Permitted Categories (`InitialKnowledgeCategory` in `packages/core/src/ai/domain/enums/initial-knowledge-category.enum.ts`):**
  1. `BUSINESS_PROCEDURES` (business procedures)
  2. `INTERNAL_PLATFORM_DOCUMENTATION` (internal platform documentation)
  3. `OPERATIONAL_GUIDES` (non-sensitive operational guides)
  4. `ADMINISTRATIVE_PROCEDURES` (administrative procedures)
  5. `GENERAL_SERVICE_DESCRIPTIONS` (general service descriptions)
  6. `ORGANIZATIONAL_DOCUMENTATION` (non-sensitive organizational documentation)
- **Explicitly Excluded Categories (Prohibited):**
  - Patient histories, SOAP notes, clinical assessments, medical records, personally identifiable patient information, and other sensitive health information.

---

## 2. Category vs. Sensitivity Classification vs. Processing Eligibility

1. **Document Category (`InitialKnowledgeCategory`):** Describes _domain topic_ (e.g., `OPERATIONAL_GUIDES`). Required at upload (`SecureDocumentUploadService`).
2. **Data Sensitivity Classification (`DataClassification`):** Describes _confidentiality tier_ (`PUBLIC`, `INTERNAL`, `CONFIDENTIAL`, `RESTRICTED` in `data-classification.enum.ts`). Only `PUBLIC` and `INTERNAL` (`PERMITTED_INITIAL_CLASSIFICATIONS`) are permitted in the initial RAG release; `CONFIDENTIAL` and `RESTRICTED` are rejected.
3. **Processing & Retrieval Eligibility (`KnowledgeApprovalStatus` + `KnowledgeEligibilityPolicy`):** Even if a document declares a permitted category and `INTERNAL` classification, it enters as `PENDING_CLASSIFICATION` and becomes `APPROVED_FOR_RAG` **only** after passing `SensitiveContentDetectorService` checks.

- **Unknown, Unclassified, Mixed-Content, or Uncertain Documents:** Fail closed. Missing/invalid categories or classifications are rejected at upload; documents flagged by `SensitiveContentDetectorService` (e.g., embedded SOAP patterns, national IDs, clinical terminology) are rejected (`DOCUMENT_SENSITIVE_CONTENT_REJECTED`) or quarantined (`QUARANTINED`) via `SensitiveContentContainmentService` and cannot be restored (`403`).

---

## 3. Privacy Risks Beyond the Knowledge Center

Excluding clinical documents from the Knowledge Center does **not** eliminate privacy risk across the rest of the system:

- **User Prompts & Conversations:** Users may type clinical details or PII into chat prompts. `ConversationPrivacyGuardService.evaluatePrompt()` blocks prohibited clinical/PHI requests **before** embedding or LLM calls (`PROHIBITED_CLINICAL_USE_REQUEST`), and `ConversationHistoryManagerService` redacts previously persisted sensitive turns.
- **Model Responses, Telemetry & Logs:** `ConversationPrivacyGuardService.validateAndSanitizeResponse()` inspects outputs; `GenerationObservabilityService` logs `SHA-256` `queryHash` and `HMAC-SHA256` `userPseudonym` rather than raw prompts; `SecurityAuditEvent` enforces `ALLOWED_METADATA_KEYS` to prevent raw text leakage.
- **Local Inference Caveat:** Running Ollama locally (`127.0.0.1:11434`) avoids third-party SaaS model transmission, **but** does not eliminate privacy risk within tenant/user boundaries, logs, or persisted conversation history.

---

## 4. Document Lifecycle & Privacy Enforcement Flow

```mermaid
flowchart TD
    Upload["Upload Request (category + DataClassification)"] --> Gate1{"InitialKnowledgeCategory & PUBLIC/INTERNAL?"}
    Gate1 -- "No / Unknown" --> RejectUp["Reject Upload (400/403) + Audit"]
    Gate1 -- "Yes" --> Scan["Magic Bytes + Malware Scan + Store (PENDING_CLASSIFICATION)"]
    Scan --> Detect{"SensitiveContentDetectorService"}
    Detect -- "Clinical / PII / Mixed Detected" --> Contain["Reject or QUARANTINE (SensitiveContentContainmentService)"]
    Detect -- "Clean" --> Index["Chunk + Embed -> ACTIVE + APPROVED_FOR_RAG"]
    Query["User Query"] --> PromptGuard{"ConversationPrivacyGuardService"}
    PromptGuard -- "Prohibited Clinical / PHI" --> Abstain["Abstain Pre-Retrieval (PROHIBITED_CLINICAL_USE_REQUEST)"]
    PromptGuard -- "Permitted" --> Retrieve["SQL Filter (tenantId, VisibilityScope, ACTIVE, APPROVED_FOR_RAG)"]
    Retrieve --> Ctx["RAGContextBuilderService (Re-verify Eligibility + XML Escape)"]
    Ctx --> Gen["GroundedGenerationService -> Output Privacy Guard"]
    Delete["Admin Delete / Incident Contain"] --> Inelig["Immediate DELETION_PENDING / QUARANTINED -> Async Purge + Tombstone"]
```

---

## 5. Future Clinical-Data Expansion Governance

Clinical or ePHI data processing is **not enabled or approved**. Per `AI-10.9-CLINICAL-DATA-EXPANSION-GOVERNANCE.md`, any future expansion requires formal multi-disciplinary sign-off across:

1. **Privacy & Legal Review** (lawful basis, retention schedules, BAA/DPA, jurisdictional compliance—no compliance claimed today)
2. **Application & Infrastructure Security Review** (including re-evaluating PostgreSQL RLS, encryption, and external AV)
3. **Clinical Governance Review** (clinical safety, human-in-the-loop, and scope controls)
4. **AI Security & Accuracy Evaluation** (live-model adversarial & hallucination testing under clinical fixtures)

---

## 6. Verification Evidence

- `apps/api/src/ai/__tests__/ai-10.9-privacy-security.integration.spec.ts`, `sensitive-content-detection.spec.ts`, `conversation-privacy-boundaries.spec.ts`, `accidental-disclosure-containment.spec.ts`, `privacy-enforcement-eligibility.spec.ts`, `ai-10.10-integrated-security-suite.integration.spec.ts` (**PASS**).
