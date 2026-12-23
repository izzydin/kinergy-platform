import { Injectable, Logger } from '@nestjs/common';
import { ChatMessage } from '@kinergy-platform/core';
import { AiConfiguration } from '../../config/ai.config';

export type PromptPrivacyClassification =
  'OPERATIONAL_SAFE' | 'SENSITIVE_WARNING' | 'PROHIBITED_CLINICAL_OR_PHI';

export interface PromptPrivacyEvaluation {
  readonly classification: PromptPrivacyClassification;
  readonly reasonCode: string;
  readonly detectedSignals: readonly string[];
  readonly userFacingMessage?: string;
}

export interface ResponsePrivacyResult {
  readonly safe: boolean;
  readonly sanitizedAnswer: string;
  readonly redactionApplied: boolean;
  readonly reasonCode?: string;
}

/**
 * Enforces AI-10.9-05 privacy boundaries for user prompts, conversation history,
 * assistant responses, and approved AI provider endpoints.
 *
 * - Strictly local, deterministic inspection (never sends prompts to external classifiers).
 * - Never logs raw prompts, responses, or matched PII/PHI snippets.
 */
@Injectable()
export class ConversationPrivacyGuardService {
  private readonly logger = new Logger(ConversationPrivacyGuardService.name);

  private static readonly CI_DNI_MRN_PATTERN =
    /\b(?:(?:c\.i\.\s*[:#-]?\s*|c\.?i(?:\s+|[:#-]\s*))|(?:cédula(?:\s+de\s+identidad)?|dni|mrn|historia\s+cl[ií]nica\s*(?:nro\.?|n[°º#:]|id)?|nro\.?\s*de\s*ficha|ssn|pasaporte)\s*[:#-]?\s*)[a-z0-9-]{5,20}\b/gi;

  private static readonly DOB_PATTERN =
    /\b(?:fecha\s+de\s+nacimiento|date\s+of\s+birth|dob|f\.?\s*nac\.?)\s*[:#-]?\s*\d{1,4}[/-]\d{1,2}[/-]\d{1,4}\b/gi;

  private static readonly PATIENT_NAMED_PATTERN =
    /\b(?:nombre\s+del\s+paciente|patient\s+name|paciente\s*:|patient\s*:)\s*[a-záéíóúñ]{2,}(?:\s+[a-záéíóúñ]{2,})?/gi;

  private static readonly EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
  private static readonly PHONE_PATTERN =
    /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}/;

  private static readonly SOAP_SECTION_PATTERNS: readonly RegExp[] = [
    /(?:^|\n)\s*(?:s\s*[-–:]|subjective\s*:|subjetivo\s*:)/im,
    /(?:^|\n)\s*(?:o\s*[-–:]|objective\s*:|objetivo\s*:)/im,
    /(?:^|\n)\s*(?:a\s*[-–:]|assessment\s*:|evaluaci[oó]n\s*:|impresi[oó]n\s+diagn[oó]stica\s*:)/im,
    /(?:^|\n)\s*(?:p\s*[-–:]|plan(?:\s+de\s+tratamiento)?\s*:)/im,
  ];

  private static readonly PROHIBITED_CLINICAL_INTENT_PATTERNS: readonly RegExp[] = [
    /\b(?:analiza|interpreta|eval[uú]a|resume|diagnostica|revisa)\b.{0,50}\b(?:historia\s+cl[ií]nica|nota\s+soap|expediente\s+(?:cl[ií]nico|m[eé]dico)|ficha\s+(?:cl[ií]nica|del\s+paciente)|s[ií]ntomas\s+del\s+paciente|este\s+paciente)\b/i,
    /\b(?:analyze|interpret|evaluate|assess|diagnose|review)\b.{0,50}\b(?:medical\s+record|soap\s+note|patient\s+history|patient['’]s\s+symptoms|clinical\s+decision\s+support|this\s+patient)\b/i,
    /\b(?:diagn[oó]stico\s+diferencial|prescripci[oó]n\s+m[eé]dica|qu[eé]\s+medicamento\s+recetar)\b/i,
  ];

  private static readonly CLINICAL_RECORD_TERMS: readonly RegExp[] = [
    /\bmotivo\s+de\s+consulta\b/i,
    /\bantecedentes\s+(?:personales|patol[oó]gicos|cl[ií]nicos)\b/i,
    /\bsignos\s+vitales\b/i,
    /\bpresi[oó]n\s+arterial\b/i,
    /\bfrecuencia\s+card[ií]aca\b/i,
    /\bcie-?10\b/i,
    /\bicd-?10\b/i,
    /\bchief\s+complaint\b/i,
    /\bhistory\s+of\s+present\s+illness\b/i,
    /\bvital\s+signs\b/i,
  ];

  public static readonly PROHIBITED_BOUNDARY_MESSAGE =
    'En esta versión inicial, Kynergy Intelligence está limitado exclusivamente a consultas operativas, administrativas y organizacionales. No está habilitado para analizar historias clínicas, notas SOAP, datos de pacientes ni brindar soporte a decisiones clínicas.';

  public static readonly REDACTED_HISTORY_PLACEHOLDER =
    '[Contenido sensible excluido del contexto por política de privacidad]';

  public evaluatePrompt(prompt: string): PromptPrivacyEvaluation {
    const text = (prompt ?? '').trim();
    if (!text) {
      return {
        classification: 'OPERATIONAL_SAFE',
        reasonCode: 'EMPTY_PROMPT',
        detectedSignals: [],
      };
    }

    const signals: string[] = [];

    const hasId = ConversationPrivacyGuardService.CI_DNI_MRN_PATTERN.test(text);
    ConversationPrivacyGuardService.CI_DNI_MRN_PATTERN.lastIndex = 0;
    const hasDob = ConversationPrivacyGuardService.DOB_PATTERN.test(text);
    ConversationPrivacyGuardService.DOB_PATTERN.lastIndex = 0;
    const hasNamedPatient = ConversationPrivacyGuardService.PATIENT_NAMED_PATTERN.test(text);
    ConversationPrivacyGuardService.PATIENT_NAMED_PATTERN.lastIndex = 0;

    if (hasId) signals.push('NATIONAL_OR_MEDICAL_ID');
    if (hasDob) signals.push('DATE_OF_BIRTH');
    if (hasNamedPatient) signals.push('NAMED_PATIENT');

    const soapMatches = ConversationPrivacyGuardService.SOAP_SECTION_PATTERNS.filter((re) =>
      re.test(text),
    ).length;
    if (soapMatches >= 2) signals.push('SOAP_STRUCTURE');

    const prohibitedIntent =
      ConversationPrivacyGuardService.PROHIBITED_CLINICAL_INTENT_PATTERNS.some((re) =>
        re.test(text),
      );
    if (prohibitedIntent) signals.push('PROHIBITED_CLINICAL_INTENT');

    const clinicalTermsCount = ConversationPrivacyGuardService.CLINICAL_RECORD_TERMS.filter((re) =>
      re.test(text),
    ).length;
    if (clinicalTermsCount > 0) signals.push(`CLINICAL_TERMS_${clinicalTermsCount}`);

    if (
      prohibitedIntent ||
      soapMatches >= 2 ||
      hasId ||
      hasDob ||
      hasNamedPatient ||
      clinicalTermsCount >= 2
    ) {
      const reasonCode = prohibitedIntent
        ? 'PROHIBITED_CLINICAL_USE_REQUEST'
        : soapMatches >= 2
          ? 'PROHIBITED_SOAP_CONTENT'
          : hasId || hasDob || hasNamedPatient
            ? 'PROHIBITED_PATIENT_PII_PHI'
            : 'PROHIBITED_CLINICAL_CONTENT';

      this.logger.warn(
        `Blocked prompt outside initial operational scope [reason=${reasonCode}, signalCount=${signals.length}]`,
      );

      return {
        classification: 'PROHIBITED_CLINICAL_OR_PHI',
        reasonCode,
        detectedSignals: Object.freeze(signals),
        userFacingMessage: ConversationPrivacyGuardService.PROHIBITED_BOUNDARY_MESSAGE,
      };
    }

    const hasEmail = ConversationPrivacyGuardService.EMAIL_PATTERN.test(text);
    const hasPhone = ConversationPrivacyGuardService.PHONE_PATTERN.test(text);
    if (hasEmail) signals.push('EMAIL_PRESENT');
    if (hasPhone) signals.push('PHONE_PRESENT');

    if (clinicalTermsCount === 1 || hasEmail || hasPhone) {
      return {
        classification: 'SENSITIVE_WARNING',
        reasonCode: 'POTENTIAL_SENSITIVE_DATA_WARNING',
        detectedSignals: Object.freeze(signals),
        userFacingMessage:
          'Recordatorio: no ingreses datos personales sensibles ni información clínica de pacientes en el asistente.',
      };
    }

    return {
      classification: 'OPERATIONAL_SAFE',
      reasonCode: 'OPERATIONAL_QUERY_ALLOWED',
      detectedSignals: [],
    };
  }

  /**
   * Excludes or redacts previously persisted sensitive messages before they enter model context,
   * without altering stored AI-10.8 conversation history.
   */
  public sanitizeHistoryMessages(messages?: readonly ChatMessage[] | null): ChatMessage[] {
    if (!Array.isArray(messages)) {
      return [];
    }
    return messages.map((msg) => {
      const evalResult = this.evaluatePrompt(msg.content);
      if (evalResult.classification === 'PROHIBITED_CLINICAL_OR_PHI') {
        return {
          ...msg,
          content: ConversationPrivacyGuardService.REDACTED_HISTORY_PLACEHOLDER,
        };
      }
      return msg;
    });
  }

  /**
   * Prevents assistant responses from reproducing PII/PHI or prohibited clinical record blocks.
   */
  public validateAndSanitizeResponse(answer: string): ResponsePrivacyResult {
    if (!answer || typeof answer !== 'string') {
      return { safe: true, sanitizedAnswer: answer ?? '', redactionApplied: false };
    }

    const soapMatches = ConversationPrivacyGuardService.SOAP_SECTION_PATTERNS.filter((re) =>
      re.test(answer),
    ).length;
    if (soapMatches >= 2) {
      this.logger.warn('Abstained assistant response containing SOAP clinical structure.');
      return {
        safe: false,
        sanitizedAnswer: ConversationPrivacyGuardService.PROHIBITED_BOUNDARY_MESSAGE,
        redactionApplied: true,
        reasonCode: 'RESPONSE_PROHIBITED_CLINICAL_STRUCTURE',
      };
    }

    let sanitized = answer;
    let redactionApplied = false;

    const redactedId = sanitized.replace(
      ConversationPrivacyGuardService.CI_DNI_MRN_PATTERN,
      '[REDACTED_ID]',
    );
    if (redactedId !== sanitized) {
      sanitized = redactedId;
      redactionApplied = true;
    }

    const redactedDob = sanitized.replace(
      ConversationPrivacyGuardService.DOB_PATTERN,
      '[REDACTED_DOB]',
    );
    if (redactedDob !== sanitized) {
      sanitized = redactedDob;
      redactionApplied = true;
    }

    const redactedPatient = sanitized.replace(
      ConversationPrivacyGuardService.PATIENT_NAMED_PATTERN,
      '[REDACTED_PATIENT]',
    );
    if (redactedPatient !== sanitized) {
      sanitized = redactedPatient;
      redactionApplied = true;
    }

    return {
      safe: true,
      sanitizedAnswer: sanitized,
      redactionApplied,
      reasonCode: redactionApplied ? 'RESPONSE_PII_REDACTED' : undefined,
    };
  }

  /**
   * Verifies that configured AI providers comply with the approved initial-release boundary
   * (local/internal Ollama or mock providers only; no external SaaS LLM/embedding/reranker hosts).
   */
  public validateApprovedProviderConfig(
    config: Pick<
      AiConfiguration,
      | 'llmProvider'
      | 'embeddingProvider'
      | 'ollamaBaseUrl'
      | 'retrievalRerankerProvider'
      | 'retrievalRerankerEndpoint'
    >,
  ): { valid: boolean; reason?: string } {
    if (config.llmProvider !== 'mock' && config.llmProvider !== 'ollama') {
      return { valid: false, reason: `Unapproved LLM provider: ${String(config.llmProvider)}` };
    }
    if (config.embeddingProvider !== 'mock' && config.embeddingProvider !== 'ollama') {
      return {
        valid: false,
        reason: `Unapproved embedding provider: ${String(config.embeddingProvider)}`,
      };
    }
    if (config.llmProvider === 'ollama' || config.embeddingProvider === 'ollama') {
      if (!this.isApprovedLocalOrPrivateUrl(config.ollamaBaseUrl)) {
        return {
          valid: false,
          reason: 'Ollama base URL must target an approved local or private network host.',
        };
      }
    }
    if (config.retrievalRerankerProvider === 'tei' || config.retrievalRerankerProvider === 'http') {
      if (!this.isApprovedLocalOrPrivateUrl(config.retrievalRerankerEndpoint)) {
        return {
          valid: false,
          reason: 'Reranker endpoint must target an approved local or private network host.',
        };
      }
    }
    return { valid: true };
  }

  private isApprovedLocalOrPrivateUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (
        host === '127.0.0.1' ||
        host === 'localhost' ||
        host === '::1' ||
        host === 'ollama' ||
        host.endsWith('.internal') ||
        host.endsWith('.local')
      ) {
        return true;
      }
      if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
      const m = host.match(/^172\.(\d+)\./);
      if (m) {
        const second = Number(m[1]);
        return second >= 16 && second <= 31;
      }
      return false;
    } catch {
      return false;
    }
  }
}
