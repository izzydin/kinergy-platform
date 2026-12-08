import { Injectable, Logger } from '@nestjs/common';
import {
  DataClassification,
  InitialKnowledgeCategory,
  PERMITTED_INITIAL_CATEGORIES,
  PERMITTED_INITIAL_CLASSIFICATIONS,
} from '@kinergy-platform/core';

export type SensitiveContentOutcome =
  'APPROVED' | 'REJECTED' | 'QUARANTINED' | 'REVIEW_REQUIRED' | 'SCREENING_FAILED';

export interface SensitiveContentDetectionInput {
  readonly tenantId: string;
  readonly documentId?: string;
  readonly title: string;
  readonly description?: string | null;
  readonly originalFileName?: string | null;
  readonly category: InitialKnowledgeCategory | string;
  readonly dataClassification: DataClassification | string;
  readonly extractedText: string;
  readonly timeoutMs?: number;
}

export interface SensitiveContentDetectionResult {
  readonly outcome: SensitiveContentOutcome;
  readonly reasonCode: string;
  readonly detectedSignals: readonly string[];
  readonly requiresHumanReview: boolean;
  readonly durationMs: number;
}

const DEFAULT_DETECTION_TIMEOUT_MS = 2000;
const MAX_SCAN_CHARACTERS = 500_000;

/**
 * Deterministic, strictly local multi-layer sensitive content screening service.
 *
 * Enforces AI-10.9-02 / AI-10.9-04 initial release privacy boundaries:
 * - Never sends document contents to external providers.
 * - Never logs raw document text or matched PII/clinical snippets.
 * - Fails closed on prohibited content, mixed operational+clinical content,
 *   ambiguous signals, empty text, timeouts, or internal errors.
 */
@Injectable()
export class SensitiveContentDetectorService {
  private readonly logger = new Logger(SensitiveContentDetectorService.name);

  // Layer 1: Personal & patient identifiers (regexes checked on bounded slices)
  private static readonly CI_DNI_MRN_PATTERN =
    /\b(?:c\.?i\.?|cédula(?:\s+de\s+identidad)?|dni|mrn|historia\s+cl[ií]nica\s*(?:n[°º#:]|id)?|nro\.?\s*de\s*ficha|ssn|pasaporte)\s*[:#-]?\s*[a-z0-9-]{5,20}\b/i;

  private static readonly DOB_PATIENT_PATTERN =
    /\b(?:fecha\s+de\s+nacimiento|date\s+of\s+birth|dob|f\.?\s*nac\.?)\s*[:#-]?\s*\d{1,4}[/-]\d{1,2}[/-]\d{1,4}\b/i;

  private static readonly EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

  private static readonly PHONE_PATTERN =
    /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}/;

  private static readonly PATIENT_NAMED_PATTERN =
    /\b(?:nombre\s+del\s+paciente|patient\s+name|paciente\s*:|patient\s*:)\s*[a-záéíóúñ]{2,}/i;

  // Layer 2: Structured SOAP & clinical record headings
  private static readonly SOAP_SECTION_PATTERNS: ReadonlyArray<{
    readonly code: string;
    readonly regex: RegExp;
  }> = [
    {
      code: 'SOAP_SUBJECTIVE',
      regex: /(?:(?:^|\n)\s*s\s*[-–:]|\b(?:subjective|subjetivo)\s*:)/im,
    },
    {
      code: 'SOAP_OBJECTIVE',
      regex: /(?:(?:^|\n)\s*o\s*[-–:]|\b(?:objective|objetivo)\s*:)/im,
    },
    {
      code: 'SOAP_ASSESSMENT',
      regex:
        /(?:(?:^|\n)\s*a\s*[-–:]|\b(?:assessment|evaluaci[oó]n|impresi[oó]n\s+diagn[oó]stica)\s*:)/im,
    },
    {
      code: 'SOAP_PLAN',
      regex: /(?:(?:^|\n)\s*p\s*[-–:]|\bplan(?:\s+de\s+tratamiento)?\s*:)/im,
    },
  ];

  private static readonly CLINICAL_RECORD_HEADINGS: readonly RegExp[] = [
    /\bmotivo\s+de\s+consulta\b/i,
    /\bhistoria\s+cl[ií]nica\b/i,
    /\bantecedentes\s+(?:personales|patol[oó]gicos|familiares|cl[ií]nicos)\b/i,
    /\bexploraci[oó]n\s+f[ií]sica\b/i,
    /\bsignos\s+vitales\b/i,
    /\bdiagn[oó]stico\s+(?:presuntivo|definitivo|cl[ií]nico|principal)\b/i,
    /\bevoluci[oó]n\s+cl[ií]nica\b/i,
    /\breceta\s+m[eé]dica\b/i,
    /\bchief\s+complaint\b/i,
    /\bhistory\s+of\s+present\s+illness\b/i,
    /\bphysical\s+examination\b/i,
    /\bvital\s+signs\b/i,
    /\bdifferential\s+diagnosis\b/i,
    /\bclinical\s+assessment\b/i,
  ];

  // Layer 3: Clinical / medical terminology indicators
  private static readonly CLINICAL_TERMS: readonly RegExp[] = [
    /\bpaciente\b/i,
    /\bpatient\b/i,
    /\bdiagn[oó]stico\b/i,
    /\bdiagnosis\b/i,
    /\bs[ií]ntomas\b/i,
    /\bsymptoms\b/i,
    /\bprescripci[oó]n\b/i,
    /\bprescription\b/i,
    /\bcie-?10\b/i,
    /\bicd-?10\b/i,
    /\bpresi[oó]n\s+arterial\b/i,
    /\bfrecuencia\s+card[ií]aca\b/i,
    /\bsaturaci[oó]n\s+de\s+ox[ií]geno\b/i,
    /\balergias\b/i,
    /\ballergies\b/i,
    /\bpatolog[ií]a\b/i,
    /\bpathology\b/i,
    /\btratamiento\s+farmacol[oó]gico\b/i,
    /\bmedication\s+dosage\b/i,
    /\bescala\s+visual\s+anal[oó]gica\b/i,
    /\bconsentimiento\s+informado\b/i,
    /\bepicrisis\b/i,
    /\banamnesis\b/i,
  ];

  // Filename/title prohibited hints
  private static readonly PROHIBITED_METADATA_HINT =
    /\b(?:historia[_\s-]*cl[ií]nica|soap[_\s-]*note|patient[_\s-]*record|expediente[_\s-]*m[eé]dico|ficha[_\s-]*cl[ií]nica|medical[_\s-]*record|phi|ehr|emr)\b/i;

  public validateCategoryAndClassification(
    category: string,
    dataClassification: string,
  ): { valid: boolean; reasonCode?: string } {
    if (!PERMITTED_INITIAL_CATEGORIES.has(category)) {
      return { valid: false, reasonCode: 'UNSUPPORTED_INITIAL_CATEGORY' };
    }

    if (!PERMITTED_INITIAL_CLASSIFICATIONS.has(dataClassification as DataClassification)) {
      return { valid: false, reasonCode: 'PROHIBITED_DATA_CLASSIFICATION' };
    }

    return { valid: true };
  }

  public async screenContent(
    input: SensitiveContentDetectionInput,
  ): Promise<SensitiveContentDetectionResult> {
    const start = Date.now();
    const timeoutMs = input.timeoutMs ?? DEFAULT_DETECTION_TIMEOUT_MS;

    try {
      const result = await this.runWithTimeout(
        () => this.executeScreening(input, start, timeoutMs),
        timeoutMs,
      );
      return result;
    } catch (error) {
      const durationMs = Date.now() - start;
      const isTimeout =
        error instanceof Error && error.message === 'SENSITIVE_CONTENT_DETECTION_TIMEOUT';
      const reasonCode = isTimeout ? 'DETECTION_TIMEOUT' : 'DETECTION_FAILED';

      this.logger.warn(
        `Sensitive content screening failed closed for tenant='${input.tenantId}' doc='${input.documentId ?? 'pending'}' reason='${reasonCode}' durationMs=${durationMs}`,
      );

      return {
        outcome: 'SCREENING_FAILED',
        reasonCode,
        detectedSignals: [reasonCode],
        requiresHumanReview: false,
        durationMs,
      };
    }
  }

  private async runWithTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T> {
    if (timeoutMs <= 0) {
      throw new Error('SENSITIVE_CONTENT_DETECTION_TIMEOUT');
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('SENSITIVE_CONTENT_DETECTION_TIMEOUT'));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async executeScreening(
    input: SensitiveContentDetectionInput,
    startTime: number,
    timeoutMs: number,
  ): Promise<SensitiveContentDetectionResult> {
    // 1. Validate category and classification first
    const scopeCheck = this.validateCategoryAndClassification(
      String(input.category),
      String(input.dataClassification),
    );
    if (!scopeCheck.valid) {
      return {
        outcome: 'REJECTED',
        reasonCode: scopeCheck.reasonCode!,
        detectedSignals: [scopeCheck.reasonCode!],
        requiresHumanReview: false,
        durationMs: Date.now() - startTime,
      };
    }

    const rawText = input.extractedText ?? '';
    if (rawText.trim().length === 0) {
      return {
        outcome: 'SCREENING_FAILED',
        reasonCode: 'EMPTY_EXTRACTED_TEXT',
        detectedSignals: ['EMPTY_EXTRACTED_TEXT'],
        requiresHumanReview: false,
        durationMs: Date.now() - startTime,
      };
    }

    // Yield once so timeout races can trigger cleanly under synchronous workloads
    await Promise.resolve();
    if (Date.now() - startTime > timeoutMs) {
      throw new Error('SENSITIVE_CONTENT_DETECTION_TIMEOUT');
    }

    const metadataText = [input.title, input.description ?? '', input.originalFileName ?? ''].join(
      '\n',
    );
    const boundedContent = rawText.slice(0, MAX_SCAN_CHARACTERS);
    const combinedText = `${metadataText}\n${boundedContent}`;

    const signals: string[] = [];

    // 2. Metadata spoofing / prohibited filename-title check
    if (SensitiveContentDetectorService.PROHIBITED_METADATA_HINT.test(metadataText)) {
      signals.push('PROHIBITED_METADATA_HINT');
    }

    // 3. Layer 1: Personal / Patient Identifiers
    const hasNationalOrMedicalId =
      SensitiveContentDetectorService.CI_DNI_MRN_PATTERN.test(combinedText);
    const hasDob = SensitiveContentDetectorService.DOB_PATIENT_PATTERN.test(combinedText);
    const hasNamedPatient =
      SensitiveContentDetectorService.PATIENT_NAMED_PATTERN.test(combinedText);
    const hasEmail = SensitiveContentDetectorService.EMAIL_PATTERN.test(combinedText);
    const hasPhone = SensitiveContentDetectorService.PHONE_PATTERN.test(combinedText);

    if (hasNationalOrMedicalId) signals.push('NATIONAL_OR_MEDICAL_ID');
    if (hasDob) signals.push('DATE_OF_BIRTH_WITH_LABEL');
    if (hasNamedPatient) signals.push('PATIENT_NAMED_HEADER');
    if (hasEmail) signals.push('EMAIL_ADDRESS_PRESENT');
    if (hasPhone) signals.push('PHONE_NUMBER_PRESENT');

    // 4. Layer 2: Structured SOAP & Clinical Record Headings
    const matchedSoapSections = SensitiveContentDetectorService.SOAP_SECTION_PATTERNS.filter((p) =>
      p.regex.test(combinedText),
    ).map((p) => p.code);

    if (matchedSoapSections.length >= 2) {
      signals.push('SOAP_STRUCTURE_DETECTED');
    }

    const clinicalHeadingsCount = SensitiveContentDetectorService.CLINICAL_RECORD_HEADINGS.filter(
      (re) => re.test(combinedText),
    ).length;

    if (clinicalHeadingsCount > 0) {
      signals.push(`CLINICAL_HEADINGS_${clinicalHeadingsCount}`);
    }

    // 5. Layer 3: Clinical Terminology Density
    const matchedClinicalTermsCount = SensitiveContentDetectorService.CLINICAL_TERMS.filter((re) =>
      re.test(combinedText),
    ).length;

    if (matchedClinicalTermsCount >= 3) {
      signals.push(`CLINICAL_TERMINOLOGY_CLUSTER_${matchedClinicalTermsCount}`);
    } else if (matchedClinicalTermsCount >= 1) {
      signals.push(`CLINICAL_TERMINOLOGY_LOW_${matchedClinicalTermsCount}`);
    }

    // 6. Decision Matrix (Fail-Closed)
    const strongClinicalOrPhiSignals =
      hasNationalOrMedicalId ||
      hasDob ||
      hasNamedPatient ||
      matchedSoapSections.length >= 2 ||
      clinicalHeadingsCount >= 2 ||
      (clinicalHeadingsCount >= 1 && matchedClinicalTermsCount >= 2) ||
      matchedClinicalTermsCount >= 4 ||
      (signals.includes('PROHIBITED_METADATA_HINT') && matchedClinicalTermsCount >= 1);

    if (strongClinicalOrPhiSignals) {
      const reasonCode =
        matchedSoapSections.length >= 2
          ? 'SENSITIVE_CONTENT_SOAP_DETECTED'
          : hasNationalOrMedicalId || hasDob || hasNamedPatient
            ? 'SENSITIVE_CONTENT_PII_PHI_DETECTED'
            : 'SENSITIVE_CONTENT_CLINICAL_DETECTED';

      this.logger.warn(
        `Quarantined document doc='${input.documentId ?? 'pending'}' tenant='${input.tenantId}' reason='${reasonCode}' signalCount=${signals.length}`,
      );

      return {
        outcome: 'QUARANTINED',
        reasonCode,
        detectedSignals: Object.freeze(signals),
        requiresHumanReview: true,
        durationMs: Date.now() - startTime,
      };
    }

    // Ambiguous / borderline cases (e.g. personal contact info or single clinical heading/term)
    // Fail closed into PENDING_REVIEW so a reviewer must explicitly approve before RAG indexing.
    const ambiguousSignals =
      signals.includes('PROHIBITED_METADATA_HINT') ||
      clinicalHeadingsCount === 1 ||
      (matchedClinicalTermsCount >= 2 && (hasEmail || hasPhone)) ||
      (hasEmail && hasPhone && matchedClinicalTermsCount >= 1);

    if (ambiguousSignals) {
      this.logger.log(
        `Flagged document for human scope review doc='${input.documentId ?? 'pending'}' tenant='${input.tenantId}' signalCount=${signals.length}`,
      );

      return {
        outcome: 'REVIEW_REQUIRED',
        reasonCode: 'AMBIGUOUS_SENSITIVE_SIGNALS',
        detectedSignals: Object.freeze(signals),
        requiresHumanReview: true,
        durationMs: Date.now() - startTime,
      };
    }

    return {
      outcome: 'APPROVED',
      reasonCode: 'SCOPE_SCREENING_PASSED',
      detectedSignals: Object.freeze(signals),
      requiresHumanReview: false,
      durationMs: Date.now() - startTime,
    };
  }
}
