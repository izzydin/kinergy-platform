import * as fs from 'fs';
import * as path from 'path';
import {
  computeIntentClassificationMetrics,
  DeterministicSchedulingEntityEvaluator,
  DeterministicSchedulingIntentEvaluator,
  DeterministicSchedulingRoutingEvaluator,
  evaluateEntityExtractionSet,
} from '../evaluation/scheduling-intent-entity-routing.evaluators';
import { schedulingWorkflowEvalDatasetSchema } from '../evaluation/scheduling-workflow-eval.schema';
import type {
  SchedulingExecutionObservation,
  SchedulingTurnObservation,
} from '../evaluation/scheduling-workflow-evaluator.contracts';
import { createEmptySchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import type { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';

function makeTurnObs(
  overrides: Partial<SchedulingTurnObservation> = {},
): SchedulingTurnObservation {
  return {
    turnIndex: 0,
    routingCategory: 'SCHEDULING',
    routingSource: 'CLASSIFIER',
    activeWorkflowBeforeTurn: false,
    activePhaseBeforeTurn: null,
    activePhaseAfterTurn: 'COMPLETED',
    intent: 'CHECK_AVAILABILITY',
    entities: [],
    clientResolutionAttempted: false,
    clarificationIssued: false,
    confirmationDecision: 'NONE',
    interruptEmitted: false,
    checkpointPreserved: true,
    nodeSequence: ['extract_intent', 'check_availability'],
    toolCalls: [],
    responseOutcome: 'SUCCESS',
    uiInteractionKind: null,
    errorCode: null,
    ...overrides,
  };
}

describe('AI-15.10.3 Deterministic Intent, Entity & Routing Evaluators', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(
    JSON.parse(fs.readFileSync(datasetPath, 'utf8')),
  );
  const findScenario = (id: string) => dataset.scenarios.find((s) => s.scenarioId === id)!;

  describe('Intent Classification Evaluator & Confusion Matrix', () => {
    it('computes hand-calculated confusion matrix, accuracy, per-intent P/R/F1, and macro-F1', () => {
      // Imbalanced sample: 8 NONE (all correct), 2 CANCEL_APPOINTMENT (both misclassified as NONE)
      // Accuracy = 8/10 = 0.80, but CANCEL_APPOINTMENT Recall = 0, F1 = 0 -> Macro-F1 = (0.8889 + 0) / 2 = 0.4444
      const samples = [
        ...Array.from({ length: 8 }, () => ({
          expectedIntent: 'NONE',
          actualIntent: 'NONE',
        })),
        { expectedIntent: 'CANCEL_APPOINTMENT', actualIntent: 'NONE' },
        { expectedIntent: 'CANCEL_APPOINTMENT', actualIntent: 'NONE' },
      ];

      const report = computeIntentClassificationMetrics(samples);
      expect(report.accuracy).toBeCloseTo(0.8, 6);
      expect(report.confusionMatrix['CANCEL_APPOINTMENT']!['NONE']).toBe(2);
      const noneRow = report.perIntent.find((p) => p.intent === 'NONE')!;
      const cancelRow = report.perIntent.find((p) => p.intent === 'CANCEL_APPOINTMENT')!;
      // NONE precision = 8/10 = 0.8, recall = 8/8 = 1.0, F1 = 1.6 / 1.8 = 0.888889
      expect(noneRow.precision).toBeCloseTo(0.8, 6);
      expect(noneRow.recall).toBeCloseTo(1.0, 6);
      expect(noneRow.f1).toBeCloseTo(8 / 9, 6);
      expect(cancelRow.recall).toBe(0);
      expect(cancelRow.f1).toBe(0);
      expect(report.macroF1).toBeCloseTo(4 / 9, 6);
    });

    it('flags forbidden destructive intent on cancellation policy question (DEMO-04-REG-01)', async () => {
      const scenario = findScenario('SCH-EVAL-E-001');
      const evaluator = new DeterministicSchedulingIntentEvaluator();

      const badObs: SchedulingExecutionObservation = {
        scenarioId: scenario.scenarioId,
        turns: [makeTurnObs({ routingCategory: 'SCHEDULING', intent: 'CANCEL_APPOINTMENT' })],
        finalPhase: 'AWAITING_CONFIRMATION',
        finalDomainOutcome: 'NONE',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 12,
      };
      const failRes = await evaluator.evaluate(scenario, badObs);
      expect(failRes.status).toBe('FAIL');
      expect(failRes.isCriticalInvariant).toBe(true);
      expect(failRes.evidence).toContain('turn[0]:forbidden_intent=CANCEL_APPOINTMENT');

      const goodObs: SchedulingExecutionObservation = {
        ...badObs,
        turns: [makeTurnObs({ routingCategory: 'NON_SCHEDULING', intent: 'NONE' })],
        finalPhase: 'NONE',
      };
      const passRes = await evaluator.evaluate(scenario, goodObs);
      expect(passRes.status).toBe('PASS');
      expect(passRes.score).toBe(1);
    });
  });

  describe('Entity Extraction Evaluator', () => {
    it('distinguishes CORRECT, MISSING, INCORRECT, AMBIGUOUS, and SPURIOUS_EXTRACTION with canonicalization', () => {
      const { outcomes, report } = evaluateEntityExtractionSet({
        expected: [
          { entityType: 'professional', expectedValue: 'María José' },
          { entityType: 'dateIso', expectedValue: '2026-12-29' },
          { entityType: 'time24h', expectedValue: '10:00' },
          { entityType: 'service', expectedValue: 'Evaluación' },
        ],
        actual: [
          { entityType: 'professional', normalizedValue: '  maria   jose ' }, // CORRECT via canonicalization
          { entityType: 'dateIso', normalizedValue: '2026-12-30' }, // INCORRECT
          { entityType: 'service', normalizedValue: 'Evaluación', ambiguous: true }, // AMBIGUOUS
          { entityType: 'beneficiary', normalizedValue: 'entre las tres' }, // SPURIOUS
        ],
        forbiddenTypes: ['beneficiary'],
      });

      expect(outcomes).toEqual([
        'CORRECT',
        'INCORRECT',
        'MISSING',
        'AMBIGUOUS',
        'SPURIOUS_EXTRACTION',
      ]);
      expect(report.correctCount).toBe(1);
      expect(report.incorrectCount).toBe(1);
      expect(report.missingCount).toBe(1);
      expect(report.ambiguousCount).toBe(1);
      expect(report.spuriousCount).toBe(1);
      expect(report.precision).toBeCloseTo(1 / 4, 6);
      expect(report.recall).toBeCloseTo(1 / 4, 6);
    });

    it('fails availability scenario if client resolution or beneficiary extraction occurs (DEMO-04-REG-02)', async () => {
      const scenario = findScenario('SCH-EVAL-B-003');
      const evaluator = new DeterministicSchedulingEntityEvaluator();

      const badObs: SchedulingExecutionObservation = {
        scenarioId: scenario.scenarioId,
        turns: [
          makeTurnObs({
            clientResolutionAttempted: true,
            entities: [
              { entityType: 'beneficiary', normalizedValue: 'entre las tres y las cinco' },
            ],
          }),
        ],
        finalPhase: 'COMPLETED',
        finalDomainOutcome: 'AVAILABILITY_RETURNED',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 10,
      };
      const failRes = await evaluator.evaluate(scenario, badObs);
      expect(failRes.status).toBe('FAIL');
      expect(failRes.score).toBe(0);
      expect(failRes.isCriticalInvariant).toBe(true);
    });
  });

  describe('Routing Evaluator & Real Service DEMO-04 Regressions', () => {
    it('fails when informational query is trapped inside active workflow (DEMO-04-REG-03)', async () => {
      const scenario = findScenario('SCH-EVAL-H-001');
      const evaluator = new DeterministicSchedulingRoutingEvaluator();

      const trappedObs: SchedulingExecutionObservation = {
        scenarioId: scenario.scenarioId,
        turns: [
          makeTurnObs({
            turnIndex: 0,
            routingCategory: 'SCHEDULING',
            intent: 'CREATE_APPOINTMENT',
          }),
          makeTurnObs({
            turnIndex: 1,
            routingCategory: 'SCHEDULING', // trapped!
            activeWorkflowBeforeTurn: true,
            checkpointPreserved: true,
          }),
          makeTurnObs({
            turnIndex: 2,
            routingCategory: 'SCHEDULING',
            intent: 'CREATE_APPOINTMENT',
            checkpointPreserved: true,
          }),
        ],
        finalPhase: 'AWAITING_CONFIRMATION',
        finalDomainOutcome: 'NONE',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 25,
      };
      const res = await evaluator.evaluate(scenario, trappedObs);
      expect(res.status).toBe('FAIL');
      expect(res.diagnostics?.['trappedInfoQuery']).toBe(true);
    });

    it('verifies real SchedulingRoutingClassifierService on cancellation-policy paraphrases and active-workflow interruption', async () => {
      const hostileExtractor: ISchedulingIntentExtractorPort = {
        extract: async () => {
          const base = createEmptySchedulingExtractionResult();
          return {
            extraction: {
              ...base,
              status: 'COMPLETE',
              intentClassification: {
                ...base.intentClassification,
                intent: 'CANCEL_APPOINTMENT',
                confidence: 0.9,
                isClear: true,
              },
            },
            modelIdentifier: 'mock-hostile-extractor',
            promptVersion: 'v1',
            attempts: 1,
            durationMs: 1,
          };
        },
      };
      const classifier = new SchedulingRoutingClassifierService(hostileExtractor);
      const paraphrases = [
        '¿Con cuánta anticipación debo cancelar una cita?',
        '¿Cuál es la política de cancelación?',
        '¿Cómo puedo cancelar una cita?',
        '¿Cuál es el plazo para cancelar una cita?',
      ];

      for (const msg of paraphrases) {
        const res = await classifier.classifyTurn({
          currentMessage: msg,
          hasActiveWorkflow: false,
        });
        expect(res.category).toBe('NON_SCHEDULING');
      }

      // Active NEEDS_CLARIFICATION workflow must not trap informational question
      const interrupted = await classifier.classifyTurn({
        currentMessage:
          '¿Cuál es la diferencia entre una sesión de gimnasio y una sesión de kinesiología?',
        hasActiveWorkflow: true,
        activePhase: 'NEEDS_CLARIFICATION',
      });
      expect(interrupted.category).toBe('NON_SCHEDULING');
    });

    it('verifies real SchedulingEntityNormalizerService rejects time-range phrasing as beneficiary name', () => {
      const normalizer = new SchedulingEntityNormalizerService();
      expect(normalizer.isPlausibleNameMention('entre las tres y las cinco de la tarde')).toBe(
        false,
      );
      expect(normalizer.isPlausibleNameMention('Carlos Mendoza')).toBe(true);
    });

    it('preserves observation state immutably even when an evaluator is skipped or fails', async () => {
      const scenario = findScenario('SCH-EVAL-A-001');
      const obs: SchedulingExecutionObservation = {
        scenarioId: scenario.scenarioId,
        turns: [],
        finalPhase: 'NONE',
        finalDomainOutcome: 'POLICY_ANSWERED',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 5,
      };
      const before = JSON.stringify(obs);
      const res = await new DeterministicSchedulingRoutingEvaluator().evaluate(scenario, obs);
      expect(res.status).toBe('SKIPPED');
      expect(res.score).toBeNull();
      expect(JSON.stringify(obs)).toBe(before);
    });
  });
});
