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
  readonly durationMs: number;
  readonly validationStatus: JudgeValidationStatus;
  readonly validationError?: string;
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
      durationMs: performance.now() - start,
      validationStatus,
      validationError,
    });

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
