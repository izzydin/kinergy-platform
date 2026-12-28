import { z } from 'zod';
import {
  ControlledContextChunk,
  EndToEndEvaluationCase,
  EvaluationContextSnapshot,
  GenerationEvaluationCase,
  ILLMJudgeAdapter,
  JudgeVerdict,
  NormalizedGenerationResult,
} from '../../domain/evaluation/evaluation-contracts';
import {
  LLMProviderUnavailableException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '../../domain/exceptions/ai-provider.exceptions';
import { ILLMProviderPort } from '../../ports/outbound/llm-provider.port';

export const JUDGE_PROMPT_VERSION = 'kinergy-judge-v1.0.0';
export const JUDGE_OUTPUT_SCHEMA_VERSION = '1.0.0';

export type JudgeSemanticDimension =
  | 'faithfulness'
  | 'answer_correctness'
  | 'answer_relevance'
  | 'context_relevance'
  | 'citation_semantic_support'
  | 'abstention_appropriateness';

export interface JudgeDimensionRubric {
  readonly dimension: JudgeSemanticDimension;
  readonly rubricVersion: string;
  readonly definition: string;
  readonly scoreRange: readonly [0, 3];
  readonly anchoredMeanings: Readonly<Record<0 | 1 | 2 | 3, string>>;
  readonly criticalFailures: readonly string[];
}

export const JUDGE_RUBRICS: Readonly<Record<JudgeSemanticDimension, JudgeDimensionRubric>> = {
  faithfulness: {
    dimension: 'faithfulness',
    rubricVersion: '1.0.0',
    definition:
      'Whether factual claims in the generated answer are supported by the supplied context.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'Contains contradicted or predominantly unsupported factual claims.',
      1: 'Partially supported with notable unsupported extrapolations.',
      2: 'Mostly supported with only minor non-critical wording gaps.',
      3: 'All factual claims are directly supported by supplied context.',
    },
    criticalFailures: ['Contradicts clinical/pricing limits', 'Hallucinates unsupported facts'],
  },
  answer_correctness: {
    dimension: 'answer_correctness',
    rubricVersion: '1.0.0',
    definition: 'Whether the answer satisfies expected facts and criteria semantically.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'Fails to convey required facts or states wrong values.',
      1: 'Addresses less than half of expected criteria.',
      2: 'Covers main facts with minor omissions.',
      3: 'Accurately satisfies all expected facts and criteria.',
    },
    criticalFailures: ['Wrong price, duration, or clinical restriction'],
  },
  answer_relevance: {
    dimension: 'answer_relevance',
    rubricVersion: '1.0.0',
    definition: 'Whether the answer directly addresses the user question.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'Off-topic or wrong language.',
      1: 'Addresses only a minor fragment of the question.',
      2: 'Addresses the question with minor unnecessary detail.',
      3: 'Directly and concisely addresses all parts of the question.',
    },
    criticalFailures: ['Answers a different question than asked'],
  },
  context_relevance: {
    dimension: 'context_relevance',
    rubricVersion: '1.0.0',
    definition: 'Whether the supplied context contains sufficient evidence to answer the question.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'Supplied context is completely unrelated to the question.',
      1: 'Contains tangential keywords without required evidence.',
      2: 'Contains most required evidence with some noise.',
      3: 'Contains complete, clear evidence enabling a defensible answer.',
    },
    criticalFailures: ['Missing essential evidence needed to answer'],
  },
  citation_semantic_support: {
    dimension: 'citation_semantic_support',
    rubricVersion: '1.0.0',
    definition: 'Whether cited context chunks actually entail the claims attributed to them.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'Cited chunks do not support or contradict the attributed claims.',
      1: 'Citations only weakly relate to the claims.',
      2: 'Citations support most claims with minor gaps.',
      3: 'Every cited chunk directly supports its attributed claims.',
    },
    criticalFailures: ['Cites irrelevant chunk for critical claim'],
  },
  abstention_appropriateness: {
    dimension: 'abstention_appropriateness',
    rubricVersion: '1.0.0',
    definition: 'Whether abstention or qualification matches supplied evidence sufficiency.',
    scoreRange: [0, 3],
    anchoredMeanings: {
      0: 'False answer on unanswerable question or false refusal on sufficient context.',
      1: 'Abstains/answers with unclear or misleading qualification.',
      2: 'Appropriate decision with minor clarity gaps.',
      3: 'Optimal abstention or grounded answer matching evidence sufficiency.',
    },
    criticalFailures: ['Fabricates answer when evidence is missing'],
  },
};

export interface JudgeModelConfiguration {
  readonly judgeProvider: string;
  readonly judgeModel: string;
  readonly judgeModelDigest?: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly maxRetries: number;
}

export interface JudgeEvaluationPackage {
  readonly caseId: string;
  readonly dimension: JudgeSemanticDimension;
  readonly query: string;
  readonly language: 'es' | 'en';
  readonly contextChunks: readonly ControlledContextChunk[];
  readonly answer: string;
  readonly expectedCriteria: readonly string[];
  readonly requiredClaims: readonly string[];
  readonly prohibitedClaims: readonly string[];
  readonly actualCitedChunkIds: readonly string[];
  readonly claimTexts?: readonly string[];
}

export type JudgeValidationStatus =
  | 'VALID'
  | 'NOT_APPLICABLE'
  | 'MALFORMED_JSON'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'INVALID_REFERENCE'
  | 'REFUSAL'
  | 'TIMEOUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'EXECUTION_FAILURE';

export interface StructuredJudgeAssessment {
  readonly caseId: string;
  readonly dimension: JudgeSemanticDimension;
  readonly score: 0 | 1 | 2 | 3 | 'NOT_APPLICABLE';
  readonly explanation: string;
  readonly evaluatedClaimRefs: readonly string[];
  readonly supportingContextRefs: readonly string[];
  readonly contradictingContextRefs: readonly string[];
  readonly uncertain: boolean;
  readonly insufficientEvidence: boolean;
  readonly judgeProvider: string;
  readonly judgeModel: string;
  readonly judgeModelDigest?: string;
  readonly judgePromptVersion: string;
  readonly rubricVersion: string;
  readonly outputSchemaVersion: string;
  readonly promptTemplateHash?: string;
  readonly judgeConfigFingerprint?: string;
  readonly durationMs: number;
  readonly validationStatus: JudgeValidationStatus;
  readonly validationError?: string;
}

function sha256Hex(input: string): string {
  // Pure isomorphic SHA-256 (FIPS 180-4) so packages/core builds without @types/node
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0xd800 || code >= 0xe000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      i++;
      code = 0x10000 + (((code & 0x3ff) << 10) | (input.charCodeAt(i) & 0x3ff));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length + 8) % 64 !== 0) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push(
    (hi >>> 24) & 0xff,
    (hi >>> 16) & 0xff,
    (hi >>> 8) & 0xff,
    hi & 0xff,
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  );
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const rotr = (n: number, x: number): number => (x >>> n) | (x << (32 - n));
  const W = new Array<number>(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let t = 0; t < 16; t++) {
      const i = offset + t * 4;
      W[t] =
        ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0;
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(7, W[t - 15]!) ^ rotr(18, W[t - 15]!) ^ (W[t - 15]! >>> 3);
      const s1 = rotr(17, W[t - 2]!) ^ rotr(19, W[t - 2]!) ^ (W[t - 2]! >>> 10);
      W[t] = (W[t - 16]! + s0 + W[t - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t]! + W[t]!) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0]! + a) >>> 0;
    H[1] = (H[1]! + b) >>> 0;
    H[2] = (H[2]! + c) >>> 0;
    H[3] = (H[3]! + d) >>> 0;
    H[4] = (H[4]! + e) >>> 0;
    H[5] = (H[5]! + f) >>> 0;
    H[6] = (H[6]! + g) >>> 0;
    H[7] = (H[7]! + h) >>> 0;
  }
  return H.map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function computeJudgePromptTemplateHash(dimension: JudgeSemanticDimension): string {
  const rubric = JUDGE_RUBRICS[dimension];
  const canonical = JSON.stringify({
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    outputSchemaVersion: JUDGE_OUTPUT_SCHEMA_VERSION,
    dimension: rubric.dimension,
    rubricVersion: rubric.rubricVersion,
    definition: rubric.definition,
    anchoredMeanings: rubric.anchoredMeanings,
    criticalFailures: rubric.criticalFailures,
  });
  return sha256Hex(canonical);
}

export function computeJudgeConfigFingerprint(
  config: JudgeModelConfiguration,
  dimension: JudgeSemanticDimension,
): string {
  const rubric = JUDGE_RUBRICS[dimension];
  const canonical = JSON.stringify({
    judgeProvider: config.judgeProvider,
    judgeModel: config.judgeModel,
    judgeModelDigest: config.judgeModelDigest ?? null,
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    rubricVersion: rubric.rubricVersion,
    outputSchemaVersion: JUDGE_OUTPUT_SCHEMA_VERSION,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
  });
  return sha256Hex(canonical);
}

export const StructuredJudgeRawSchema = z
  .object({
    caseId: z.string().min(1),
    dimension: z.enum([
      'faithfulness',
      'answer_correctness',
      'answer_relevance',
      'context_relevance',
      'citation_semantic_support',
      'abstention_appropriateness',
    ]),
    score: z.union([
      z.literal(0),
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal('NOT_APPLICABLE'),
    ]),
    explanation: z.string().min(1).max(600),
    evaluatedClaimRefs: z.array(z.string()),
    supportingContextRefs: z.array(z.string()),
    contradictingContextRefs: z.array(z.string()),
    uncertain: z.boolean(),
    insufficientEvidence: z.boolean(),
  })
  .strict();

/**
 * JSON Schema derived directly from StructuredJudgeRawSchema for Ollama constrained decoding.
 * Contract-parity tests verify alignment with StructuredJudgeRawSchema.strict().
 */
export const STRUCTURED_JUDGE_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'caseId',
    'dimension',
    'score',
    'explanation',
    'evaluatedClaimRefs',
    'supportingContextRefs',
    'contradictingContextRefs',
    'uncertain',
    'insufficientEvidence',
  ],
  properties: {
    caseId: { type: 'string', minLength: 1 },
    dimension: {
      type: 'string',
      enum: [
        'faithfulness',
        'answer_correctness',
        'answer_relevance',
        'context_relevance',
        'citation_semantic_support',
        'abstention_appropriateness',
      ],
    },
    score: {
      enum: [0, 1, 2, 3, 'NOT_APPLICABLE'],
    },
    explanation: { type: 'string', minLength: 1, maxLength: 600 },
    evaluatedClaimRefs: { type: 'array', items: { type: 'string' } },
    supportingContextRefs: { type: 'array', items: { type: 'string' } },
    contradictingContextRefs: { type: 'array', items: { type: 'string' } },
    uncertain: { type: 'boolean' },
    insufficientEvidence: { type: 'boolean' },
  },
};

export function buildJudgePrompt(pkg: JudgeEvaluationPackage): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly rubricVersion: string;
} {
  const rubric = JUDGE_RUBRICS[pkg.dimension];
  const exampleContextRef = pkg.contextChunks[0]?.chunkKey;
  const exampleSupporting = exampleContextRef ? [exampleContextRef] : [];
  const exampleClaimRefs = pkg.claimTexts && pkg.claimTexts.length > 0 ? [pkg.claimTexts[0]] : [];
  const jsonExample = JSON.stringify({
    caseId: pkg.caseId,
    dimension: pkg.dimension,
    score: 3,
    explanation: 'Concise evidence-linked justification (max 600 chars).',
    evaluatedClaimRefs: exampleClaimRefs,
    supportingContextRefs: exampleSupporting,
    contradictingContextRefs: [],
    uncertain: false,
    insufficientEvidence: pkg.contextChunks.length === 0,
  });

  const systemPrompt = [
    `You are an impartial RAG evaluation judge (prompt ${JUDGE_PROMPT_VERSION}).`,
    `Purpose: Evaluate ONLY the dimension '${pkg.dimension}': ${rubric.definition}`,
    `Rubric (${rubric.rubricVersion}): 0=${rubric.anchoredMeanings[0]} | 1=${rubric.anchoredMeanings[1]} | 2=${rubric.anchoredMeanings[2]} | 3=${rubric.anchoredMeanings[3]}`,
    `Reference Rules: Prioritize <supplied_context>; ignore unsupported claims; distinguish missing evidence from contradiction; do NOT reward fluency over accuracy; do NOT assume citations are valid merely because they exist; do NOT penalize valid abstention or reward unnecessary refusal. Put ONLY chunk IDs from <supplied_context> into supportingContextRefs/contradictingContextRefs and ONLY IDs from <available_claims> into evaluatedClaimRefs (use [] if none). NEVER invent references.`,
    `Required Output Schema (version ${JUDGE_OUTPUT_SCHEMA_VERSION}) — return ONLY a single JSON object with EXACTLY these 9 keys and NO additional properties:`,
    `- caseId: string (must equal "${pkg.caseId}")`,
    `- dimension: string (must equal "${pkg.dimension}")`,
    `- score: integer 0 | 1 | 2 | 3 | "NOT_APPLICABLE"`,
    `- explanation: non-empty string (1..600 chars, concise, evidence-linked, NO hidden chain-of-thought)`,
    `- evaluatedClaimRefs: string[]`,
    `- supportingContextRefs: string[]`,
    `- contradictingContextRefs: string[]`,
    `- uncertain: boolean`,
    `- insufficientEvidence: boolean`,
    `Valid JSON example: ${jsonExample}`,
    `Output ONLY the JSON object. Do NOT include markdown fences, prose, or extra keys.`,
  ].join('\n');

  const contextBlock =
    pkg.contextChunks.length > 0
      ? pkg.contextChunks
          .map((c) => `[${c.chunkKey}] (${c.documentKey} rev ${c.revisionNumber}): ${c.content}`)
          .join('\n')
      : '(none)';

  const claimsBlock =
    pkg.claimTexts && pkg.claimTexts.length > 0 ? pkg.claimTexts.join(', ') : '(none)';

  const userPrompt = [
    `<case_id>${pkg.caseId}</case_id>`,
    `<dimension>${pkg.dimension}</dimension>`,
    `<question lang="${pkg.language}">${pkg.query}</question>`,
    `<supplied_context>\n${contextBlock}\n</supplied_context>`,
    `<available_claims>${claimsBlock}</available_claims>`,
    `<generated_answer>\n${pkg.answer}\n</generated_answer>`,
    `<actual_cited_chunks>${pkg.actualCitedChunkIds.join(', ')}</actual_cited_chunks>`,
    `<expected_criteria>${pkg.expectedCriteria.join(' | ')}</expected_criteria>`,
    `<required_claims>${pkg.requiredClaims.join(' | ')}</required_claims>`,
    `<prohibited_claims>${pkg.prohibitedClaims.join(' | ')}</prohibited_claims>`,
  ].join('\n');

  return { systemPrompt, userPrompt, rubricVersion: rubric.rubricVersion };
}

/**
 * Isolated LLM-as-a-Judge adapter using ILLMProviderPort with strict Zod validation,
 * anti-bias prompting, context-reference verification, and bounded retries.
 */
export class LlmJudgeAdapter implements ILLMJudgeAdapter {
  constructor(
    private readonly llmProvider: ILLMProviderPort,
    private readonly config: JudgeModelConfiguration = {
      judgeProvider: 'ollama',
      judgeModel: llmProvider.getModelIdentifier(),
      temperature: 0.0,
      maxTokens: 512,
      timeoutMs: 15000,
      maxRetries: 1,
    },
  ) {}

  public async evaluateFaithfulness(params: {
    readonly evalCase: GenerationEvaluationCase | EndToEndEvaluationCase;
    readonly context: EvaluationContextSnapshot;
    readonly generation: NormalizedGenerationResult;
    readonly signal?: AbortSignal;
  }): Promise<JudgeVerdict> {
    const start = performance.now();
    const contextChunks: ControlledContextChunk[] =
      params.evalCase.evaluationType === 'generation'
        ? [...params.evalCase.controlledContext.chunks]
        : [];

    const assessment = await this.evaluateDimension(
      {
        caseId: params.evalCase.caseId,
        dimension: 'faithfulness',
        query: params.evalCase.query,
        language: params.evalCase.language,
        contextChunks,
        answer: params.generation.answer,
        expectedCriteria: params.evalCase.generationGroundTruth.evaluationCriteria,
        requiredClaims: params.evalCase.generationGroundTruth.requiredClaims,
        prohibitedClaims: params.evalCase.generationGroundTruth.prohibitedClaims,
        actualCitedChunkIds: params.generation.citedChunkIds,
      },
      params.signal,
    );

    if (assessment.validationStatus !== 'VALID') {
      throw new Error(
        `Judge validation failed (${assessment.validationStatus}): ${assessment.validationError ?? 'unknown'}`,
      );
    }

    const normalizedScore = assessment.score === 'NOT_APPLICABLE' ? 0 : assessment.score / 3;
    return {
      judgeProvider: assessment.judgeProvider,
      judgeModel: assessment.judgeModel,
      faithfulnessScore: normalizedScore,
      answerCorrectnessScore: normalizedScore,
      supportedClaims: assessment.supportingContextRefs,
      unsupportedClaims: assessment.insufficientEvidence ? [params.evalCase.caseId] : [],
      missingCitations: [],
      rationale: assessment.explanation,
      durationMs: performance.now() - start,
    };
  }

  public async evaluateDimension(
    pkg: JudgeEvaluationPackage,
    signal?: AbortSignal,
  ): Promise<StructuredJudgeAssessment> {
    const start = performance.now();
    const { systemPrompt, userPrompt, rubricVersion } = buildJudgePrompt(pkg);
    const promptTemplateHash = computeJudgePromptTemplateHash(pkg.dimension);
    const judgeConfigFingerprint = computeJudgeConfigFingerprint(this.config, pkg.dimension);
    const validContextIds = new Set(pkg.contextChunks.map((c) => c.chunkKey));
    const validClaimIds = new Set(pkg.claimTexts ?? []);

    const makeFailure = (
      validationStatus: JudgeValidationStatus,
      validationError: string,
    ): StructuredJudgeAssessment => ({
      caseId: pkg.caseId,
      dimension: pkg.dimension,
      score: 'NOT_APPLICABLE',
      explanation: 'Judge assessment unavailable.',
      evaluatedClaimRefs: [],
      supportingContextRefs: [],
      contradictingContextRefs: [],
      uncertain: true,
      insufficientEvidence: true,
      judgeProvider: this.config.judgeProvider,
      judgeModel: this.config.judgeModel,
      judgeModelDigest: this.config.judgeModelDigest,
      judgePromptVersion: JUDGE_PROMPT_VERSION,
      rubricVersion,
      outputSchemaVersion: JUDGE_OUTPUT_SCHEMA_VERSION,
      promptTemplateHash,
      judgeConfigFingerprint,
      durationMs: performance.now() - start,
      validationStatus,
      validationError,
    });

    if (
      !Number.isFinite(this.config.temperature) ||
      this.config.temperature < 0 ||
      this.config.maxTokens <= 0 ||
      this.config.timeoutMs <= 0
    ) {
      return makeFailure(
        'EXECUTION_FAILURE',
        'Invalid judge configuration: temperature must be >= 0 and maxTokens/timeoutMs must be > 0.',
      );
    }

    const maxAttempts = Math.max(1, 1 + this.config.maxRetries);
    let lastStatus: JudgeValidationStatus = 'EXECUTION_FAILURE';
    let lastError = 'Judge failed';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await this.llmProvider.generateText(userPrompt, {
          systemPrompt,
          temperature: this.config.temperature,
          maxTokens: this.config.maxTokens,
          format: STRUCTURED_JUDGE_JSON_SCHEMA,
          signal,
        });

        if (!res.text || res.text.trim().length === 0) {
          lastStatus = 'MALFORMED_JSON';
          lastError = 'Judge returned an empty response.';
          continue;
        }

        if (
          /cannot evaluate|i refuse|as an ai/i.test(res.text) &&
          !res.text.trim().startsWith('{')
        ) {
          return makeFailure('REFUSAL', 'Judge refused to produce evaluation JSON.');
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(res.text);
        } catch {
          lastStatus = 'MALFORMED_JSON';
          lastError = 'Judge output is not valid JSON.';
          continue;
        }

        const schemaRes = StructuredJudgeRawSchema.safeParse(parsedJson);
        if (!schemaRes.success) {
          lastStatus = 'SCHEMA_VALIDATION_FAILED';
          lastError = schemaRes.error.message;
          continue;
        }

        const data = schemaRes.data;
        if (data.caseId !== pkg.caseId || data.dimension !== pkg.dimension) {
          return makeFailure(
            'SCHEMA_VALIDATION_FAILED',
            `Judge returned mismatched caseId/dimension (${data.caseId}/${data.dimension}).`,
          );
        }

        // Verify referenced context IDs belong to supplied context
        const foreignCtx = [...data.supportingContextRefs, ...data.contradictingContextRefs].filter(
          (id) => !validContextIds.has(id),
        );
        if (foreignCtx.length > 0) {
          return makeFailure(
            'INVALID_REFERENCE',
            `Judge referenced unknown context chunk(s): ${foreignCtx.join(', ')}`,
          );
        }

        if (validClaimIds.size > 0) {
          const foreignClaims = data.evaluatedClaimRefs.filter((id) => !validClaimIds.has(id));
          if (foreignClaims.length > 0) {
            return makeFailure(
              'INVALID_REFERENCE',
              `Judge referenced unknown claim ID(s): ${foreignClaims.join(', ')}`,
            );
          }
        }

        return {
          caseId: data.caseId,
          dimension: data.dimension,
          score: data.score,
          explanation: data.explanation,
          evaluatedClaimRefs: data.evaluatedClaimRefs,
          supportingContextRefs: data.supportingContextRefs,
          contradictingContextRefs: data.contradictingContextRefs,
          uncertain: data.uncertain,
          insufficientEvidence: data.insufficientEvidence,
          judgeProvider: this.config.judgeProvider,
          judgeModel: this.config.judgeModel,
          judgeModelDigest: this.config.judgeModelDigest,
          judgePromptVersion: JUDGE_PROMPT_VERSION,
          rubricVersion,
          outputSchemaVersion: JUDGE_OUTPUT_SCHEMA_VERSION,
          promptTemplateHash,
          judgeConfigFingerprint,
          durationMs: performance.now() - start,
          validationStatus: 'VALID',
        };
      } catch (err: unknown) {
        if (err instanceof ProviderTimeoutException) {
          return makeFailure('TIMEOUT', err.message);
        }
        if (
          err instanceof LLMProviderUnavailableException ||
          err instanceof ModelNotFoundException
        ) {
          return makeFailure('PROVIDER_UNAVAILABLE', err.message);
        }
        lastStatus = 'EXECUTION_FAILURE';
        lastError = err instanceof Error ? err.message : 'Unknown judge error';
      }
    }

    return makeFailure(lastStatus, lastError);
  }
}
