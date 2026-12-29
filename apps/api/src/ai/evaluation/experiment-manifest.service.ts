import {
  computeExperimentFingerprints,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  ExperimentLifecycleState,
  ExperimentManifest,
  ExperimentObservedRuntime,
  ExperimentSourceProvenance,
  ExperimentSubsystem,
  sanitizeManifestRecord,
} from '@kinergy-platform/core';
import { execSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../config/ai.config';

export interface BuildExperimentManifestInput {
  readonly experimentId: string;
  readonly experimentName: string;
  readonly experimentVersion?: string;
  readonly subsystem: ExperimentSubsystem;
  readonly state?: ExperimentLifecycleState;
  readonly datasetVersion: string;
  readonly datasetFingerprint: string;
  readonly aiConfig?: Partial<AiConfiguration>;
  readonly requestedConfig?: Partial<ExperimentConfigSlice>;
  readonly promptVersion: string;
  readonly promptHash?: string;
  readonly evaluatorVersions: Readonly<Record<string, string>>;
  readonly evaluatorConfiguration?: Readonly<Record<string, string | number | boolean | null>>;
  readonly observedRuntime?: Partial<ExperimentObservedRuntime>;
  readonly executionEnvironment?: 'local' | 'test' | 'ci' | 'staging';
  readonly executionSeed?: number;
  readonly workspaceRoot?: string;
}

const GIT_CONTEXT_OVERRIDE_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

function createSanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!GIT_CONTEXT_OVERRIDE_KEYS.has(key.toUpperCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export class ExperimentManifestService {
  public collectSourceProvenance(
    workspaceRoot: string,
    aiConfig: AiConfiguration,
  ): ExperimentSourceProvenance {
    let applicationCommit: string | 'UNKNOWN';
    let applicationDirtyState: boolean | 'UNKNOWN';
    let dirtyFilePaths: string[] = [];

    try {
      const gitEnv = createSanitizedGitEnv();
      applicationCommit = execSync('git rev-parse HEAD', {
        cwd: workspaceRoot,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const statusOut = execSync('git status --porcelain', {
        cwd: workspaceRoot,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const lines = statusOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      applicationDirtyState = lines.length > 0;
      dirtyFilePaths = lines.slice(0, 50).map((l) => l.slice(3).trim());
    } catch {
      applicationCommit = 'UNKNOWN';
      applicationDirtyState = 'UNKNOWN';
    }

    let dependencyLockFingerprint: string | 'UNKNOWN' = 'UNKNOWN';
    const lockPath = path.join(workspaceRoot, 'pnpm-lock.yaml');
    if (fs.existsSync(lockPath)) {
      const lockRaw = fs.readFileSync(lockPath);
      dependencyLockFingerprint = crypto.createHash('sha256').update(lockRaw).digest('hex');
    }

    const packageVersions: Record<string, string> = {};
    const pkgPath = path.join(workspaceRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          dependencies?: Record<string, string>;
        };
        for (const dep of ['@langchain/langgraph', 'langsmith', 'zod']) {
          if (pkg.dependencies?.[dep]) {
            packageVersions[dep] = pkg.dependencies[dep]!;
          }
        }
      } catch {
        // leave empty if unreadable
      }
    }

    return {
      applicationCommit,
      applicationDirtyState,
      dirtyFileCount: dirtyFilePaths.length,
      dirtyFilePaths,
      dependencyLockFingerprint,
      runtimeVersion: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      packageVersions,
      featureFlags: {
        aiEnabled: aiConfig.enabled,
        langgraphEnabled: aiConfig.langgraphEnabled,
        langsmithEnabled: aiConfig.langsmithEnabled,
        langsmithDatasetSyncEnabled: aiConfig.langsmithDatasetSyncEnabled,
        retrievalRerankerEnabled: aiConfig.retrievalRerankerEnabled,
      },
    };
  }

  public buildManifest(input: BuildExperimentManifestInput): ExperimentManifest {
    const cfg: AiConfiguration = { ...DEFAULT_AI_CONFIG, ...input.aiConfig };
    const workspaceRoot = input.workspaceRoot ?? process.cwd();
    const sourceProvenance = this.collectSourceProvenance(workspaceRoot, cfg);

    const effectiveConfig: ExperimentConfigSlice = {
      promptVersion: input.promptVersion,
      promptHash: input.promptHash ?? 'UNKNOWN',
      modelName: cfg.chatModel,
      modelVersion: 'UNKNOWN',
      modelDigest: input.observedRuntime?.modelDigest ?? 'UNKNOWN',
      embeddingModel: input.subsystem === 'rag' ? cfg.embeddingModel : 'NOT_APPLICABLE',
      embeddingModelVersion:
        input.subsystem === 'rag'
          ? (input.observedRuntime?.embeddingModelDigest ?? 'UNKNOWN')
          : 'NOT_APPLICABLE',
      retrievalConfiguration:
        input.subsystem === 'rag'
          ? {
              searchMode: cfg.retrievalSearchMode,
              topK: cfg.retrievalDefaultTopK,
              similarityThreshold: cfg.retrievalSimilarityThreshold,
              semanticCandidateLimit: cfg.retrievalSemanticCandidateLimit,
              keywordCandidateLimit: cfg.retrievalKeywordCandidateLimit,
              rrfConstant: cfg.retrievalRrfConstant,
            }
          : 'NOT_APPLICABLE',
      rerankerConfiguration:
        input.subsystem === 'rag'
          ? {
              enabled: cfg.retrievalRerankerEnabled,
              provider: cfg.retrievalRerankerProvider,
              model: cfg.retrievalRerankerEnabled ? cfg.retrievalRerankerModel : 'NOT_APPLICABLE',
              maxCandidates: cfg.retrievalRerankerMaxCandidates,
              timeoutMs: cfg.retrievalRerankerTimeoutMs,
            }
          : 'NOT_APPLICABLE',
      contextConfiguration:
        input.subsystem === 'rag'
          ? {
              maxContextTokens: cfg.chatContextWindow,
              targetChunkTokens: cfg.targetChunkTokens,
              overlapTokens: cfg.overlapTokens,
              chunkingStrategy: cfg.chunkingStrategy,
            }
          : 'NOT_APPLICABLE',
      inferenceConfiguration: {
        provider: cfg.llmProvider,
        temperature: cfg.chatTemperature,
        maxTokens: cfg.chatMaxTokens,
        contextWindow: cfg.chatContextWindow,
        maxConcurrent: cfg.chatMaxConcurrent,
        timeoutMs: cfg.generationTimeoutMs,
      },
      schedulingConfiguration:
        input.subsystem === 'scheduling'
          ? {
              graphId: 'scheduling.clarification',
              checkpointerProvider: cfg.langgraphCheckpointerProvider,
              recursionLimit: cfg.langgraphRecursionLimit,
              executionTimeoutMs: cfg.langgraphExecutionTimeoutMs,
              maxExtractionAttempts: 2,
            }
          : 'NOT_APPLICABLE',
      evaluatorVersions: { ...input.evaluatorVersions },
      evaluatorConfiguration: sanitizeManifestRecord(input.evaluatorConfiguration ?? {}),
      executionSeed: input.executionSeed ?? 'UNKNOWN',
    };

    const observedRuntime: ExperimentObservedRuntime = {
      modelName: input.observedRuntime?.modelName ?? 'UNKNOWN',
      modelVersion: input.observedRuntime?.modelVersion ?? 'UNKNOWN',
      modelDigest: input.observedRuntime?.modelDigest ?? 'UNKNOWN',
      embeddingModelDigest:
        input.subsystem === 'rag'
          ? (input.observedRuntime?.embeddingModelDigest ?? 'UNKNOWN')
          : 'NOT_APPLICABLE',
      executionSeed: input.observedRuntime?.executionSeed ?? 'UNKNOWN',
      providerReachable: input.observedRuntime?.providerReachable ?? false,
    };

    const fingerprints = computeExperimentFingerprints(effectiveConfig);
    const reproducibilityQualified =
      sourceProvenance.applicationDirtyState === false &&
      sourceProvenance.applicationCommit !== 'UNKNOWN';

    return Object.freeze({
      schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
      experimentId: input.experimentId,
      experimentName: input.experimentName,
      experimentVersion: input.experimentVersion ?? '1.0.0',
      subsystem: input.subsystem,
      state: input.state ?? 'FINALIZED',
      datasetVersion: input.datasetVersion,
      datasetFingerprint: input.datasetFingerprint,
      sourceProvenance,
      requestedConfig: input.requestedConfig ?? {},
      effectiveConfig,
      observedRuntime,
      fingerprints,
      executionEnvironment: input.executionEnvironment ?? 'test',
      executionTimestamp: new Date().toISOString(),
      reproducibilityQualified,
    });
  }
}

/**
 * Immutable filesystem-backed manifest repository following FilesystemEvaluationResultsRepository.
 */
export class FilesystemExperimentManifestRepository {
  constructor(private readonly manifestsDir: string) {}

  public saveManifest(manifest: ExperimentManifest): string {
    fs.mkdirSync(this.manifestsDir, { recursive: true });
    const safeId = manifest.experimentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.manifestsDir, `${safeId}.manifest.json`);
    if (fs.existsSync(filePath)) {
      throw new Error(
        `Immutable experiment manifest '${manifest.experimentId}' already exists at ${filePath}.`,
      );
    }
    fs.writeFileSync(filePath, JSON.stringify(manifest, null, 2), 'utf8');
    return filePath;
  }

  public findManifestById(experimentId: string): ExperimentManifest | null {
    const safeId = experimentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.manifestsDir, `${safeId}.manifest.json`);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as ExperimentManifest;
  }
}
