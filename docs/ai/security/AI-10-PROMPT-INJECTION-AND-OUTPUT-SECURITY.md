# AI-10 — Prompt Injection and Output Security Policy

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-04 (Consolidating AI-10.4, AI-10.5 & AI-10.10-05/07 evidence)  
**Document ID:** `AI-10-PROMPT-INJECTION-AND-OUTPUT-SECURITY`  
**Date:** 2026-12-08  
**Sources:** `docs/ai/security/AI-10.4-THREAT-MODEL-AND-POLICY.md`, `AI-10.5-OUTPUT-VALIDATION-POLICY.md`, `AI-10.10-ADVERSARIAL-RAG-TEST-REPORT.md`

---

## 1. Prompt Engineering Does Not Replace Deterministic Security

Prompt instructions are **probabilistic guidance** for the LLM, never an authorization or execution boundary. In Kynergy Intelligence:

- **Authorization** is enforced deterministically in PostgreSQL/Prisma queries and `AiResourceAuthorizationPolicy` **before** chunks reach prompt assembly.
- **Execution safety** is enforced by passing **zero tool/function declarations** to `ILLMProviderPort` (`GroundedGenerationService`), making privileged actions from retrieved text structurally impossible.

---

## 2. Trusted vs. Untrusted Separation & Context Construction

Implemented in `apps/api/src/ai/services/rag/`:

- **System Instruction Ownership:** `buildRAGSystemPrompt` constructs immutable `<developer_instructions>` owned solely by backend code; users and documents cannot inject developer-role messages.
- **Untrusted Context Delimiting:** `RAGContextBuilderService` wraps retrieved chunks inside `<retrieved_evidence>` tags and applies **5-character XML entity escaping** (`&`, `<`, `>`, `"`, `'`) to break tag-escape payloads.
- **Suspicious Chunk Filtering:** `SuspiciousContentDetector` scans retrieved chunks and `RAGContextBuilderService` drops high-severity injection chunks (e.g., `SO-01:SYSTEM_OVERRIDE`) with a security audit warning before prompt construction.
- **History Sanitization:** `ConversationHistoryManagerService` strips fake role-spoof prefixes (`system:`, `developer:`, etc.) from prior turns inside `<conversation_history>`.
- **Context Re-Verification:** `RAGContextBuilderService` re-checks `KnowledgeEligibilityPolicy.isEligibleForRetrieval()` on every chunk before inclusion.
- **Limitations:** No pattern detector or prompt delimiter can guarantee 100% immunity to novel natural-language phrasing by an LLM; live Ollama (`qwen3:4b`) adversarial evaluation (`ollama-live.integration.spec.ts`) remains **`NOT EXECUTED` / `INCONCLUSIVE`** when the local daemon is offline.

---

## 3. Output Validation, Citations & Rendering Protections

- **Structured Output Validation:** `StructuredOutputValidator` (`packages/core/src/ai/domain/services/structured-output-validator.service.ts`) enforces a Zod `.strict()` schema on model responses, rejecting unexpected fields (such as injected action/tool directives) or malformed JSON.
- **Citation Allowlisting & Authorization:** `CitationValidatorService` validates every returned citation ID against the current turn's authorized retrieved chunks, stripping fabricated or foreign citations (`UNVERIFIED_EVIDENCE`). Subsequent source previews re-verify user/tenant/scope authorization via `AiConversationController.getCitationDocumentContent`.
- **Frontend Markdown & Link Protections (`apps/web/src/modules/intelligence`):** Renders assistant output safely without executing raw HTML or unsafe `javascript:`/`data:` URLs (verified in AI-10.5 `AI-10.5-FRONTEND-RENDERING-SECURITY.md`).

---

## 4. Error Sanitization & Information Disclosure Controls

- **HTTP Error Scrubbing:** `AiExceptionFilter` (`apps/api/src/ai/filters/ai-exception.filter.ts`) strips filesystem paths, stack traces, and `?token=...` query parameters (`token=[REDACTED]`) from client error responses.
- **Provider & Secret Redaction:** `OllamaLLMAdapter` and `GenerationObservabilityService` redact internal service URLs (`[REDACTED_INTERNAL_URL]`) and API keys (`[REDACTED_API_KEY]`).
- **Privacy Guard on Output:** `ConversationPrivacyGuardService.validateAndSanitizeResponse()` checks generated answers for prohibited clinical/PII disclosures before returning or persisting.

---

## 5. Verification Evidence

- `apps/api/src/ai/__tests__/ai-10.10-adversarial-rag.integration.spec.ts` (`3/3` **PASS**)
- `apps/api/src/ai/__tests__/adversarial-prompt-injection-corpus.spec.ts`, `output-security-pipeline.integration.spec.ts`, `apps/api/src/ai/filters/__tests__/information-disclosure-security.spec.ts` (**PASS**)
- `apps/api/src/ai/__tests__/ollama-live.integration.spec.ts` (**`NOT EXECUTED` / `INCONCLUSIVE`** offline)
