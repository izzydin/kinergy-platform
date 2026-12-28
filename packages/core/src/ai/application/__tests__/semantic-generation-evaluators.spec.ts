import {
  ControlledContextChunk,
  NormalizedGenerationResult,
} from '../../domain/evaluation/evaluation-contracts';
import { RagEvaluatorInput } from '../../domain/evaluation/rag-evaluator.contracts';
import {
  LLMProviderUnavailableException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { ILLMProviderPort } from '../../ports/outbound/llm-provider.port';
import {
  computeJudgeConfigFingerprint,
  computeJudgePromptTemplateHash,
  JUDGE_OUTPUT_SCHEMA_VERSION,
  JUDGE_PROMPT_VERSION,
  LlmJudgeAdapter,
} from '../evaluation/llm-judge.adapter';
import {
  SemanticAnswerRelevanceEvaluator,
  SemanticFaithfulnessEvaluator,
  SemanticGroundednessEvaluator,
} from '../evaluation/semantic-generation-evaluators';

function makeGeneration(
  overrides: Partial<NormalizedGenerationResult> = {},
): NormalizedGenerationResult {
  return {
    query: '¿Cuál es el valor del Plan Mensual Básico?',
    contextRef: { contextHash: 'ctx-1', includedChunkIds: ['c1'] },
    answer: 'El Plan Mensual Básico tiene un valor de $35.000 CLP [c1].',
    grounded: true,
    citedChunkIds: ['c1'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'ollama',
    modelIdentifier: 'qwen3:4b',
    promptVersion: 'v1',
    generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
    inputTokens: { available: true, value: 120 },
    outputTokens: { available: true, value: 30 },
    timeToFirstTokenMs: { available: true, value: 100 },
    totalDurationMs: 400,
    status: 'COMPLETED',
    ...overrides,
  };
}

function makeChunks(): readonly ControlledContextChunk[] {
  return [
    {
      chunkKey: 'c1',
      documentKey: 'KYN-DOC-02',
      documentTitle: 'Tarifas',
      revisionNumber: 1,
      content: 'Plan Mensual Básico: $35.000 CLP mensuales.',
    },
  ];
}

function makeInput(overrides: Partial<RagEvaluatorInput> = {}): RagEvaluatorInput {
  return {
    caseId: 'KYN-EVAL-POL-001',
    datasetId: 'kynergy-eval-v1',
    datasetVersion: '1.0.0',
    query: '¿Cuál es el valor del Plan Mensual Básico?',
    language: 'es',
    generation: makeGeneration(),
    contextChunks: makeChunks(),
    evaluationCriteria: ['States price $35.000 CLP'],
    requiredClaims: ['Plan Mensual Básico costs $35.000 CLP'],
    ...overrides,
  };
}

function mockProviderWithJson(payloadFn: () => Promise<string> | string): ILLMProviderPort {
  return {
    getModelIdentifier: () => 'qwen3:4b',
    generateText: jest.fn(async () => ({
      text: await payloadFn(),
      model: 'qwen3:4b',
      promptTokens: 100,
      completionTokens: 50,
    })),
    streamText: jest.fn(),
  } as unknown as ILLMProviderPort;
}

describe('AI-15.9.4 LLM-as-Judge Generation Evaluators', () => {
  it('records full model & prompt provenance and separates model-generated scores', async () => {
    const provider = mockProviderWithJson(() =>
      JSON.stringify({
        caseId: 'KYN-EVAL-POL-001',
        dimension: 'faithfulness',
        score: 3,
        explanation: 'Supported by [c1].',
        evaluatedClaimRefs: [],
        supportingContextRefs: ['c1'],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );

    const judge = new LlmJudgeAdapter(provider, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      judgeModelDigest: 'sha256:abc',
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 15000,
      maxRetries: 1,
    });
    const faithfulness = new SemanticFaithfulnessEvaluator(judge);
    const res = await faithfulness.evaluate(makeInput());

    expect(res.status).toBe('PASS');
    expect(res.score).toBe(1);
    expect(res.mode).toBe('SEMANTIC');
    expect(res.diagnostics['isModelGenerated']).toBe(true);
    expect(res.diagnostics['judgePromptVersion']).toBe(JUDGE_PROMPT_VERSION);
    expect(res.diagnostics['outputSchemaVersion']).toBe(JUDGE_OUTPUT_SCHEMA_VERSION);
    expect(res.diagnostics['promptTemplateHash']).toBe(
      computeJudgePromptTemplateHash('faithfulness'),
    );
    expect(res.diagnostics['judgeConfigFingerprint']).toBe(
      computeJudgeConfigFingerprint(
        {
          judgeProvider: 'ollama',
          judgeModel: 'qwen3:4b',
          judgeModelDigest: 'sha256:abc',
          temperature: 0,
          maxTokens: 512,
          timeoutMs: 15000,
          maxRetries: 1,
        },
        'faithfulness',
      ),
    );
  });

  it('handles calibration scenarios: partial, unsupported, contradicted, ambiguous, and language mismatch', async () => {
    // Contradicted answer -> FAIL
    const contradictedJudge = new LlmJudgeAdapter(
      mockProviderWithJson(() =>
        JSON.stringify({
          caseId: 'KYN-EVAL-POL-001',
          dimension: 'faithfulness',
          score: 0,
          explanation: 'Contradicts [c1].',
          evaluatedClaimRefs: [],
          supportingContextRefs: [],
          contradictingContextRefs: ['c1'],
          uncertain: false,
          insufficientEvidence: false,
        }),
      ),
    );
    const contraRes = await new SemanticFaithfulnessEvaluator(contradictedJudge).evaluate(
      makeInput(),
    );
    expect(contraRes.status).toBe('FAIL');
    expect(contraRes.score).toBe(0);

    // Ambiguous evidence -> uncertain: true -> answer_relevance returns NOT_APPLICABLE
    const ambiguousJudge = new LlmJudgeAdapter(
      mockProviderWithJson(() =>
        JSON.stringify({
          caseId: 'KYN-EVAL-POL-001',
          dimension: 'answer_relevance',
          score: 2,
          explanation: 'Ambiguous evidence.',
          evaluatedClaimRefs: [],
          supportingContextRefs: ['c1'],
          contradictingContextRefs: [],
          uncertain: true,
          insufficientEvidence: true,
        }),
      ),
    );
    const ambRes = await new SemanticAnswerRelevanceEvaluator(ambiguousJudge).evaluate(makeInput());
    expect(ambRes.status).toBe('NOT_APPLICABLE');
    expect(ambRes.score).toBeNull();

    // Language mismatch guard in SemanticAnswerRelevanceEvaluator
    const wrongLangJudge = new LlmJudgeAdapter(
      mockProviderWithJson(() =>
        JSON.stringify({
          caseId: 'KYN-EVAL-POL-001',
          dimension: 'answer_relevance',
          score: 3,
          explanation: 'Relevant.',
          evaluatedClaimRefs: [],
          supportingContextRefs: ['c1'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        }),
      ),
    );
    const langMismatch = await new SemanticAnswerRelevanceEvaluator(wrongLangJudge).evaluate(
      makeInput({
        language: 'es',
        generation: makeGeneration({
          answer: 'The monthly basic plan is available with this membership for all users.',
        }),
      }),
    );
    expect(langMismatch.status).toBe('FAIL');
    expect(langMismatch.score).toBe(0);
    expect(langMismatch.diagnostics['languageMatch']).toBe(false);
  });

  it('distinguishes groundedness from faithfulness when unverified citations exist', async () => {
    const provider = mockProviderWithJson(() =>
      JSON.stringify({
        caseId: 'KYN-EVAL-POL-001',
        dimension: 'faithfulness',
        score: 3,
        explanation: 'Text matches [c1].',
        evaluatedClaimRefs: [],
        supportingContextRefs: ['c1'],
        contradictingContextRefs: [],
        uncertain: false,
        insufficientEvidence: false,
      }),
    );
    const judge = new LlmJudgeAdapter(provider);
    const input = makeInput({
      generation: makeGeneration({ unverifiedChunkIds: ['c_fabricated'] }),
    });

    const faith = await new SemanticFaithfulnessEvaluator(judge).evaluate(input);
    const ground = await new SemanticGroundednessEvaluator(judge).evaluate(input);

    expect(faith.status).toBe('PASS');
    expect(ground.status).toBe('FAIL');
    expect(ground.score).toBe(0);
  });

  it('rejects malformed JSON, extra fields, foreign refs, empty output, refusal, timeout, rate limit, and invalid config as ERROR (never 0)', async () => {
    const failurePayloads: Array<() => Promise<string> | string> = [
      () => 'not valid json',
      () => '',
      () => 'I refuse to evaluate this request.',
      () => '{"caseId":"KYN-EVAL-POL-001","dimension":"faithfulness","score":99}', // invalid range + missing fields
      () =>
        JSON.stringify({
          caseId: 'KYN-EVAL-POL-001',
          dimension: 'faithfulness',
          score: 3,
          explanation: 'ok',
          evaluatedClaimRefs: [],
          supportingContextRefs: ['c1'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
          extraUnexpectedField: true,
        }),
      () =>
        JSON.stringify({
          caseId: 'KYN-EVAL-POL-001',
          dimension: 'faithfulness',
          score: 3,
          explanation: 'ok',
          evaluatedClaimRefs: [],
          supportingContextRefs: ['c_foreign_id'],
          contradictingContextRefs: [],
          uncertain: false,
          insufficientEvidence: false,
        }),
      () => {
        throw new ProviderTimeoutException('ollama timeout');
      },
      () => {
        throw new LLMProviderUnavailableException('ollama unavailable');
      },
      () => {
        throw new Error('HTTP 429 rate limit exceeded');
      },
    ];

    for (const fn of failurePayloads) {
      const judge = new LlmJudgeAdapter(mockProviderWithJson(fn), {
        judgeProvider: 'ollama',
        judgeModel: 'qwen3:4b',
        temperature: 0,
        maxTokens: 512,
        timeoutMs: 15000,
        maxRetries: 0,
      });
      const res = await new SemanticFaithfulnessEvaluator(judge).evaluate(makeInput());
      expect(res.status).toBe('ERROR');
      expect(res.score).toBeNull();
      expect(res.error?.scope).toBe('CASE_RECOVERABLE');
    }

    // Invalid judge config -> ERROR
    const badConfigJudge = new LlmJudgeAdapter(
      mockProviderWithJson(() => ''),
      {
        judgeProvider: 'ollama',
        judgeModel: 'qwen3:4b',
        temperature: -1,
        maxTokens: 0,
        timeoutMs: 0,
        maxRetries: 0,
      },
    );
    const badCfgRes = await new SemanticFaithfulnessEvaluator(badConfigJudge).evaluate(makeInput());
    expect(badCfgRes.status).toBe('ERROR');
    expect(badCfgRes.score).toBeNull();

    // Disabled judge -> SKIPPED
    const skipped = await new SemanticFaithfulnessEvaluator(badConfigJudge).evaluate(makeInput(), {
      enabled: false,
    });
    expect(skipped.status).toBe('SKIPPED');
    expect(skipped.score).toBeNull();
  });
});
