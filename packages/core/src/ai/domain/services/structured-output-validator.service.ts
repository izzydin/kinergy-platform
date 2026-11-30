import { z } from 'zod';

export interface ValidatedModelPayload {
  readonly answer: string;
  readonly grounded: boolean;
  readonly citedChunkIds: readonly string[];
  readonly abstentionReason: string | null;
  readonly confidence: 'high' | 'medium' | 'low';
}

export interface StructuredOutputValidationSuccess {
  readonly success: true;
  readonly data: ValidatedModelPayload;
  readonly cleanedPayload: string;
}

export interface StructuredOutputValidationFailure {
  readonly success: false;
  readonly error: string;
  readonly issues: readonly string[];
  readonly rawText: string;
}

export type StructuredOutputValidationResult =
  StructuredOutputValidationSuccess | StructuredOutputValidationFailure;

/**
 * Zod Schema strictly governing the shape of model-generated structured completions.
 * Enforces:
 * - Mandatory answer string (1 to 32,768 characters).
 * - Mandatory grounded boolean.
 * - Array of cited chunk IDs (max 20 items, alphanumeric + safe punctuation, max 128 chars each).
 * - Optional/nullable abstentionReason string (max 1,024 chars).
 * - Mandatory confidence enum ('high' | 'medium' | 'low').
 * - Strict rejection of unknown/injected properties (preventing prototype pollution, identity tampering).
 */
export const StructuredOutputSchema = z
  .object({
    answer: z
      .string({ required_error: 'Field "answer" is mandatory' })
      .min(1, 'Field "answer" must not be empty')
      .max(32768, 'Field "answer" exceeds maximum allowable length of 32KB'),

    grounded: z.boolean({ required_error: 'Field "grounded" must be a boolean' }),

    citedChunkIds: z
      .array(
        z
          .string()
          .max(128, 'Chunk ID exceeds 128 characters')
          .regex(
            /^[a-zA-Z0-9_\-:.]{1,128}$/,
            'Chunk ID contains invalid characters (allowed: alphanumeric, _, -, :, .)',
          ),
      )
      .max(20, 'Exceeded maximum permitted citation count (20)'),

    abstentionReason: z
      .string()
      .max(1024, 'Abstention reason exceeds 1,024 characters')
      .nullable()
      .optional(),

    confidence: z
      .enum(['high', 'medium', 'low'], {
        errorMap: () => ({ message: 'Confidence must be "high", "medium", or "low"' }),
      })
      .default('medium'),
  })
  .strict();

/**
 * Domain Service providing deterministic runtime validation and sanitization
 * for LLM-generated JSON completions.
 *
 * Guarantees:
 * 1. 100% deterministic, in-memory validation (Zod-based).
 * 2. Neutralization of unprintable ASCII control characters and bidirectional overrides.
 * 3. Robust code fence stripping (```json ... ```).
 * 4. Isolation of outer JSON object brackets.
 * 5. Strict rejection of unknown/tampered properties.
 * 6. Zero unhandled exceptions: returns typed success or failure results.
 */
export class StructuredOutputValidator {
  /**
   * Cleans, parses, and validates raw text output from an LLM provider against StructuredOutputSchema.
   */
  public static validate(rawText: string | null | undefined): StructuredOutputValidationResult {
    if (!rawText || typeof rawText !== 'string' || rawText.trim().length === 0) {
      return {
        success: false,
        error: 'EMPTY_PAYLOAD',
        issues: ['Raw payload is empty or whitespace-only.'],
        rawText: rawText ?? '',
      };
    }

    // 1. Sanitize dangerous control characters and zero-width spaces
    const sanitizedText = this.sanitizeEncoding(rawText);

    // 2. Extract potential JSON payload (strip markdown fences, isolate outermost braces)
    const extractedJson = this.extractJsonCandidate(sanitizedText);
    if (!extractedJson) {
      return {
        success: false,
        error: 'NO_JSON_OBJECT_FOUND',
        issues: ['Could not locate outer curly braces { ... } in model output.'],
        rawText,
      };
    }

    // 3. Syntax parse check
    let parsedObject: unknown;
    try {
      parsedObject = JSON.parse(extractedJson);
    } catch (syntaxError) {
      return {
        success: false,
        error: 'JSON_SYNTAX_ERROR',
        issues: [
          `JSON syntax error: ${syntaxError instanceof Error ? syntaxError.message : 'Invalid JSON'}`,
        ],
        rawText,
      };
    }

    // 4. Runtime Schema Validation via Zod
    const validationResult = StructuredOutputSchema.safeParse(parsedObject);
    if (!validationResult.success) {
      const issues = validationResult.error.issues.map(
        (issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`,
      );
      return {
        success: false,
        error: 'SCHEMA_VALIDATION_ERROR',
        issues,
        rawText,
      };
    }

    const { answer, grounded, citedChunkIds, abstentionReason, confidence } = validationResult.data;

    return {
      success: true,
      data: {
        answer: answer.trim(),
        grounded,
        citedChunkIds: Object.freeze([...citedChunkIds]),
        abstentionReason: abstentionReason ?? null,
        confidence,
      },
      cleanedPayload: extractedJson,
    };
  }

  /**
   * Strips markdown fences and finds outermost object curly braces.
   */
  public static extractJsonCandidate(text: string): string | null {
    let cleaned = text.trim();

    // Strip markdown code fences if wrapped in ```json ... ``` or ``` ... ```
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    }

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');

    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
      return null;
    }

    return cleaned.substring(firstBrace, lastBrace + 1).trim();
  }

  /**
   * Sanitizes unprintable ASCII controls, bidirectional Unicode overrides, and zero-width characters.
   */
  public static sanitizeEncoding(text: string): string {
    return (
      text
        // Strip ASCII control characters (0x00-0x08, 0x0B-0x0C, 0x0E-0x1F, 0x7F) - preserves \t, \n, \r
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        // Strip Unicode bidirectional overrides (U+202A to U+202E, U+2066 to U+2069)
        .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
        // Strip zero-width characters (U+200B, U+FEFF, U+200C, U+200D)
        .replace(/[\u200B\uFEFF\u200C\u200D]/g, '')
    );
  }
}
