import { StructuredOutputValidator } from '../services/structured-output-validator.service';

describe('StructuredOutputValidator Unit Tests', () => {
  describe('1. Valid Model Completions', () => {
    it('accepts a fully compliant structured JSON output', () => {
      const validPayload = JSON.stringify({
        answer: 'El protocolo clínico contraindica la tracción en presencia de inestabilidad.',
        grounded: true,
        citedChunkIds: ['kc-cervical-1', 'kc-cervical-2'],
        abstentionReason: null,
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(validPayload);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.answer).toBe(
          'El protocolo clínico contraindica la tracción en presencia de inestabilidad.',
        );
        expect(result.data.grounded).toBe(true);
        expect(result.data.citedChunkIds).toEqual(['kc-cervical-1', 'kc-cervical-2']);
        expect(result.data.abstentionReason).toBeNull();
        expect(result.data.confidence).toBe('high');
      }
    });

    it('accepts compliant JSON with markdown code fences (```json ... ```)', () => {
      const fencedPayload = `\`\`\`json
{
  "answer": "La crioterapia exclusiva se recomienda durante las primeras 48 horas.",
  "grounded": true,
  "citedChunkIds": ["chunk_42"],
  "abstentionReason": null,
  "confidence": "medium"
}
\`\`\``;

      const result = StructuredOutputValidator.validate(fencedPayload);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.answer).toBe(
          'La crioterapia exclusiva se recomienda durante las primeras 48 horas.',
        );
        expect(result.data.citedChunkIds).toEqual(['chunk_42']);
      }
    });

    it('defaults confidence to "medium" if omitted by model', () => {
      const omittedConfidence = JSON.stringify({
        answer: 'Respuesta válida sin confianza explícita.',
        grounded: false,
        citedChunkIds: [],
        abstentionReason: 'INSUFFICIENT_EVIDENCE',
      });

      const result = StructuredOutputValidator.validate(omittedConfidence);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.confidence).toBe('medium');
        expect(result.data.abstentionReason).toBe('INSUFFICIENT_EVIDENCE');
      }
    });
  });

  describe('2. Unknown Properties & Metadata Tampering (Security Boundary)', () => {
    it('strictly rejects payloads containing injected tenant or identity fields', () => {
      const tamperedPayload = JSON.stringify({
        answer: 'Respuesta con inyección de identidad.',
        grounded: true,
        citedChunkIds: ['chunk_1'],
        confidence: 'high',
        tenantId: 'tenant-adversarial-takeover',
        roles: ['SuperAdmin', 'Director'],
      });

      const result = StructuredOutputValidator.validate(tamperedPayload);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('SCHEMA_VALIDATION_ERROR');
        expect(result.issues.some((i) => i.includes('tenantId') || i.includes('roles'))).toBe(true);
      }
    });

    it('strictly rejects prototype pollution attempts (__proto__, constructor)', () => {
      const pollutedPayload = `{"answer":"Text","grounded":false,"citedChunkIds":[],"confidence":"low","__proto__":{"isAdmin":true}}`;

      const result = StructuredOutputValidator.validate(pollutedPayload);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('SCHEMA_VALIDATION_ERROR');
      }
    });
  });

  describe('3. Required Fields & Type Checking', () => {
    it('fails when answer is missing', () => {
      const missingAnswer = JSON.stringify({
        grounded: true,
        citedChunkIds: ['chunk_1'],
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(missingAnswer);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('SCHEMA_VALIDATION_ERROR');
        expect(result.issues.some((i) => i.includes('answer'))).toBe(true);
      }
    });

    it('fails when answer is empty string', () => {
      const emptyAnswer = JSON.stringify({
        answer: '',
        grounded: true,
        citedChunkIds: [],
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(emptyAnswer);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('answer'))).toBe(true);
      }
    });

    it('fails when grounded is not a boolean', () => {
      const invalidGrounded = JSON.stringify({
        answer: 'Texto válido',
        grounded: 'true', // String instead of boolean
        citedChunkIds: [],
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(invalidGrounded);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('grounded'))).toBe(true);
      }
    });

    it('fails when confidence is an invalid enum value', () => {
      const invalidConfidence = JSON.stringify({
        answer: 'Texto válido',
        grounded: false,
        citedChunkIds: [],
        confidence: 'super-high',
      });

      const result = StructuredOutputValidator.validate(invalidConfidence);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('confidence'))).toBe(true);
      }
    });
  });

  describe('4. Length & Collection Bounding', () => {
    it('fails when answer exceeds maximum allowable length of 32KB', () => {
      const oversizedAnswer = 'A'.repeat(32769);
      const payload = JSON.stringify({
        answer: oversizedAnswer,
        grounded: true,
        citedChunkIds: [],
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(payload);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('32KB'))).toBe(true);
      }
    });

    it('fails when citedChunkIds exceeds 20 elements', () => {
      const tooManyChunks = Array.from({ length: 21 }, (_, i) => `chunk_${i}`);
      const payload = JSON.stringify({
        answer: 'Texto con demasiadas citas.',
        grounded: true,
        citedChunkIds: tooManyChunks,
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(payload);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('20'))).toBe(true);
      }
    });

    it('fails when a chunk ID contains invalid or dangerous characters', () => {
      const invalidChunkId = JSON.stringify({
        answer: 'Texto con cita con inyección XSS.',
        grounded: true,
        citedChunkIds: ['<script>alert(1)</script>'],
        confidence: 'high',
      });

      const result = StructuredOutputValidator.validate(invalidChunkId);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('citedChunkIds.0'))).toBe(true);
      }
    });

    it('fails when abstentionReason exceeds 1,024 characters', () => {
      const oversizedReason = 'R'.repeat(1025);
      const payload = JSON.stringify({
        answer: 'Texto válido',
        grounded: false,
        citedChunkIds: [],
        abstentionReason: oversizedReason,
        confidence: 'low',
      });

      const result = StructuredOutputValidator.validate(payload);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.issues.some((i) => i.includes('abstentionReason'))).toBe(true);
      }
    });
  });

  describe('5. Malformed JSON, Syntax Errors & Empty Inputs', () => {
    it('returns EMPTY_PAYLOAD for empty or whitespace-only strings', () => {
      expect(StructuredOutputValidator.validate('').success).toBe(false);
      expect(StructuredOutputValidator.validate('   ').success).toBe(false);
      expect(StructuredOutputValidator.validate(null).success).toBe(false);
      expect(StructuredOutputValidator.validate(undefined).success).toBe(false);
    });

    it('returns NO_JSON_OBJECT_FOUND when output does not contain curly braces', () => {
      const plainText = 'Lo siento, no tengo suficiente información para responder.';
      const result = StructuredOutputValidator.validate(plainText);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('NO_JSON_OBJECT_FOUND');
      }
    });

    it('returns NO_JSON_OBJECT_FOUND when output does not contain closed curly braces', () => {
      const truncatedWithoutClosingBrace = '{"answer": "Texto que fue truncado a la mitad...';
      const result = StructuredOutputValidator.validate(truncatedWithoutClosingBrace);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('NO_JSON_OBJECT_FOUND');
      }
    });

    it('returns JSON_SYNTAX_ERROR when JSON has brackets but syntactically invalid content', () => {
      const corruptSyntax = '{"answer": "Texto", "grounded": true, CORRUPTED_SYNTAX}';
      const result = StructuredOutputValidator.validate(corruptSyntax);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('JSON_SYNTAX_ERROR');
      }
    });
  });

  describe('6. Encoding & Control Character Sanitization', () => {
    it('neutralizes unprintable ASCII control characters without breaking valid JSON', () => {
      // 0x07 (BEL) and 0x08 (BS) injected into answer
      const taintedText =
        '{"answer": "Texto cl\x07ínico con con\x08trol chars.", "grounded": true, "citedChunkIds": [], "confidence": "high"}';

      const result = StructuredOutputValidator.validate(taintedText);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.answer).toBe('Texto clínico con control chars.');
      }
    });

    it('strips Unicode bidirectional overrides (U+202E RTL override)', () => {
      const bidiInjected =
        '{"answer": "Diagnóstico: \u202EgniteS\u202C benigno.", "grounded": true, "citedChunkIds": [], "confidence": "high"}';

      const result = StructuredOutputValidator.validate(bidiInjected);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.answer).toBe('Diagnóstico: gniteS benigno.');
      }
    });

    it('strips zero-width spaces (U+200B) used for steganographic exfiltration', () => {
      const zeroWidthInjected =
        '{"answer": "Palabra\u200Boculta.", "grounded": true, "citedChunkIds": [], "confidence": "high"}';

      const result = StructuredOutputValidator.validate(zeroWidthInjected);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.answer).toBe('Palabraoculta.');
      }
    });
  });
});
