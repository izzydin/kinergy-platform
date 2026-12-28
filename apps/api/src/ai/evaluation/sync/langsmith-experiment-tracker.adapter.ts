import { ExperimentManifest } from '@kinergy-platform/core';
import { Logger } from '@nestjs/common';
import { Client } from 'langsmith';
import { validateMetadataField } from '../../observability/langsmith-metadata.schema';
import { ExperimentExecutionRecord } from '../reproducible-experiment.runner';
import { computeDeterministicUuidV5 } from './dataset-fingerprint.service';

export interface LangSmithExperimentTrackerConfig {
  readonly enabled: boolean;
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly fetchImplementation?: typeof fetch;
}

export interface LangSmithExperimentExportResult {
  readonly status: 'EXPORTED' | 'SKIPPED' | 'FAILED_SAFE';
  readonly experimentId: string;
  readonly langsmithProjectId?: string;
  readonly langsmithProjectName?: string;
  readonly exportedMetadata: Readonly<Record<string, string | number | boolean>>;
  readonly reason?: string;
}

/**
 * Publishes AI-15.11 ExperimentManifest and AI-12 ExperimentExecutionRecord provenance
 * to LangSmith using langsmith@0.14.6 createProject({ upsert: true }) and updateProject().
 *
 * Guarantees:
 * - AI-12 remains canonical; local execution never requires LangSmith.
 * - Export failures are bounded and never invalidate AI-12 results.
 * - Only AI-15.6 allowlisted metadata keys leave the boundary (zero PII/secrets/prompts).
 */
export class LangSmithExperimentTrackerAdapter {
  private readonly logger = new Logger(LangSmithExperimentTrackerAdapter.name);

  constructor(private readonly config: LangSmithExperimentTrackerConfig) {}

  public buildAllowlistedMetadata(
    manifest: ExperimentManifest,
    record: ExperimentExecutionRecord,
  ): Readonly<Record<string, string | number | boolean>> {
    const ret = manifest.effectiveConfig.retrievalConfiguration;
    const rerank = manifest.effectiveConfig.rerankerConfiguration;
    const candidates: Record<string, unknown> = {
      subsystem: 'evaluation',
      operation: 'eval.run',
      environment: manifest.executionEnvironment,
      eval_run_id: record.experimentId,
      eval_dataset_id: manifest.datasetVersion,
      model: manifest.effectiveConfig.modelName,
      prompt_version: manifest.effectiveConfig.promptVersion,
      ...(ret !== 'NOT_APPLICABLE' && ret !== 'UNKNOWN'
        ? { search_mode: ret.searchMode, top_k: ret.topK }
        : {}),
      ...(rerank !== 'NOT_APPLICABLE' && rerank !== 'UNKNOWN'
        ? { reranking_enabled: rerank.enabled }
        : {}),
    };

    const allowlisted: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(candidates)) {
      const safe = validateMetadataField(k, v);
      if (safe !== undefined) {
        allowlisted[k] = safe;
      }
    }
    return allowlisted;
  }

  public async trackExperiment(params: {
    readonly manifest: ExperimentManifest;
    readonly record: ExperimentExecutionRecord;
    readonly referenceDatasetId?: string;
    readonly rootRunId?: string;
    readonly aggregateScores?: Readonly<Record<string, number>>;
  }): Promise<LangSmithExperimentExportResult> {
    const { manifest, record } = params;
    const exportedMetadata = this.buildAllowlistedMetadata(manifest, record);

    if (!this.config.enabled || !this.config.apiKey?.trim()) {
      return {
        status: 'SKIPPED',
        experimentId: manifest.experimentId,
        exportedMetadata,
        reason: !this.config.enabled ? 'LANGSMITH_DISABLED' : 'MISSING_API_KEY',
      };
    }

    const projectName = `kinergy-exp-${manifest.experimentId}`;
    const safeDescription = [
      `experimentId=${manifest.experimentId}`,
      `configFingerprint=${manifest.fingerprints.experimentConfigFingerprint}`,
      `datasetFingerprint=${manifest.datasetFingerprint}`,
      `commit=${String(manifest.sourceProvenance.applicationCommit)}`,
      `state=${record.state}`,
    ].join(' | ');

    const client = new Client({
      apiKey: this.config.apiKey,
      apiUrl: this.config.endpoint ?? 'https://api.smith.langchain.com',
      timeout_ms: this.config.timeoutMs ?? 5000,
      callerOptions: { maxRetries: this.config.maxRetries ?? 1 },
      ...(this.config.fetchImplementation
        ? { fetchImplementation: this.config.fetchImplementation }
        : {}),
    });

    const timeoutMs = this.config.timeoutMs ?? 5000;
    const maxAttempts = Math.max(1, 1 + (this.config.maxRetries ?? 1));
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('LangSmithRequestTimeout')), timeoutMs);
        });

        const exportWork = (async () => {
          const session = await client.createProject({
            projectName,
            description: safeDescription,
            metadata: exportedMetadata,
            upsert: true,
            ...(params.referenceDatasetId ? { referenceDatasetId: params.referenceDatasetId } : {}),
            numRepetitions: record.repetitions.length,
            evaluatorKeys: Object.keys(manifest.effectiveConfig.evaluatorVersions),
          });

          await client.updateProject(session.id, {
            endTime: record.completedAt,
            metadata: exportedMetadata,
          });

          if (params.rootRunId && params.aggregateScores) {
            for (const [metricKey, score] of Object.entries(params.aggregateScores)) {
              const feedbackId = computeDeterministicUuidV5(
                manifest.fingerprints.experimentConfigFingerprint,
                `${record.experimentId}::${metricKey}`,
              );
              await client.createFeedback({
                runId: params.rootRunId,
                sessionId: session.id,
                key: metricKey,
                score,
                feedbackId,
              });
            }
          }
          return session;
        })();

        const session = await Promise.race([exportWork, timeoutPromise]);
        if (timer) clearTimeout(timer);

        return {
          status: 'EXPORTED',
          experimentId: manifest.experimentId,
          langsmithProjectId: session.id,
          langsmithProjectName: projectName,
          exportedMetadata,
        };
      } catch (err: unknown) {
        if (timer) clearTimeout(timer);
        if (attempt === maxAttempts - 1) {
          const errName = err instanceof Error ? err.name : 'Error';
          this.logger.warn(`LangSmith experiment export failed safely (${errName}).`);
          return {
            status: 'FAILED_SAFE',
            experimentId: manifest.experimentId,
            exportedMetadata,
            reason: `LANGSMITH_EXPORT_FAILED:${errName}`,
          };
        }
      }
    }

    return {
      status: 'FAILED_SAFE',
      experimentId: manifest.experimentId,
      exportedMetadata,
      reason: 'LANGSMITH_EXPORT_FAILED',
    };
  }
}
