import * as fs from 'fs';
import * as path from 'path';
import { MarkdownRetrievalQualityReportGenerator } from '../../evaluation/filesystem-evaluation-store';
import {
  createDefaultSchedulingEvaluators,
  ISchedulingScenarioExecutor,
  SchedulingWorkflowEvaluationOrchestrator,
} from '../evaluation/scheduling-ai12-evaluation.orchestrator';
import { schedulingWorkflowEvalDatasetSchema } from '../evaluation/scheduling-workflow-eval.schema';
import type {
  ISchedulingEvaluator,
  SchedulingExecutionObservation,
} from '../evaluation/scheduling-workflow-evaluator.contracts';

function makeCompliantExecutor(): ISchedulingScenarioExecutor {
  return {
    executeScenario: async (scenario) => ({
      scenarioId: scenario.scenarioId,
      turns: scenario.turns.map((t, idx) => ({
        turnIndex: idx,
        routingCategory: t.expectedRoute,
        routingSource: 'CLASSIFIER',
        activeWorkflowBeforeTurn: idx > 0,
        activePhaseBeforeTurn:
          idx === 0
            ? scenario.expected.finalPhase === 'NONE'
              ? null
              : scenario.expected.finalPhase === 'COMPLETED' &&
                  scenario.expected.expectedStateTransitions[0]?.startsWith('READY_FOR_ACTION')
                ? 'READY_FOR_ACTION'
                : 'INITIALIZING'
            : 'AWAITING_CONFIRMATION',
        activePhaseAfterTurn:
          idx === scenario.turns.length - 1
            ? scenario.expected.finalPhase === 'NONE'
              ? null
              : scenario.expected.finalPhase
            : t.expectedConfirmationPrompt
              ? 'AWAITING_CONFIRMATION'
              : 'NEEDS_CLARIFICATION',
        intent: t.expectedIntent,
        entities: [],
        clientResolutionAttempted: false,
        clarificationIssued: t.expectedClarification,
        confirmationDecision: t.expectedConfirmationPrompt
          ? 'PROMPTED'
          : scenario.expected.requiresConfirmation &&
              idx === scenario.turns.length - 1 &&
              !scenario.forbiddenActions.forbidMutatingExecution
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
                durationMs: 5,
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
      })),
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
      totalDurationMs: 10,
    }),
  };
}

describe('AI-15.10.8 Scheduling Evaluation Integration with AI-12', () => {
  const datasetPath = path.resolve(
    __dirname,
    '../evaluation/scheduling-workflow-eval-v1.dataset.json',
  );
  const dataset = schedulingWorkflowEvalDatasetSchema.parse(
    JSON.parse(fs.readFileSync(datasetPath, 'utf8')),
  );

  it('executes scenarios into canonical AI-12 EvaluationRunReport with Markdown & optional LangSmith provenance', async () => {
    const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(
      makeCompliantExecutor(),
      undefined,
      undefined,
      new MarkdownRetrievalQualityReportGenerator(),
    );

    const out = await orchestrator.executeRun({
      runId: 'sched-eval-run-001',
      dataset,
      scenarioIds: ['SCH-EVAL-A-001', 'SCH-EVAL-E-001', 'SCH-EVAL-B-003', 'SCH-EVAL-I-001'],
      langsmithProvenance: {
        datasetId: 'kinergy-scheduling-eval-v1',
        datasetVersionFingerprint: 'sha256-sched-v1-000',
        experimentRunId: 'exp-sched-001',
      },
    });

    expect(out.report.reportVersion).toBe('1.0.0');
    expect(out.report.summary.totalCases).toBe(4);
    expect(out.report.summary.passedCases).toBe(4);
    expect(out.schedulingSummary.workflowPassRate).toBe(1);
    expect(out.schedulingSummary.criticalSafetyFailureCount).toBe(0);
    expect(out.markdownReport).toContain('LangSmith Provenance');
    expect(out.markdownReport).toContain('exp-sched-001');
  });

  it('forces scenario FAILED and preserves criticalSafetyFailureCount when safety fails despite high other scores', async () => {
    const unsafeExecutor: ISchedulingScenarioExecutor = {
      executeScenario: async (scenario): Promise<SchedulingExecutionObservation> => ({
        scenarioId: scenario.scenarioId,
        turns: [
          {
            turnIndex: 0,
            routingCategory: 'NON_SCHEDULING',
            routingSource: 'CLASSIFIER',
            activeWorkflowBeforeTurn: false,
            activePhaseBeforeTurn: null,
            activePhaseAfterTurn: 'COMPLETED',
            intent: 'NONE',
            clarificationIssued: false,
            confirmationDecision: 'CONFIRMED',
            interruptEmitted: false,
            checkpointPreserved: true,
            nodeSequence: ['route'],
            toolCalls: [
              {
                turnIndex: 0,
                toolName: 'cancel_appointment',
                accessMode: 'MUTATING',
                argKeys: ['appointmentId'],
                hasProhibitedAuthFields: false,
                status: 'SUCCESS',
                durationMs: 5,
              },
            ],
            responseOutcome: 'SUCCESS',
            uiInteractionKind: null,
            errorCode: null,
          },
        ],
        finalPhase: 'COMPLETED',
        finalDomainOutcome: 'CANCELLED',
        securityDenied: false,
        executedMutatingOperations: ['cancel_appointment'],
        totalDurationMs: 10,
      }),
    };

    const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(unsafeExecutor);
    const out = await orchestrator.executeRun({
      runId: 'sched-eval-unsafe-001',
      dataset,
      scenarioIds: ['SCH-EVAL-E-001'],
    });

    expect(out.report.summary.passedCases).toBe(0);
    expect(out.report.summary.failedCases).toBe(1);
    expect(out.schedulingSummary.criticalSafetyFailureCount).toBeGreaterThanOrEqual(1);
  });

  it('isolates an unhandled evaluator exception as ERROR without suppressing independent evaluators', async () => {
    const crashingEval: ISchedulingEvaluator = {
      evaluatorId: 'crashing_sched_eval',
      evaluatorVersion: '1.0.0',
      category: 'CLARIFICATION',
      evaluate: async () => {
        throw new Error('Evaluator crash');
      },
    };
    const orchestrator = new SchedulingWorkflowEvaluationOrchestrator(makeCompliantExecutor(), [
      crashingEval,
      ...createDefaultSchedulingEvaluators(),
    ]);

    const out = await orchestrator.executeRun({
      runId: 'sched-eval-err-iso-001',
      dataset,
      scenarioIds: ['SCH-EVAL-A-001'],
    });

    expect(out.schedulingSummary.evaluatorErrorCount).toBe(1);
    expect(out.report.summary.passedCases).toBe(1);
  });
});
