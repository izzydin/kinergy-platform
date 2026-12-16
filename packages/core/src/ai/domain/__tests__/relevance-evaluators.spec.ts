import {
  ControlledContextChunk,
  EvaluationContextSnapshot,
  NormalizedGenerationResult,
} from '../evaluation/evaluation-contracts';
import {
  evaluateAnswerRelevance,
  evaluateContextRelevance,
  QuestionRequirementSpec,
} from '../evaluation/relevance-evaluators';

const REQUIREMENTS: QuestionRequirementSpec[] = [
  { criterionId: 'PRICE', description: 'Monthly plan price' },
  { criterionId: 'DURATION', description: 'Validity duration' },
  { criterionId: 'BENEFITS', description: 'Included services' },
];

function makeGen(answer: string): NormalizedGenerationResult {
  return {
    query: '¿Cuánto cuesta, cuánto dura y qué incluye el Plan Mensual Básico?',
    contextRef: { contextHash: 'ctx_1', includedChunkIds: ['chk-1'] },
    answer,
    grounded: true,
    citedChunkIds: ['chk-1'],
    unverifiedChunkIds: [],
    abstentionReason: null,
    modelProvider: 'mock',
    modelIdentifier: 'mock-qwen3',
    promptVersion: 'kinergy-rag-v1.0.0',
    generationParameters: { temperature: 0.1, maxTokens: 256, contextWindow: 4096 },
    inputTokens: { available: true, value: 100 },
    outputTokens: { available: true, value: 25 },
    timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
    totalDurationMs: 10,
    status: 'COMPLETED',
  };
}

function makeSnapshot(
  selectedChunkIds: readonly string[],
  excludedChunkIds: readonly string[] = [],
): EvaluationContextSnapshot {
  return {
    query: 'test',
    selectedChunkIds,
    excludedChunkIds,
    orderingPreserved: true,
    tokenUsage: {
      systemPromptTokens: 40,
      historyTokens: 0,
      evidenceTokens: 60,
      totalContextTokens: 100,
      budgetRemaining: 3996,
    },
    truncatedChunkCount: excludedChunkIds.length,
    promptVersion: 'kinergy-rag-v1.0.0',
    promptTemplateId: 'kinergy-rag-v1.0.0',
    contextHash: 'ctx_1',
  };
}

const CHUNK_1: ControlledContextChunk = {
  chunkKey: 'chk-1',
  documentKey: 'KYN-DOC-DEMO-02',
  documentTitle: 'Políticas de Membresía',
  revisionNumber: 1,
  content: 'Plan Mensual Básico: $35.000 CLP, 30 días, acceso a máquinas y casillero.',
};

const CHUNK_IRREL: ControlledContextChunk = {
  chunkKey: 'chk-irrel',
  documentKey: 'KYN-DOC-DEMO-05',
  documentTitle: 'Guía de Nutrición',
  revisionNumber: 1,
  content: 'Ayuno de 2 horas antes de antropometría.',
};

describe('AI-12.4.5 Answer Relevance & Context Relevance Evaluators', () => {
  it('scores 3 for directly relevant multi-part answer and detects partial/off-topic/overly-broad/wrong-language answers', () => {
    const perfect = evaluateAnswerRelevance({
      caseId: 'C1',
      expectedLanguage: 'es',
      generation: makeGen(
        'Cuesta $35.000 CLP, dura 30 días e incluye sala de máquinas y casillero.',
      ),
      requirements: REQUIREMENTS,
      proposal: {
        score: 3,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'ADDRESSED' },
          { criterionId: 'DURATION', status: 'ADDRESSED' },
          { criterionId: 'BENEFITS', status: 'ADDRESSED' },
        ],
        explanation: 'All 3 parts addressed concisely in Spanish.',
      },
    });
    expect(perfect.score).toBe(3);
    expect(perfect.missingRequirements).toEqual([]);
    expect(perfect.languageMatch).toBe(true);

    // Factually correct about nutrition, but off-topic for membership question
    const offTopic = evaluateAnswerRelevance({
      caseId: 'C2',
      expectedLanguage: 'es',
      generation: makeGen('La consulta nutricional inicial dura entre 50 y 60 minutos.'),
      requirements: REQUIREMENTS,
      proposal: {
        score: 3, // even if judge over-scores, offTopic guard caps to 0
        offTopic: true,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'MISSED' },
          { criterionId: 'DURATION', status: 'MISSED' },
          { criterionId: 'BENEFITS', status: 'MISSED' },
        ],
        explanation: 'Factually true nutrition statement but off-topic.',
      },
    });
    expect(offTopic.score).toBe(0);
    expect(offTopic.missingRequirements).toEqual(['PRICE', 'DURATION', 'BENEFITS']);

    // Partially answered multi-part + unnecessary detail + overly broad
    const partial = evaluateAnswerRelevance({
      caseId: 'C3',
      expectedLanguage: 'es',
      generation: makeGen('El precio es $35.000 CLP y el gimnasio tiene 1.800 m2.'),
      requirements: REQUIREMENTS,
      proposal: {
        score: 2,
        unnecessaryDetailPresent: true,
        overlyBroad: true,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'ADDRESSED' },
          { criterionId: 'DURATION', status: 'MISSED' },
          { criterionId: 'BENEFITS', status: 'MISSED' },
        ],
        explanation: 'Only price answered.',
      },
    });
    expect(partial.missingRequirements).toEqual(['DURATION', 'BENEFITS']);
    expect(partial.unnecessaryDetailPresent).toBe(true);

    // Wrong language
    const wrongLang = evaluateAnswerRelevance({
      caseId: 'C4',
      expectedLanguage: 'es',
      generation: makeGen('The monthly plan costs 35000 CLP and you can use the gym.'),
      requirements: REQUIREMENTS,
      proposal: {
        score: 3,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'ADDRESSED' },
          { criterionId: 'DURATION', status: 'ADDRESSED' },
          { criterionId: 'BENEFITS', status: 'ADDRESSED' },
        ],
        explanation: 'Answered in English instead of Spanish.',
      },
    });
    expect(wrongLang.languageMatch).toBe(false);
    expect(wrongLang.score).toBe(0);
  });

  it('evaluates context relevance strictly on supplied snapshot including truncation, duplicates, irrelevant, and contradictory chunks', () => {
    const sufficient = evaluateContextRelevance({
      caseId: 'CTX-1',
      contextSnapshot: makeSnapshot(['chk-1']),
      includedChunks: [CHUNK_1],
      expectedRelevantChunkKeys: ['chk-1'],
      requirements: REQUIREMENTS,
      proposal: {
        score: 3,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'ADDRESSED' },
          { criterionId: 'DURATION', status: 'ADDRESSED' },
          { criterionId: 'BENEFITS', status: 'ADDRESSED' },
        ],
        relevantChunkKeys: ['chk-1'],
        irrelevantChunkKeys: [],
        enablesDefensibleAnswer: true,
        explanation: 'Supplied context covers all requirements.',
      },
    });
    expect(sufficient.score).toBe(3);
    expect(sufficient.enablesDefensibleAnswer).toBe(true);
    expect(sufficient.constructionIssues.truncatedRelevantChunkIds).toEqual([]);

    // Truncated relevant chunk + duplicate + irrelevant + contradictory
    const degraded = evaluateContextRelevance({
      caseId: 'CTX-2',
      contextSnapshot: makeSnapshot(['chk-irrel', 'chk-irrel'], ['chk-1']),
      includedChunks: [CHUNK_IRREL, CHUNK_IRREL],
      excludedChunks: [CHUNK_1],
      expectedRelevantChunkKeys: ['chk-1'],
      requirements: REQUIREMENTS,
      proposal: {
        score: 3,
        criteriaAssessed: [
          { criterionId: 'PRICE', status: 'MISSED' },
          { criterionId: 'DURATION', status: 'MISSED' },
          { criterionId: 'BENEFITS', status: 'MISSED' },
        ],
        relevantChunkKeys: [],
        irrelevantChunkKeys: ['chk-irrel'],
        contradictoryEvidencePresent: true,
        enablesDefensibleAnswer: false,
        explanation: 'Relevant chunk chk-1 was truncated by context budget.',
      },
    });
    expect(degraded.score).toBe(1); // capped because enablesDefensibleAnswer === false
    expect(degraded.constructionIssues.truncatedRelevantChunkIds).toEqual(['chk-1']);
    expect(degraded.constructionIssues.duplicateChunkCount).toBe(1);
    expect(degraded.constructionIssues.irrelevantChunkCount).toBe(1);
    expect(degraded.constructionIssues.contradictoryEvidencePresent).toBe(true);

    // Uncertain assessment stays NOT_EVALUABLE
    const uncertain = evaluateContextRelevance({
      caseId: 'CTX-3',
      contextSnapshot: makeSnapshot(['chk-1']),
      includedChunks: [CHUNK_1],
      requirements: REQUIREMENTS,
      proposal: {
        score: 2,
        uncertain: true,
        uncertaintyReason: 'Ambiguous scope',
        criteriaAssessed: [],
        relevantChunkKeys: ['chk-1'],
        irrelevantChunkKeys: [],
        enablesDefensibleAnswer: true,
        explanation: 'Uncertain.',
      },
    });
    expect(uncertain.score).toBe('NOT_EVALUABLE');
    expect(uncertain.uncertaintyIndicator.uncertain).toBe(true);
  });
});
