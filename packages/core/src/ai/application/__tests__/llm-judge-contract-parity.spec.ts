import {
  buildJudgePrompt,
  ILLMProviderPort,
  LlmJudgeAdapter,
  STRUCTURED_JUDGE_JSON_SCHEMA,
  StructuredJudgeRawSchema,
} from '@kinergy-platform/core';

function makeMockProvider(responseText: string): {
  provider: ILLMProviderPort;
  calls: Array<{ prompt: string; format: unknown }>;
} {
  const calls: Array<{ prompt: string; format: unknown }> = [];
  const provider: ILLMProviderPort = {
    generateText: async (prompt, opts) => {
      calls.push({ prompt, format: opts?.format });
      return {
        text: responseText,
        promptTokens: 100,
        completionTokens: 40,
        modelIdentifier: 'mock-judge',
        finishReason: 'stop',
      };
    },
    generateStream: async function* () {
      yield '';
    },
    getModelIdentifier: () => 'mock-judge',
    checkHealth: async () => ({ isHealthy: true, model: 'mock-judge', latencyMs: 1 }),
  };
  return { provider, calls };
}

describe('Structured Judge Contract Parity & Strict Validation', () => {
  it('maintains exact parity between STRUCTURED_JUDGE_JSON_SCHEMA and StructuredJudgeRawSchema.strict()', () => {
    const required = STRUCTURED_JUDGE_JSON_SCHEMA['required'] as readonly string[];
    const properties = STRUCTURED_JUDGE_JSON_SCHEMA['properties'] as Record<
      string,
      Record<string, unknown>
    >;
    const zodShapeKeys = Object.keys(StructuredJudgeRawSchema.shape);

    expect(STRUCTURED_JUDGE_JSON_SCHEMA['type']).toBe('object');
    expect(STRUCTURED_JUDGE_JSON_SCHEMA['additionalProperties']).toBe(false);
    expect([...required].sort()).toEqual([...zodShapeKeys].sort());
    expect(Object.keys(properties).sort()).toEqual([...zodShapeKeys].sort());
    expect((properties['score']?.['enum'] as unknown[]) ?? []).toEqual([
      0,
      1,
      2,
      3,
      'NOT_APPLICABLE',
    ]);
  });

  it('includes all required fields, example JSON, and reference rules in buildJudgePrompt()', () => {
    const built = buildJudgePrompt({
      caseId: 'KYN-EVAL-POL-001',
      dimension: 'faithfulness',
      query: '¿Cuántos días tiene el Plan Mensual Básico?',
      language: 'es',
      contextChunks: [
        {
          chunkKey: 'chunk-1',
          documentKey: 'KYN-DOC-DEMO-02',
          documentTitle: 'Políticas',
          revisionNumber: 1,
          content: '30 días continuos.',
        },
      ],
      answer: 'Tiene 30 días continuos.',
      expectedCriteria: ['Indica 30 días'],
      requiredClaims: ['30 días continuos'],
      prohibitedClaims: [],
      actualCitedChunkIds: ['chunk-1'],
      claimTexts: ['claim-1'],
    });

    for (const field of Object.keys(StructuredJudgeRawSchema.shape)) {
      expect(built.systemPrompt).toContain(field);
    }
    expect(built.systemPrompt).toContain('NO additional properties');
    expect(built.systemPrompt).toContain('Valid JSON example:');
    expect(built.userPrompt).toContain('<available_claims>claim-1</available_claims>');
  });

  it.each([
    ['missing required fields', JSON.stringify({ caseId: 'C1', score: 3 })],
    [
      'wrong field types',
      JSON.stringify({
        caseId: 'C1',
        dimension: 'faithfulness',
        score: 'three',
        explanation: 'ok',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    ],
    [
      'invalid enum dimension',
      JSON.stringify({
        caseId: 'C1',
        dimension: 'unknown_dim',
        score: 3,
        explanation: 'ok',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    ],
    [
      'additional properties',
      JSON.stringify({
        caseId: 'C1',
        dimension: 'faithfulness',
        score: 3,
        explanation: 'ok',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
        extraProp: true,
      }),
    ],
    ['malformed JSON', '{not valid json'],
  ])('rejects invalid judge output (%s) and passes JSON schema format', async (_label, payload) => {
    const { provider, calls } = makeMockProvider(payload);
    const adapter = new LlmJudgeAdapter(provider, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 10_000,
      maxRetries: 0,
    });

    const assessment = await adapter.evaluateDimension({
      caseId: 'C1',
      dimension: 'faithfulness',
      query: 'Q',
      language: 'es',
      contextChunks: [],
      answer: 'A',
      expectedCriteria: [],
      requiredClaims: [],
      prohibitedClaims: [],
      actualCitedChunkIds: [],
    });

    expect(calls[0]?.format).toEqual(STRUCTURED_JUDGE_JSON_SCHEMA);
    expect(assessment.validationStatus).not.toBe('VALID');
    expect(assessment.score).toBe('NOT_APPLICABLE');
    expect(assessment.caseId).toBe('C1');
    expect(assessment.dimension).toBe('faithfulness');
  });

  it('rejects mismatched caseId/dimension and unknown claim or context refs', async () => {
    const mismatched = makeMockProvider(
      JSON.stringify({
        caseId: 'WRONG-ID',
        dimension: 'faithfulness',
        score: 3,
        explanation: 'ok',
        evaluatedClaimRefs: [],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );
    const adapter1 = new LlmJudgeAdapter(mismatched.provider, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 10_000,
      maxRetries: 0,
    });
    const res1 = await adapter1.evaluateDimension({
      caseId: 'C1',
      dimension: 'faithfulness',
      query: 'Q',
      language: 'es',
      contextChunks: [],
      answer: 'A',
      expectedCriteria: [],
      requiredClaims: [],
      prohibitedClaims: [],
      actualCitedChunkIds: [],
    });
    expect(res1.validationStatus).toBe('SCHEMA_VALIDATION_FAILED');

    const badRefs = makeMockProvider(
      JSON.stringify({
        caseId: 'C1',
        dimension: 'faithfulness',
        score: 3,
        explanation: 'ok',
        evaluatedClaimRefs: ['unknown-claim'],
        supportingContextRefs: [],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );
    const adapter2 = new LlmJudgeAdapter(badRefs.provider, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 10_000,
      maxRetries: 0,
    });
    const res2 = await adapter2.evaluateDimension({
      caseId: 'C1',
      dimension: 'faithfulness',
      query: 'Q',
      language: 'es',
      contextChunks: [],
      answer: 'A',
      expectedCriteria: [],
      requiredClaims: [],
      prohibitedClaims: [],
      actualCitedChunkIds: [],
      claimTexts: ['valid-claim'],
    });
    expect(res2.validationStatus).toBe('INVALID_REFERENCE');
  });
});
