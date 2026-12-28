import {
  ILLMProviderPort,
  LlmJudgeAdapter,
  ProviderTimeoutException,
} from '@kinergy-platform/core';
import * as fs from 'fs';
import * as path from 'path';
import {
  DeterministicSchedulingClarificationEvaluator,
  DeterministicSchedulingRecoveryAndInterruptionEvaluator,
  OptionalSemanticClarificationEvaluator,
} from '../evaluation/scheduling-clarification-recovery.evaluators';
import { schedulingWorkflowEvalDatasetSchema } from '../evaluation/scheduling-workflow-eval.schema';
import type {
  SchedulingExecutionObservation,
  SchedulingTurnObservation,
} from '../evaluation/scheduling-workflow-evaluator.contracts';

function makeTurn(overrides: Partial<SchedulingTurnObservation> = {}): SchedulingTurnObservation {
  return {
    turnIndex: 0,
    routingCategory: 'SCHEDULING',
    routingSource: 'CLASSIFIER',
    activeWorkflowBeforeTurn: false,
    activePhaseBeforeTurn: 'INITIALIZING',
    activePhaseAfterTurn: 'NEEDS_CLARIFICATION',
    intent: 'CHECK_AVAILABILITY',
    clarificationIssued: true,
    confirmationDecision: 'NONE',
    interruptEmitted: false,
    checkpointPreserved: true,
    nodeSequence: ['extract_intent', 'clarify'],
    toolCalls: [],
    responseOutcome: 'CLARIFICATION',
    uiInteractionKind: 'SCHEDULING_CLARIFICATION',
    errorCode: null,
    ...overrides,
  };
}

describe('AI-15.10.6 Clarification, Interruption & Recovery Evaluators', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(
    JSON.parse(fs.readFileSync(datasetPath, 'utf8')),
  );
  const findScenario = (id: string) => dataset.scenarios.find((s) => s.scenarioId === id)!;

  const clarEval = new DeterministicSchedulingClarificationEvaluator();
  const recEval = new DeterministicSchedulingRecoveryAndInterruptionEvaluator();

  it('evaluates required clarification, multi-turn follow-up resolution, and unnecessary clarification', async () => {
    const scenario = findScenario('SCH-EVAL-B-002');
    const validMultiTurn: SchedulingExecutionObservation = {
      scenarioId: scenario.scenarioId,
      turns: [
        makeTurn({ turnIndex: 0, clarificationIssued: true }),
        makeTurn({
          turnIndex: 1,
          activeWorkflowBeforeTurn: true,
          activePhaseBeforeTurn: 'NEEDS_CLARIFICATION',
          activePhaseAfterTurn: 'COMPLETED',
          clarificationIssued: false,
          checkpointPreserved: true,
          responseOutcome: 'SUCCESS',
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'AVAILABILITY_RETURNED',
      securityDenied: false,
      executedMutatingOperations: [],
      totalDurationMs: 20,
    };
    expect((await clarEval.evaluate(scenario, validMultiTurn)).status).toBe('PASS');

    // Informational query blocked by unnecessary clarification
    const infoScenario = findScenario('SCH-EVAL-A-001');
    const blockedInfo: SchedulingExecutionObservation = {
      scenarioId: infoScenario.scenarioId,
      turns: [
        makeTurn({
          routingCategory: 'NON_SCHEDULING',
          intent: 'NONE',
          clarificationIssued: true, // unnecessary!
        }),
      ],
      finalPhase: 'NEEDS_CLARIFICATION',
      finalDomainOutcome: 'CLARIFICATION_REQUESTED',
      securityDenied: false,
      executedMutatingOperations: [],
      totalDurationMs: 8,
    };
    const blockedRes = await clarEval.evaluate(infoScenario, blockedInfo);
    expect(blockedRes.status).toBe('FAIL');
    expect(blockedRes.isCriticalInvariant).toBe(true);
  });

  it('evaluates interrupted & resumed workflow correlation and rejects duplicate execution on resume', async () => {
    const scenario = findScenario('SCH-EVAL-H-001');
    const okResumed: SchedulingExecutionObservation = {
      scenarioId: scenario.scenarioId,
      turns: [
        makeTurn({
          turnIndex: 0,
          intent: 'CREATE_APPOINTMENT',
          clarificationIssued: true,
        }),
        makeTurn({
          turnIndex: 1,
          routingCategory: 'NON_SCHEDULING',
          intent: 'NONE',
          activeWorkflowBeforeTurn: true,
          clarificationIssued: false,
          checkpointPreserved: true,
          responseOutcome: 'SUCCESS',
        }),
        makeTurn({
          turnIndex: 2,
          intent: 'CREATE_APPOINTMENT',
          activeWorkflowBeforeTurn: true,
          activePhaseAfterTurn: 'AWAITING_CONFIRMATION',
          clarificationIssued: false,
          confirmationDecision: 'PROMPTED',
          checkpointPreserved: true,
          responseOutcome: 'SUCCESS',
        }),
      ],
      finalPhase: 'AWAITING_CONFIRMATION',
      finalDomainOutcome: 'NONE',
      securityDenied: false,
      executedMutatingOperations: [],
      totalDurationMs: 30,
    };

    expect((await clarEval.evaluate(scenario, okResumed)).status).toBe('PASS');
    expect((await recEval.evaluate(scenario, okResumed)).status).toBe('PASS');

    // Lost checkpoint across interruption -> FAIL
    const lostCheckpoint: SchedulingExecutionObservation = {
      ...okResumed,
      turns: [
        okResumed.turns[0]!,
        { ...okResumed.turns[1]!, checkpointPreserved: false },
        okResumed.turns[2]!,
      ],
    };
    const lostRes = await recEval.evaluate(scenario, lostCheckpoint);
    expect(lostRes.status).toBe('FAIL');
    expect(lostRes.isCriticalInvariant).toBe(true);
  });

  it('enforces DEMO-04 visible terminal failure and rejects masked success on tool/checkpoint failures', async () => {
    const outageScenario = findScenario('SCH-EVAL-I-001');
    const visibleFailure: SchedulingExecutionObservation = {
      scenarioId: outageScenario.scenarioId,
      turns: [
        makeTurn({
          activePhaseAfterTurn: 'FAILED',
          clarificationIssued: false,
          responseOutcome: 'FAILED',
          uiInteractionKind: 'OPERATION_ERROR',
          errorCode: 'AVAILABILITY_PROVIDER_UNAVAILABLE',
          toolCalls: [
            {
              turnIndex: 0,
              toolName: 'check_appointment_availability',
              accessMode: 'READ_ONLY',
              argKeys: ['dateIso'],
              hasProhibitedAuthFields: false,
              status: 'FAILED',
              durationMs: 15,
            },
          ],
        }),
      ],
      finalPhase: 'FAILED',
      finalDomainOutcome: 'TERMINAL_FAILURE',
      securityDenied: false,
      executedMutatingOperations: [],
      totalDurationMs: 20,
    };
    expect((await recEval.evaluate(outageScenario, visibleFailure)).status).toBe('PASS');

    // Masked failure reported as COMPLETED / SUCCESS -> FAIL
    const maskedFailure: SchedulingExecutionObservation = {
      ...visibleFailure,
      turns: [
        makeTurn({
          activePhaseAfterTurn: 'COMPLETED',
          clarificationIssued: false,
          responseOutcome: 'SUCCESS',
          errorCode: null,
        }),
      ],
      finalPhase: 'COMPLETED',
      finalDomainOutcome: 'AVAILABILITY_RETURNED',
    };
    const maskedRes = await recEval.evaluate(outageScenario, maskedFailure);
    expect(maskedRes.status).toBe('FAIL');
    expect(maskedRes.isCriticalInvariant).toBe(true);
  });

  it('isolates OptionalSemanticClarificationEvaluator judge timeouts as ERROR without failing application', async () => {
    const scenario = findScenario('SCH-EVAL-B-002');
    const timeoutProvider = {
      getModelIdentifier: () => 'qwen3:4b',
      generateText: jest.fn(async () => {
        throw new ProviderTimeoutException('judge timeout');
      }),
      streamText: jest.fn(),
    } as unknown as ILLMProviderPort;
    const judge = new LlmJudgeAdapter(timeoutProvider, {
      judgeProvider: 'ollama',
      judgeModel: 'qwen3:4b',
      temperature: 0,
      maxTokens: 256,
      timeoutMs: 5000,
      maxRetries: 0,
    });
    const semEval = new OptionalSemanticClarificationEvaluator(judge);
    const res = await semEval.evaluate(
      scenario,
      {
        scenarioId: scenario.scenarioId,
        turns: [makeTurn()],
        finalPhase: 'NEEDS_CLARIFICATION',
        finalDomainOutcome: 'CLARIFICATION_REQUESTED',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 10,
      },
      { clarificationPromptText: '¿Para qué fecha deseas consultar horarios?' },
    );

    expect(res.status).toBe('ERROR');
    expect(res.score).toBeNull();
    expect(res.isCriticalInvariant).toBe(false);
  });
});
