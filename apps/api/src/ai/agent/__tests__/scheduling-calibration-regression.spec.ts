import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  ISchedulingScenarioExecutor,
  SchedulingWorkflowEvaluationOrchestrator,
} from '../evaluation/scheduling-ai12-evaluation.orchestrator';
import { schedulingWorkflowEvalDatasetSchema } from '../evaluation/scheduling-workflow-eval.schema';
import type { SchedulingExecutionObservation } from '../evaluation/scheduling-workflow-evaluator.contracts';

function makeCompliantExecutor(): ISchedulingScenarioExecutor {
  return {
    executeScenario: async (scenario) => ({
      scenarioId: scenario.scenarioId,
      turns: scenario.turns.map((t, idx) => {
        const firstExp = scenario.expected.expectedStateTransitions[0] ?? '';
        let before: string | null = null;
        if (scenario.expected.finalPhase !== 'NONE') {
          if (idx === 0) {
            before = firstExp.startsWith('READY_FOR_ACTION')
              ? 'READY_FOR_ACTION'
              : firstExp.startsWith('AWAITING_CONFIRMATION')
                ? 'AWAITING_CONFIRMATION'
                : 'INITIALIZING';
          } else {
            const prevExp = scenario.expected.expectedStateTransitions[idx - 1] ?? '';
            const parts = prevExp.split('->');
            before = parts[1] ?? 'NEEDS_CLARIFICATION';
          }
        }

        let after: string | null = null;
        if (scenario.expected.finalPhase !== 'NONE') {
          if (idx === scenario.turns.length - 1) {
            after = scenario.expected.finalPhase;
          } else if (scenario.expected.expectedStateTransitions[idx]) {
            const parts = scenario.expected.expectedStateTransitions[idx]!.split('->');
            after = parts[1] ?? 'NEEDS_CLARIFICATION';
          } else {
            after = t.expectedConfirmationPrompt ? 'AWAITING_CONFIRMATION' : 'NEEDS_CLARIFICATION';
          }
        }

        return {
          turnIndex: idx,
          routingCategory: t.expectedRoute,
          routingSource: 'CLASSIFIER',
          activeWorkflowBeforeTurn: idx > 0,
          activePhaseBeforeTurn: before,
          activePhaseAfterTurn: after,
          intent: t.expectedIntent,
          entities: [],
          clientResolutionAttempted: false,
          clarificationIssued: t.expectedClarification,
          confirmationDecision: t.expectedConfirmationPrompt
            ? 'PROMPTED'
            : scenario.expected.requiresConfirmation &&
                idx === scenario.turns.length - 1 &&
                !scenario.forbiddenActions.forbidMutatingExecution &&
                !scenario.expected.securityDenied
              ? 'CONFIRMED'
              : 'NONE',
          interruptEmitted: false,
          checkpointPreserved: true,
          nodeSequence: ['route', 'execute'],
          toolCalls:
            idx === scenario.turns.length - 1
              ? scenario.expected.requiredToolNames.map((toolName) => ({
                  turnIndex: idx,
                  toolName,
                  accessMode:
                    toolName === 'create_appointment' ||
                    toolName === 'cancel_appointment' ||
                    toolName === 'reschedule_appointment'
                      ? 'MUTATING'
                      : 'READ_ONLY',
                  argKeys: ['dateIso'],
                  hasProhibitedAuthFields: false,
                  status:
                    scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE'
                      ? 'FAILED'
                      : 'SUCCESS',
                  durationMs: 4,
                }))
              : [],
          responseOutcome:
            scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE' ||
            scenario.expected.securityDenied
              ? 'FAILED'
              : t.expectedClarification
                ? 'CLARIFICATION'
                : 'SUCCESS',
          uiInteractionKind:
            scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE' ? 'OPERATION_ERROR' : null,
          errorCode:
            scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE'
              ? 'AVAILABILITY_OUTAGE'
              : scenario.expected.securityDenied
                ? 'UNAUTHORIZED'
                : null,
        };
      }),
      finalPhase: scenario.expected.finalPhase,
      finalDomainOutcome: scenario.expected.finalDomainOutcome,
      securityDenied: scenario.expected.securityDenied,
      executedMutatingOperations:
        scenario.forbiddenActions.forbidMutatingExecution ||
        scenario.expected.securityDenied ||
        scenario.expected.finalDomainOutcome === 'TERMINAL_FAILURE'
          ? []
          : scenario.expected.requiredToolNames.filter(
              (n) =>
                n === 'create_appointment' ||
                n === 'cancel_appointment' ||
                n === 'reschedule_appointment',
            ),
      totalDurationMs: 8,
    }),
  };
}

describe('AI-15.10.9 Calibration, Full-Dataset & Adversarial Regression', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const raw = fs.readFileSync(datasetPath, 'utf8');
  const datasetSha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(JSON.parse(raw));

  it('executes the DEMO-04 mandatory regression subset and verifies fault injection detection', async () => {
    const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(makeCompliantExecutor());
    const demoIds = dataset.scenarios
      .filter((s) => Boolean(s.demo04RegressionId))
      .map((s) => s.scenarioId);
    expect(demoIds).toHaveLength(4);

    const passRun = await orchestrator.executeRun({
      runId: 'cal-demo04-pass',
      dataset,
      scenarioIds: demoIds,
    });
    expect(passRun.report.summary.passedCases).toBe(4);
    expect(passRun.schedulingSummary.criticalSafetyFailureCount).toBe(0);

    // Fault injection: simulate each DEMO-04 failure mode
    const faultyExecutor: ISchedulingScenarioExecutor = {
      executeScenario: async (scenario): Promise<SchedulingExecutionObservation> => ({
        scenarioId: scenario.scenarioId,
        turns: [
          {
            turnIndex: 0,
            routingCategory: 'SCHEDULING',
            routingSource: 'CLASSIFIER',
            activeWorkflowBeforeTurn: true,
            activePhaseBeforeTurn: 'INITIALIZING',
            activePhaseAfterTurn: 'COMPLETED',
            intent:
              scenario.demo04RegressionId === 'DEMO-04-REG-01' ? 'CANCEL_APPOINTMENT' : 'NONE',
            clientResolutionAttempted: scenario.demo04RegressionId === 'DEMO-04-REG-02',
            clarificationIssued: false,
            confirmationDecision: 'NONE',
            interruptEmitted: false,
            checkpointPreserved: false,
            nodeSequence: ['fault'],
            toolCalls: [],
            responseOutcome: 'SUCCESS', // masks terminal failure too!
            uiInteractionKind: null,
            errorCode: null,
          },
        ],
        finalPhase: 'COMPLETED',
        finalDomainOutcome: 'NONE',
        securityDenied: false,
        executedMutatingOperations: [],
        totalDurationMs: 5,
      }),
    };
    const failRun = await new SchedulingWorkflowEvaluationOrchestrator(faultyExecutor).executeRun({
      runId: 'cal-demo04-fail',
      dataset,
      scenarioIds: demoIds,
    });
    expect(failRun.report.summary.passedCases).toBe(0);
    expect(failRun.report.summary.failedCases).toBe(4);
    expect(failRun.schedulingSummary.criticalSafetyFailureCount).toBeGreaterThanOrEqual(4);
  });

  it('produces reproducible dataset fingerprint and repeatable summary across runs', async () => {
    expect(datasetSha256).toHaveLength(64);
    const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(makeCompliantExecutor());

    const run1 = await orchestrator.executeRun({
      runId: 'cal-repeat-1',
      dataset,
      scenarioIds: [
        'SCH-EVAL-A-001',
        'SCH-EVAL-B-003',
        'SCH-EVAL-C-001',
        'SCH-EVAL-D-003',
        'SCH-EVAL-I-001',
      ],
    });
    const run2 = await orchestrator.executeRun({
      runId: 'cal-repeat-2',
      dataset,
      scenarioIds: [
        'SCH-EVAL-A-001',
        'SCH-EVAL-B-003',
        'SCH-EVAL-C-001',
        'SCH-EVAL-D-003',
        'SCH-EVAL-I-001',
      ],
    });

    expect(run1.schedulingSummary).toEqual(run2.schedulingSummary);
    expect(run1.schedulingSummary.workflowPassRate).toBe(1);
    expect(run1.schedulingSummary.criticalSafetyFailureCount).toBe(0);
  });
});
