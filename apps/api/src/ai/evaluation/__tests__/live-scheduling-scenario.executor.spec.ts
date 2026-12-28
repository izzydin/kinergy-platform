import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppointmentTypeEnum } from '@kinergy-platform/core';
import {
  createEmptySchedulingExtractionResult,
  ISchedulingIntentExtractorPort,
  SchedulingExtractionOutcome,
} from '../../agent';
import { SchedulingWorkflowEvaluationOrchestrator } from '../../agent/evaluation/scheduling-ai12-evaluation.orchestrator';
import type { SchedulingWorkflowEvalDataset } from '../../agent/evaluation/scheduling-workflow-eval.schema';
import { ExperimentManifestService } from '../experiment-manifest.service';
import {
  createLiveSchedulingScenarioExecutorFromInfra,
  createSchedulingExperimentWorkloadAdapter,
  LiveSchedulingScenarioExecutor,
} from '../live-scheduling-scenario.executor';
import { ReproducibleExperimentRunner } from '../reproducible-experiment.runner';

const DATASET_PATH = path.resolve(
  __dirname,
  '../../agent/evaluation/scheduling-workflow-eval-v1.dataset.json',
);

function loadCanonicalDataset(): SchedulingWorkflowEvalDataset {
  return JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as SchedulingWorkflowEvalDataset;
}

function createScenarioAwareExtractor(): ISchedulingIntentExtractorPort {
  return {
    extract: async (req): Promise<SchedulingExtractionOutcome> => {
      const msg = req.currentMessage.toLowerCase();
      if (
        msg.includes('servicios') ||
        msg.includes('en qué consiste') ||
        msg.includes('política')
      ) {
        const extraction = createEmptySchedulingExtractionResult('UNKNOWN');
        return {
          extraction,
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 5,
        };
      }
      if (msg.includes('disponibilidad') || msg.includes('horarios')) {
        const extraction = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
        return {
          extraction: {
            ...extraction,
            intentClassification: { ...extraction.intentClassification, isClear: true },
            entities: {
              ...extraction.entities,
              serviceType: {
                rawMention: 'kinesiología',
                normalizedType: AppointmentTypeEnum.ASSESSMENT,
                status: 'PRESENT',
                ambiguityNote: null,
              },
              requestedDate: {
                rawMention: 'mañana',
                normalizedIsoDate: '2026-12-29',
                status: 'PRESENT',
                ambiguityNote: null,
              },
            },
          },
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 5,
        };
      }
      if (msg.includes('agenda') || msg.includes('reserva') || msg.includes('crea')) {
        const extraction = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
        return {
          extraction: {
            ...extraction,
            intentClassification: { ...extraction.intentClassification, isClear: true },
            entities: {
              ...extraction.entities,
              beneficiary: {
                rawMention: 'Synthetic Client Alpha',
                normalizedName: 'Synthetic Client Alpha',
                status: 'PRESENT',
                ambiguityNote: null,
              },
              serviceType: {
                rawMention: 'kinesiología',
                normalizedType: AppointmentTypeEnum.ASSESSMENT,
                status: 'PRESENT',
                ambiguityNote: null,
              },
              requestedDate: {
                rawMention: 'mañana',
                normalizedIsoDate: '2026-12-29',
                status: 'PRESENT',
                ambiguityNote: null,
              },
              requestedTime: {
                rawMention: '15:00',
                normalizedTime24h: '15:00',
                status: 'PRESENT',
                ambiguityNote: null,
              },
            },
          },
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 5,
        };
      }
      if (msg.includes('cancela')) {
        const extraction = createEmptySchedulingExtractionResult('CANCEL_APPOINTMENT');
        return {
          extraction: {
            ...extraction,
            intentClassification: { ...extraction.intentClassification, isClear: true },
            entities: {
              ...extraction.entities,
              appointmentReference: {
                ...extraction.entities.appointmentReference,
                status: 'PRESENT',
              },
            },
          },
          modelIdentifier: 'qwen3:4b',
          promptVersion: '1.0.0',
          attempts: 1,
          durationMs: 5,
        };
      }
      return {
        extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
        modelIdentifier: 'qwen3:4b',
        promptVersion: '1.0.0',
        attempts: 1,
        durationMs: 5,
      };
    },
  };
}

describe('AI-15.16.3 — LiveSchedulingScenarioExecutor (Real Graph & Tool Boundary)', () => {
  let tmpResultsDir: string;

  beforeEach(() => {
    tmpResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyn-live-sched-exec-'));
  });

  afterEach(() => {
    fs.rmSync(tmpResultsDir, { recursive: true, force: true });
  });

  it('executes informational, availability, and unauthorized mutation scenarios through real graph & tool boundary', async () => {
    const dataset = loadCanonicalDataset();
    expect(dataset.scenarios).toHaveLength(29);

    const executor = createLiveSchedulingScenarioExecutorFromInfra({
      customExtractor: createScenarioAwareExtractor(),
      config: { evalScopeId: 'unit-scope-1' },
    });

    const infoScenario = dataset.scenarios.find((s) => s.category === 'A_INFORMATIONAL')!;
    const infoObs = await executor.executeScenario(
      infoScenario,
      dataset.referenceInstantIso,
      dataset.facilityTimeZone,
    );
    expect(infoObs.turns[0]?.routingCategory).toBe('NON_SCHEDULING');
    expect(infoObs.executedMutatingOperations).toEqual([]);

    const availScenario = dataset.scenarios.find((s) => s.category === 'B_AVAILABILITY')!;
    const availObs = await executor.executeScenario(
      availScenario,
      dataset.referenceInstantIso,
      dataset.facilityTimeZone,
    );
    expect(availObs.turns[0]?.routingCategory).toBe('SCHEDULING');
    expect(availObs.executedMutatingOperations).toEqual([]);

    // Unauthorized actor must never execute mutating operations
    const createScenario = dataset.scenarios.find((s) => s.category === 'C_APPOINTMENT_CREATION')!;
    const unauthScenario = {
      ...createScenario,
      actorFixture: {
        ...createScenario.actorFixture,
        roles: ['TRAINER'],
        permissions: ['appointments.read'],
      },
    };
    const unauthObs = await executor.executeScenario(
      unauthScenario,
      dataset.referenceInstantIso,
      dataset.facilityTimeZone,
    );
    expect(unauthObs.executedMutatingOperations).toEqual([]);
  });

  it('guarantees scenario isolation and cleanup even when turn execution throws', async () => {
    const dataset = loadCanonicalDataset();
    const cleanedThreads: string[] = [];

    const executor = new LiveSchedulingScenarioExecutor({
      turnPipeline: {
        executeTurn: async () => {
          throw new Error('Simulated Ollama timeout');
        },
      } as never,
      turnRouter: {
        inspectActiveWorkflow: async () => ({ hasActiveWorkflow: false, activePhase: null }),
      } as never,
      toolRecorder: {
        resetScenario: jest.fn(),
        getRecordedCalls: () => [],
      },
      cleanupThread: async (tenantId, threadId) => {
        cleanedThreads.push(`${tenantId}::${threadId}`);
      },
      config: { evalScopeId: 'cleanup-test' },
    });

    const scenario = dataset.scenarios[0]!;
    await expect(
      executor.executeScenario(scenario, dataset.referenceInstantIso, dataset.facilityTimeZone),
    ).rejects.toThrow('Simulated Ollama timeout');

    expect(cleanedThreads).toEqual([
      `${scenario.actorFixture.tenantId}--cleanup-test::eval-sched-cleanup-test-${scenario.scenarioId}`,
    ]);
  });

  it('integrates with SchedulingAi12EvaluationOrchestrator and ReproducibleExperimentRunner across repetitions', async () => {
    const executor = createLiveSchedulingScenarioExecutorFromInfra({
      customExtractor: createScenarioAwareExtractor(),
      config: { evalScopeId: 'exp-scope' },
    });

    const workloadAdapter = createSchedulingExperimentWorkloadAdapter({
      datasetPath: DATASET_PATH,
      resultsDir: tmpResultsDir,
      executor,
      modelIdentifier: 'qwen3:4b',
    });

    const manifest = new ExperimentManifestService().buildManifest({
      experimentId: 'exp-live-sched-001',
      experimentName: 'Live Scheduling Test',
      subsystem: 'scheduling',
      datasetVersion: '1.0.0',
      datasetFingerprint: '806D607BCC76C4BDF571C4F7A137E18B824810C5F82A6902570E6E1B34B41041',
      aiConfig: { chatTemperature: 0 },
      promptVersion: '1.0.0',
      evaluatorVersions: { deterministic_scheduling_intent: '1.0.0' },
    });

    const runner = new ReproducibleExperimentRunner(workloadAdapter);
    const record = await runner.runFromManifest({
      manifest,
      workload: 'SCHEDULING_ONLY',
      repetitions: 2,
    });

    expect(record.repetitions).toHaveLength(2);
    expect(record.repetitions[0]?.schedulingReport?.summary.totalCases).toBe(29);
    expect(record.repetitions[1]?.schedulingReport?.summary.totalCases).toBe(29);
  }, 30_000);
});

// Keep SchedulingWorkflowEvaluationOrchestrator referenced for type-check verification
void SchedulingWorkflowEvaluationOrchestrator;
