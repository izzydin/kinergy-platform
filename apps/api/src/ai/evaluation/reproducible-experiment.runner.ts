import {
  EvaluationRunReport,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentLifecycleState,
  ExperimentManifest,
  IEvaluationResultsRepository,
} from '@kinergy-platform/core';
import { FilesystemExperimentManifestRepository } from './experiment-manifest.service';

export type ExperimentWorkloadKind = 'RAG_ONLY' | 'SCHEDULING_ONLY' | 'COMBINED';

export type ExperimentFailureCategory =
  | 'NONE'
  | 'CONFIGURATION_VALIDATION_FAILURE'
  | 'MODEL_LOADING_FAILURE'
  | 'INFERENCE_FAILURE'
  | 'DATASET_FAILURE'
  | 'EVALUATOR_FAILURE'
  | 'INFRASTRUCTURE_FAILURE';

export interface ExperimentWorkloadExecutionInput {
  readonly runId: string;
  readonly repetitionIndex: number;
  readonly manifest: ExperimentManifest;
  readonly effectiveConfig: ExperimentConfigSlice;
}

export interface ExperimentWorkloadAdapter {
  resolveDatasetFingerprint?(datasetVersion: string): Promise<string>;
  executeRag?(input: ExperimentWorkloadExecutionInput): Promise<EvaluationRunReport>;
  executeScheduling?(input: ExperimentWorkloadExecutionInput): Promise<EvaluationRunReport>;
}

export interface ExperimentRepetitionOutcome {
  readonly repetitionIndex: number;
  readonly runId: string;
  readonly ragReport?: EvaluationRunReport;
  readonly schedulingReport?: EvaluationRunReport;
  readonly status: 'COMPLETED' | 'PARTIAL_COMPLETED' | 'FAILED';
  readonly failureCategory: ExperimentFailureCategory;
  readonly errorMessage?: string;
  readonly durationMs: number;
}

export interface ExperimentExecutionRecord {
  readonly experimentId: string;
  readonly experimentName: string;
  readonly workload: ExperimentWorkloadKind;
  readonly state: ExperimentLifecycleState;
  readonly effectiveConfigFingerprint: string;
  readonly datasetVersion: string;
  readonly datasetFingerprint: string;
  readonly applicationCommit: string;
  readonly modelName: string;
  readonly evaluatorVersions: Readonly<Record<string, string>>;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly totalDurationMs: number;
  readonly failureCategory: ExperimentFailureCategory;
  readonly errorMessage?: string;
  readonly repetitions: readonly ExperimentRepetitionOutcome[];
}

export function classifyExperimentFailure(err: unknown): ExperimentFailureCategory {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes('model') && (msg.includes('not found') || msg.includes('load'))) {
    return 'MODEL_LOADING_FAILURE';
  }
  if (msg.includes('dataset') || msg.includes('fingerprint')) {
    return 'DATASET_FAILURE';
  }
  if (msg.includes('evaluator') || msg.includes('judge')) {
    return 'EVALUATOR_FAILURE';
  }
  if (msg.includes('timeout') || msg.includes('inference') || msg.includes('generation')) {
    return 'INFERENCE_FAILURE';
  }
  return 'INFRASTRUCTURE_FAILURE';
}

export function validateExperimentManifestForExecution(
  manifest: ExperimentManifest,
  workload: ExperimentWorkloadKind,
): string | null {
  if (manifest.schemaVersion !== EXPERIMENT_MANIFEST_SCHEMA_VERSION) {
    return `Unsupported manifest schemaVersion '${manifest.schemaVersion}'.`;
  }
  if (
    !manifest.experimentId.trim() ||
    !manifest.datasetVersion.trim() ||
    !manifest.datasetFingerprint.trim()
  ) {
    return 'Manifest requires non-empty experimentId, datasetVersion, and datasetFingerprint.';
  }
  const inf = manifest.effectiveConfig.inferenceConfiguration;
  if (
    !Number.isFinite(inf.temperature) ||
    inf.temperature < 0 ||
    inf.maxTokens <= 0 ||
    inf.contextWindow <= 0 ||
    inf.maxConcurrent <= 0
  ) {
    return 'Invalid inferenceConfiguration bounds.';
  }
  if (workload === 'RAG_ONLY' || workload === 'COMBINED') {
    const ret = manifest.effectiveConfig.retrievalConfiguration;
    if (ret === 'NOT_APPLICABLE' || ret === 'UNKNOWN' || ret.topK <= 0) {
      return 'RAG workload requires valid retrievalConfiguration with topK > 0.';
    }
  }
  if (workload === 'SCHEDULING_ONLY' || workload === 'COMBINED') {
    const sch = manifest.effectiveConfig.schedulingConfiguration;
    if (sch === 'NOT_APPLICABLE' || sch === 'UNKNOWN' || sch.recursionLimit <= 0) {
      return 'Scheduling workload requires valid schedulingConfiguration with recursionLimit > 0.';
    }
  }
  return null;
}

/**
 * Reproducible experiment runner executing RAG, Scheduling, or Combined workloads
 * strictly from an immutable ExperimentManifest without mutating global config or datasets.
 */
export class ReproducibleExperimentRunner {
  constructor(
    private readonly adapter: ExperimentWorkloadAdapter,
    private readonly resultsRepository?: IEvaluationResultsRepository,
    private readonly manifestRepository?: FilesystemExperimentManifestRepository,
  ) {}

  public async runFromManifest(params: {
    readonly manifest: ExperimentManifest;
    readonly workload: ExperimentWorkloadKind;
    readonly repetitions?: number;
    readonly persistManifestIfNew?: boolean;
  }): Promise<ExperimentExecutionRecord> {
    const startedAt = new Date().toISOString();
    const runStart = performance.now();
    const { manifest, workload } = params;
    const repetitionsCount = Math.max(1, params.repetitions ?? 1);

    const validationError = validateExperimentManifestForExecution(manifest, workload);
    if (validationError) {
      return {
        experimentId: manifest.experimentId,
        experimentName: manifest.experimentName,
        workload,
        state: 'VALIDATION_FAILED',
        effectiveConfigFingerprint: manifest.fingerprints.experimentConfigFingerprint,
        datasetVersion: manifest.datasetVersion,
        datasetFingerprint: manifest.datasetFingerprint,
        applicationCommit: String(manifest.sourceProvenance.applicationCommit),
        modelName: manifest.effectiveConfig.modelName,
        evaluatorVersions: manifest.effectiveConfig.evaluatorVersions,
        startedAt,
        completedAt: new Date().toISOString(),
        totalDurationMs: performance.now() - runStart,
        failureCategory: 'CONFIGURATION_VALIDATION_FAILURE',
        errorMessage: validationError,
        repetitions: [],
      };
    }

    if (this.adapter.resolveDatasetFingerprint) {
      try {
        const resolvedFp = await this.adapter.resolveDatasetFingerprint(manifest.datasetVersion);
        if (resolvedFp !== manifest.datasetFingerprint) {
          return {
            experimentId: manifest.experimentId,
            experimentName: manifest.experimentName,
            workload,
            state: 'FAILED',
            effectiveConfigFingerprint: manifest.fingerprints.experimentConfigFingerprint,
            datasetVersion: manifest.datasetVersion,
            datasetFingerprint: manifest.datasetFingerprint,
            applicationCommit: String(manifest.sourceProvenance.applicationCommit),
            modelName: manifest.effectiveConfig.modelName,
            evaluatorVersions: manifest.effectiveConfig.evaluatorVersions,
            startedAt,
            completedAt: new Date().toISOString(),
            totalDurationMs: performance.now() - runStart,
            failureCategory: 'DATASET_FAILURE',
            errorMessage: `Dataset fingerprint mismatch: expected '${manifest.datasetFingerprint}', got '${resolvedFp}'.`,
            repetitions: [],
          };
        }
      } catch (err: unknown) {
        return {
          experimentId: manifest.experimentId,
          experimentName: manifest.experimentName,
          workload,
          state: 'FAILED',
          effectiveConfigFingerprint: manifest.fingerprints.experimentConfigFingerprint,
          datasetVersion: manifest.datasetVersion,
          datasetFingerprint: manifest.datasetFingerprint,
          applicationCommit: String(manifest.sourceProvenance.applicationCommit),
          modelName: manifest.effectiveConfig.modelName,
          evaluatorVersions: manifest.effectiveConfig.evaluatorVersions,
          startedAt,
          completedAt: new Date().toISOString(),
          totalDurationMs: performance.now() - runStart,
          failureCategory: 'DATASET_FAILURE',
          errorMessage: err instanceof Error ? err.message : 'Dataset resolution failed.',
          repetitions: [],
        };
      }
    }

    if (
      params.persistManifestIfNew &&
      this.manifestRepository &&
      !this.manifestRepository.findManifestById(manifest.experimentId)
    ) {
      this.manifestRepository.saveManifest(manifest);
    }

    const repetitions: ExperimentRepetitionOutcome[] = [];
    for (let r = 0; r < repetitionsCount; r++) {
      const repStart = performance.now();
      const runId = `${manifest.experimentId}__r${r + 1}`;
      const execInput: ExperimentWorkloadExecutionInput = {
        runId,
        repetitionIndex: r,
        manifest,
        effectiveConfig: manifest.effectiveConfig,
      };

      try {
        let ragReport: EvaluationRunReport | undefined;
        let schedulingReport: EvaluationRunReport | undefined;

        if (workload === 'RAG_ONLY' || workload === 'COMBINED') {
          if (!this.adapter.executeRag) {
            throw new Error('RAG workload adapter not configured.');
          }
          ragReport = await this.adapter.executeRag(execInput);
          if (this.resultsRepository) {
            await this.resultsRepository.saveRunReport(ragReport);
          }
        }

        if (workload === 'SCHEDULING_ONLY' || workload === 'COMBINED') {
          if (!this.adapter.executeScheduling) {
            throw new Error('Scheduling workload adapter not configured.');
          }
          schedulingReport = await this.adapter.executeScheduling({
            ...execInput,
            runId: workload === 'COMBINED' ? `${runId}_sched` : runId,
          });
          if (this.resultsRepository) {
            await this.resultsRepository.saveRunReport(schedulingReport);
          }
        }

        const hasPartial =
          ragReport?.status === 'PARTIAL_COMPLETED' ||
          schedulingReport?.status === 'PARTIAL_COMPLETED' ||
          (ragReport?.summary.errorCases ?? 0) > 0 ||
          (schedulingReport?.summary.errorCases ?? 0) > 0;

        const hasFailed = ragReport?.status === 'FAILED' || schedulingReport?.status === 'FAILED';

        repetitions.push({
          repetitionIndex: r,
          runId,
          ragReport,
          schedulingReport,
          status: hasFailed ? 'FAILED' : hasPartial ? 'PARTIAL_COMPLETED' : 'COMPLETED',
          failureCategory: hasFailed ? 'INFERENCE_FAILURE' : 'NONE',
          durationMs: performance.now() - repStart,
        });
      } catch (err: unknown) {
        repetitions.push({
          repetitionIndex: r,
          runId,
          status: 'FAILED',
          failureCategory: classifyExperimentFailure(err),
          errorMessage: err instanceof Error ? err.message : 'Experiment repetition failed.',
          durationMs: performance.now() - repStart,
        });
      }
    }

    const completedCount = repetitions.filter((r) => r.status === 'COMPLETED').length;
    const partialCount = repetitions.filter((r) => r.status === 'PARTIAL_COMPLETED').length;
    const failedCount = repetitions.filter((r) => r.status === 'FAILED').length;

    let state: ExperimentLifecycleState = 'FINALIZED';
    let failureCategory: ExperimentFailureCategory = 'NONE';
    if (failedCount === repetitions.length) {
      state = 'FAILED';
      failureCategory = repetitions[0]?.failureCategory ?? 'INFRASTRUCTURE_FAILURE';
    } else if (failedCount > 0 || partialCount > 0) {
      state = 'PARTIAL_COMPLETED';
      failureCategory =
        repetitions.find((r) => r.failureCategory !== 'NONE')?.failureCategory ??
        'EVALUATOR_FAILURE';
    } else if (completedCount === repetitions.length) {
      state = 'FINALIZED';
    }

    return {
      experimentId: manifest.experimentId,
      experimentName: manifest.experimentName,
      workload,
      state,
      effectiveConfigFingerprint: manifest.fingerprints.experimentConfigFingerprint,
      datasetVersion: manifest.datasetVersion,
      datasetFingerprint: manifest.datasetFingerprint,
      applicationCommit: String(manifest.sourceProvenance.applicationCommit),
      modelName: manifest.effectiveConfig.modelName,
      evaluatorVersions: manifest.effectiveConfig.evaluatorVersions,
      startedAt,
      completedAt: new Date().toISOString(),
      totalDurationMs: performance.now() - runStart,
      failureCategory,
      repetitions,
    };
  }
}
