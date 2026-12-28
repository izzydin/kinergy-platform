import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Client } from 'langsmith';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { type AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { Ai12DatasetMapperService } from './ai12-dataset-mapper.service';
import { DatasetFingerprintService } from './dataset-fingerprint.service';
import {
  CanonicalDatasetBundle,
  DATASET_SYNC_MAPPING_VERSION,
  DatasetSyncReport,
  IAiDatasetSyncPort,
} from './dataset-sync.contracts';

export interface LangSmithDatasetSyncAdapterOptions {
  readonly fetchImplementation?: typeof fetch;
}

@Injectable()
export class LangSmithDatasetSyncAdapter implements IAiDatasetSyncPort {
  private readonly logger = new Logger(LangSmithDatasetSyncAdapter.name);
  private readonly config: AiConfiguration;
  private readonly fingerprintService = new DatasetFingerprintService();
  private readonly mapper = new Ai12DatasetMapperService();
  private readonly fetchImpl?: typeof fetch;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
    @Optional()
    options?: LangSmithDatasetSyncAdapterOptions,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.fetchImpl = options?.fetchImplementation;
  }

  public isEnabled(): boolean {
    const globallyDisabled = process.env['OBSERVABILITY_ENABLED'] === 'false';
    const hasApiKey = Boolean(
      this.config.langsmithApiKey && this.config.langsmithApiKey.trim().length > 0,
    );
    return Boolean(this.config.langsmithDatasetSyncEnabled && !globallyDisabled && hasApiKey);
  }

  public async syncDataset(
    bundle: CanonicalDatasetBundle,
    options?: { readonly dryRun?: boolean; readonly mappingVersion?: string },
  ): Promise<DatasetSyncReport> {
    const mappingVersion = options?.mappingVersion ?? DATASET_SYNC_MAPPING_VERSION;
    const { manifest } = this.fingerprintService.buildVersionManifest(bundle, { mappingVersion });
    const { eligibleExamples, excludedCases } = this.mapper.mapAndValidate(
      bundle,
      manifest.datasetVersionFingerprint,
      mappingVersion,
    );

    const updatedManifest = {
      ...manifest,
      eligibleCount: eligibleExamples.length,
      excludedCount: excludedCases.length,
    };

    if (options?.dryRun) {
      return {
        status: 'DRY_RUN_PLANNED',
        manifest: updatedManifest,
        createdExamples: 0,
        skippedExamples: eligibleExamples.length,
        excludedCaseIds: excludedCases.map((e) => e.caseId),
        failedCaseIds: [],
      };
    }

    if (!this.isEnabled()) {
      return {
        status: 'SKIPPED_DISABLED',
        manifest: updatedManifest,
        createdExamples: 0,
        skippedExamples: eligibleExamples.length,
        excludedCaseIds: excludedCases.map((e) => e.caseId),
        failedCaseIds: [],
      };
    }

    try {
      const client = new Client({
        apiUrl: this.config.langsmithEndpoint,
        apiKey: this.config.langsmithApiKey,
        timeout_ms: this.config.langsmithTimeoutMs,
        callerOptions: { maxRetries: this.config.langsmithMaxRetries },
        ...(this.fetchImpl ? { fetchImplementation: this.fetchImpl } : {}),
      });

      const exists = await client.hasDataset({ datasetName: updatedManifest.remoteDatasetName });
      const remoteDataset = exists
        ? await client.readDataset({ datasetName: updatedManifest.remoteDatasetName })
        : await client.createDataset(updatedManifest.remoteDatasetName, {
            description: `Canonical AI-12 snapshot (${updatedManifest.datasetId} v${updatedManifest.canonicalVersion})`,
            dataType: 'kv',
            metadata: {
              dataset_id: updatedManifest.datasetId,
              canonical_version: updatedManifest.canonicalVersion,
              mapping_version: updatedManifest.mappingVersion,
              dataset_fingerprint: updatedManifest.datasetFingerprint,
              dataset_version_fingerprint: updatedManifest.datasetVersionFingerprint,
            },
          });

      const existingIds = new Set<string>();
      for await (const ex of client.listExamples({ datasetId: remoteDataset.id })) {
        if (ex.id) {
          existingIds.add(ex.id);
        }
      }

      const toCreate = eligibleExamples.filter((ex) => !existingIds.has(ex.externalExampleId));
      const batchSize = 5;
      let createdExamples = 0;
      const failedCaseIds: string[] = [];

      for (let i = 0; i < toCreate.length; i += batchSize) {
        const batch = toCreate.slice(i, i + batchSize);
        try {
          await Promise.all(
            batch.map((ex) =>
              client.createExample({
                id: ex.externalExampleId,
                dataset_id: remoteDataset.id,
                inputs: ex.inputs,
                outputs: ex.outputs,
                metadata: ex.metadata,
              }),
            ),
          );
          createdExamples += batch.length;
        } catch (batchErr: unknown) {
          const batchErrName = batchErr instanceof Error ? batchErr.name : 'UnknownError';
          this.logger.warn(`LangSmith dataset batch sync interrupted (${batchErrName}).`);
          for (let j = i; j < toCreate.length; j += 1) {
            failedCaseIds.push(toCreate[j]!.caseId);
          }
          return {
            status: createdExamples > 0 ? 'PARTIAL' : 'FAILED',
            manifest: updatedManifest,
            createdExamples,
            skippedExamples: eligibleExamples.length - toCreate.length,
            excludedCaseIds: excludedCases.map((e) => e.caseId),
            failedCaseIds,
            errorCode: 'LANGSMITH_DATASET_BATCH_SYNC_FAILED',
            safeMessage: `Dataset batch synchronization interrupted (${batchErrName}).`,
          };
        }
      }

      return {
        status: createdExamples > 0 ? 'SYNCED_CREATED' : 'SYNCED_UNCHANGED',
        manifest: updatedManifest,
        createdExamples,
        skippedExamples: eligibleExamples.length - toCreate.length,
        excludedCaseIds: excludedCases.map((e) => e.caseId),
        failedCaseIds: [],
      };
    } catch (error: unknown) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(`LangSmith dataset sync failed safely (${errorName}).`);
      return {
        status: 'FAILED',
        manifest: updatedManifest,
        createdExamples: 0,
        skippedExamples: 0,
        excludedCaseIds: excludedCases.map((e) => e.caseId),
        failedCaseIds: eligibleExamples.map((e) => e.caseId),
        errorCode: 'LANGSMITH_DATASET_SYNC_FAILED',
        safeMessage: `Dataset synchronization failed (${errorName}).`,
      };
    }
  }
}
