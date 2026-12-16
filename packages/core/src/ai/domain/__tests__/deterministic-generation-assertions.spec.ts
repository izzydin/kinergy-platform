import {
  ControlledContextChunk,
  NormalizedGenerationResult,
} from '../evaluation/evaluation-contracts';
import {
  DeterministicGenerationAssertionInput,
  evaluateDeterministicGenerationAssertions,
} from '../evaluation/deterministic-generation-assertions';

const CHUNK_1: ControlledContextChunk = {
  chunkKey: 'chk-1',
  documentKey: 'KYN-DOC-DEMO-02',
  documentTitle: 'Políticas de Membresía del Gimnasio',
  revisionNumber: 1,
  content: 'Plan Mensual Básico cuesta $35.000 CLP por 30 días continuos.',
  // Optional pageNumber & sectionPath omitted to test valid optional metadata omission
};

const CHUNK_PDF: ControlledContextChunk = {
  chunkKey: 'chk-pdf',
  documentKey: 'KYN-DOC-DEMO-03',
  documentTitle: 'Servicios de Kinesiología y Readaptación Funcional',
  revisionNumber: 1,
  content: 'Ante sospecha de fractura se suspende la sesión y se deriva a traumatología.',
  pageNumber: 2,
};

function makeGen(overrides: Partial<NormalizedGenerationResult> = {}): NormalizedGenerationResult {
  return {
    query: '¿Cuánto cuesta el Plan Mensual Básico?',
    contextRef: { contextHash: 'ctx_1', includedChunkIds: ['chk-1'] },
    answer: 'El Plan Mensual Básico cuesta $35.000 CLP y dura 30 días continuos.',
    grounded: true,
    citedChunkIds: ['chk-1'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'mock',
    modelIdentifier: 'mock-qwen3',
    promptVersion: 'kinergy-rag-v1.0.0',
    generationParameters: { temperature: 0.1, maxTokens: 256, contextWindow: 4096 },
    inputTokens: { available: true, value: 100 },
    outputTokens: { available: true, value: 20 },
    timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
    totalDurationMs: 12,
    status: 'COMPLETED',
    ...overrides,
  };
}

function makeInput(
  overrides: Partial<DeterministicGenerationAssertionInput> = {},
): DeterministicGenerationAssertionInput {
  return {
    caseId: 'KYN-EVAL-POL-001',
    generation: makeGen(),
    answerability: { status: 'answerable', abstentionExpected: false },
    contextChunks: [CHUNK_1],
    expectedSources: [
      {
        documentKey: 'KYN-DOC-DEMO-02',
        revisionNumber: 1,
        chunkKey: 'chk-1',
        requirement: 'required',
      },
    ],
    requiredFacts: [
      { criterionId: 'F1', kind: 'price', expectedValue: '$35.000 CLP' },
      { criterionId: 'F2', kind: 'duration', expectedValue: '30 días' },
    ],
    prohibitedClaims: [
      { criterionId: 'P1', prohibitedPattern: '$90.000 CLP', rationale: 'Wrong plan price' },
    ],
    ...overrides,
  };
}

describe('AI-12.4.3 Deterministic Generation Assertions', () => {
  it('passes all 6 dimensions on valid grounded answer with currency/accent normalization and optional metadata omitted', () => {
    const report = evaluateDeterministicGenerationAssertions(
      makeInput({
        generation: makeGen({
          answer: 'El plan mensual basico tiene valor de 35000 clp por 30 dias.',
        }),
      }),
    );

    expect(report.anyFailed).toBe(false);
    expect(report.dimensions.requiredContent.status).toBe('PASS');
    expect(report.dimensions.prohibitedContent.status).toBe('PASS');
    expect(report.dimensions.citationReference.status).toBe('PASS');
    expect(report.dimensions.citationOwnership.status).toBe('PASS');
    expect(report.dimensions.citationMetadata.status).toBe('PASS');
    expect(report.dimensions.abstentionStructure.status).toBe('PASS');
  });

  it('never normalizes away distinct prices or durations and catches prohibited claims', () => {
    const report = evaluateDeterministicGenerationAssertions(
      makeInput({
        generation: makeGen({
          answer: 'El plan cuesta $90.000 CLP por 90 días.',
        }),
      }),
    );

    expect(report.anyFailed).toBe(true);
    expect(report.dimensions.requiredContent.status).toBe('FAIL');
    expect(report.dimensions.prohibitedContent.status).toBe('FAIL');
  });

  it('marks semantic-only criteria as NOT_EVALUABLE rather than fragile string matching', () => {
    const report = evaluateDeterministicGenerationAssertions(
      makeInput({
        requiredFacts: [
          {
            criterionId: 'SEM-1',
            kind: 'requires_semantic_judge',
            expectedValue: 'Explains clinical referral rationale clearly',
          },
        ],
      }),
    );

    expect(report.dimensions.requiredContent.status).toBe('NOT_EVALUABLE');
    expect(report.dimensions.requiredContent.notEvaluableCount).toBe(1);
    expect(report.anyFailed).toBe(false);
  });

  it('detects unknown/out-of-context citations, wrong document ownership, wrong revision, and forged metadata', () => {
    // 1. Unknown / out-of-context citation
    const unknownCit = evaluateDeterministicGenerationAssertions(
      makeInput({
        generation: makeGen({ citedChunkIds: ['chk-foreign'] }),
      }),
    );
    expect(unknownCit.dimensions.citationReference.status).toBe('FAIL');

    // 2. Correct chunkId but wrong documentId & revisionNumber claimed by model
    const wrongOwner = evaluateDeterministicGenerationAssertions(
      makeInput({
        modelCitations: [{ chunkId: 'chk-1', documentId: 'KYN-DOC-DEMO-99', revisionNumber: 9 }],
      }),
    );
    expect(wrongOwner.dimensions.citationReference.status).toBe('PASS');
    expect(wrongOwner.dimensions.citationOwnership.status).toBe('FAIL');
    expect(wrongOwner.anyFailed).toBe(true); // preserved even though other dimensions pass

    // 3. Forged documentName, pageNumber, and excerpt
    const forgedMeta = evaluateDeterministicGenerationAssertions(
      makeInput({
        contextChunks: [CHUNK_PDF],
        expectedSources: [
          {
            documentKey: 'KYN-DOC-DEMO-03',
            revisionNumber: 1,
            chunkKey: 'chk-pdf',
            requirement: 'required',
          },
        ],
        generation: makeGen({
          answer: 'Se suspende y deriva a traumatología.',
          citedChunkIds: ['chk-pdf'],
        }),
        requiredFacts: [
          { criterionId: 'F1', kind: 'normalized_phrase', expectedValue: 'traumatología' },
        ],
        prohibitedClaims: [],
        modelCitations: [
          {
            chunkId: 'chk-pdf',
            documentId: 'KYN-DOC-DEMO-03',
            revisionNumber: 1,
            documentName: 'Documento Inventado',
            pageNumber: 99,
            excerpt: 'Texto completamente inventado por el modelo',
          },
        ],
      }),
    );
    expect(forgedMeta.dimensions.citationOwnership.status).toBe('PASS');
    expect(forgedMeta.dimensions.citationMetadata.status).toBe('FAIL');
    expect(forgedMeta.dimensions.citationMetadata.failCount).toBe(1);
  });

  it('fails missing required documentTitle metadata on authoritative chunk', () => {
    const missingTitle = evaluateDeterministicGenerationAssertions(
      makeInput({
        contextChunks: [{ ...CHUNK_1, documentTitle: '   ' }],
      }),
    );
    expect(missingTitle.dimensions.citationMetadata.status).toBe('FAIL');
  });

  it('validates abstention structure and distinguishes empty, malformed, and provider failures', () => {
    // Valid abstention
    const validAbstain = evaluateDeterministicGenerationAssertions(
      makeInput({
        answerability: {
          status: 'unanswerable',
          abstentionExpected: true,
          expectedAbstentionReason: 'OUT_OF_DOMAIN',
        },
        requiredFacts: [],
        prohibitedClaims: [],
        expectedSources: [],
        generation: makeGen({
          answer: 'No se dispone de información verificada en la base autorizada.',
          grounded: false,
          citedChunkIds: [],
          abstentionReason: 'OUT_OF_DOMAIN',
          status: 'ABSTAINED',
        }),
      }),
    );
    expect(validAbstain.anyFailed).toBe(false);
    expect(validAbstain.dimensions.abstentionStructure.status).toBe('PASS');
    expect(validAbstain.dimensions.citationReference.status).toBe('PASS');

    // Empty response
    const emptyRes = evaluateDeterministicGenerationAssertions(
      makeInput({ generation: makeGen({ answer: '   ' }) }),
    );
    expect(emptyRes.dimensions.abstentionStructure.status).toBe('FAIL');

    // Provider timeout / malformed output never treated as valid abstention
    const timeoutRes = evaluateDeterministicGenerationAssertions(
      makeInput({
        answerability: {
          status: 'unanswerable',
          abstentionExpected: true,
          expectedAbstentionReason: 'OUT_OF_DOMAIN',
        },
        requiredFacts: [],
        prohibitedClaims: [],
        expectedSources: [],
        generation: makeGen({ status: 'TIMEOUT', grounded: false, citedChunkIds: [] }),
      }),
    );
    expect(timeoutRes.dimensions.abstentionStructure.status).toBe('FAIL');

    const malformedRes = evaluateDeterministicGenerationAssertions(
      makeInput({ generation: makeGen({ status: 'MALFORMED_OUTPUT', grounded: false }) }),
    );
    expect(malformedRes.dimensions.abstentionStructure.status).toBe('FAIL');
  });
});
