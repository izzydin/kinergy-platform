export const EXPERIMENT_MANIFEST_SCHEMA_VERSION = '1.0.0' as const;

export type ManifestAvailability = 'NOT_APPLICABLE' | 'UNKNOWN';
export type ManifestValue<T> = T | ManifestAvailability;

export type ExperimentSubsystem = 'rag' | 'scheduling';

export type ExperimentLifecycleState =
  | 'DRAFT'
  | 'VALIDATED'
  | 'VALIDATION_FAILED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'PARTIAL_COMPLETED'
  | 'FAILED'
  | 'FINALIZED';

export interface RetrievalConfigSlice {
  readonly searchMode: 'SEMANTIC' | 'KEYWORD' | 'HYBRID';
  readonly topK: number;
  readonly similarityThreshold: number;
  readonly semanticCandidateLimit: number;
  readonly keywordCandidateLimit: number;
  readonly rrfConstant: number;
}

export interface RerankerConfigSlice {
  readonly enabled: boolean;
  readonly provider: string;
  readonly model: ManifestValue<string>;
  readonly maxCandidates: number;
  readonly timeoutMs: number;
}

export interface ContextConfigSlice {
  readonly maxContextTokens: number;
  readonly targetChunkTokens: number;
  readonly overlapTokens: number;
  readonly chunkingStrategy: string;
}

export interface InferenceConfigSlice {
  readonly provider: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly contextWindow: number;
  readonly maxConcurrent: number;
  readonly timeoutMs: number;
}

export interface SchedulingConfigSlice {
  readonly graphId: string;
  readonly checkpointerProvider: string;
  readonly recursionLimit: number;
  readonly executionTimeoutMs: number;
  readonly maxExtractionAttempts: number;
}

export interface ExperimentConfigSlice {
  readonly promptVersion: string;
  readonly promptHash: ManifestValue<string>;
  readonly modelName: string;
  readonly modelVersion: ManifestValue<string>;
  readonly modelDigest: ManifestValue<string>;
  readonly embeddingModel: ManifestValue<string>;
  readonly embeddingModelVersion: ManifestValue<string>;
  readonly retrievalConfiguration: ManifestValue<RetrievalConfigSlice>;
  readonly rerankerConfiguration: ManifestValue<RerankerConfigSlice>;
  readonly contextConfiguration: ManifestValue<ContextConfigSlice>;
  readonly inferenceConfiguration: InferenceConfigSlice;
  readonly schedulingConfiguration: ManifestValue<SchedulingConfigSlice>;
  readonly evaluatorVersions: Readonly<Record<string, string>>;
  readonly evaluatorConfiguration: Readonly<Record<string, string | number | boolean | null>>;
  readonly executionSeed: ManifestValue<number>;
}

export interface ExperimentObservedRuntime {
  readonly modelName: ManifestValue<string>;
  readonly modelVersion: ManifestValue<string>;
  readonly modelDigest: ManifestValue<string>;
  readonly embeddingModelDigest: ManifestValue<string>;
  readonly executionSeed: ManifestValue<number>;
  readonly providerReachable: boolean;
}

export interface ExperimentSourceProvenance {
  readonly applicationCommit: ManifestValue<string>;
  readonly applicationDirtyState: boolean | 'UNKNOWN';
  readonly dirtyFileCount: number;
  readonly dirtyFilePaths: readonly string[];
  readonly dependencyLockFingerprint: ManifestValue<string>;
  readonly runtimeVersion: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
  };
  readonly packageVersions: Readonly<Record<string, string>>;
  readonly featureFlags: Readonly<Record<string, boolean | string | number>>;
}

export interface ExperimentConfigurationFingerprints {
  readonly schemaVersion: typeof EXPERIMENT_MANIFEST_SCHEMA_VERSION;
  readonly promptHash: string;
  readonly retrievalConfigHash: string;
  readonly rerankerConfigHash: string;
  readonly contextConfigHash: string;
  readonly inferenceConfigHash: string;
  readonly schedulingConfigHash: string;
  readonly evaluatorConfigHash: string;
  readonly experimentConfigFingerprint: string;
}

export interface ExperimentManifest {
  readonly schemaVersion: typeof EXPERIMENT_MANIFEST_SCHEMA_VERSION;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly experimentVersion: string;
  readonly subsystem: ExperimentSubsystem;
  readonly state: ExperimentLifecycleState;
  readonly datasetVersion: string;
  readonly datasetFingerprint: string;
  readonly sourceProvenance: ExperimentSourceProvenance;
  readonly requestedConfig: Partial<ExperimentConfigSlice>;
  readonly effectiveConfig: ExperimentConfigSlice;
  readonly observedRuntime: ExperimentObservedRuntime;
  readonly fingerprints: ExperimentConfigurationFingerprints;
  readonly executionEnvironment: 'local' | 'test' | 'ci' | 'staging';
  readonly executionTimestamp: string;
  readonly reproducibilityQualified: boolean;
}

const PROHIBITED_SECRET_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|authorization|credential|raw[_-]?prompt|user[_-]?message|client[_-]?name|patient|clinical|soap)/i;

/**
 * Strips any secret-bearing or sensitive keys from arbitrary metadata/config maps.
 */
export function sanitizeManifestRecord(
  input: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean | null> {
  const clean: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(input).sort()) {
    if (PROHIBITED_SECRET_KEY_PATTERN.test(key)) {
      continue;
    }
    const val = input[key];
    if (
      val === null ||
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      clean[key] = typeof val === 'number' && !Number.isFinite(val) ? null : val;
    }
  }
  return clean;
}

/**
 * Deterministic canonical JSON serializer with sorted keys, explicit null handling,
 * and omission of undefined properties.
 */
export function canonicalizeManifestJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (Array.isArray(v)) return v.map(normalize);
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(obj).sort()) {
        if (PROHIBITED_SECRET_KEY_PATTERN.test(k)) continue;
        if (obj[k] !== undefined) {
          sorted[k] = normalize(obj[k]);
        }
      }
      return sorted;
    }
    return String(v);
  };
  return JSON.stringify(normalize(value));
}

function sha256HexIsomorphic(input: string): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0xd800 || code >= 0xe000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      i++;
      code = 0x10000 + (((code & 0x3ff) << 10) | (input.charCodeAt(i) & 0x3ff));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length + 8) % 64 !== 0) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push(
    (hi >>> 24) & 0xff,
    (hi >>> 16) & 0xff,
    (hi >>> 8) & 0xff,
    hi & 0xff,
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  );
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const rotr = (n: number, x: number): number => (x >>> n) | (x << (32 - n));
  const W = new Array<number>(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let t = 0; t < 16; t++) {
      const i = offset + t * 4;
      W[t] =
        ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0;
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(7, W[t - 15]!) ^ rotr(18, W[t - 15]!) ^ (W[t - 15]! >>> 3);
      const s1 = rotr(17, W[t - 2]!) ^ rotr(19, W[t - 2]!) ^ (W[t - 2]! >>> 10);
      W[t] = (W[t - 16]! + s0 + W[t - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t]! + W[t]!) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0]! + a) >>> 0;
    H[1] = (H[1]! + b) >>> 0;
    H[2] = (H[2]! + c) >>> 0;
    H[3] = (H[3]! + d) >>> 0;
    H[4] = (H[4]! + e) >>> 0;
    H[5] = (H[5]! + f) >>> 0;
    H[6] = (H[6]! + g) >>> 0;
    H[7] = (H[7]! + h) >>> 0;
  }
  return H.map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function sha256CanonicalManifest(value: unknown): string {
  return sha256HexIsomorphic(canonicalizeManifestJson(value));
}

/**
 * Computes per-dimension and composite configuration fingerprints without unstable
 * timestamps, ensuring single-setting changes are isolated and detectable.
 */
export function computeExperimentFingerprints(
  cfg: ExperimentConfigSlice,
): ExperimentConfigurationFingerprints {
  const promptHash = sha256CanonicalManifest({
    promptVersion: cfg.promptVersion,
    promptHash: cfg.promptHash,
  });
  const retrievalConfigHash = sha256CanonicalManifest({
    embeddingModel: cfg.embeddingModel,
    embeddingModelVersion: cfg.embeddingModelVersion,
    retrievalConfiguration: cfg.retrievalConfiguration,
  });
  const rerankerConfigHash = sha256CanonicalManifest(cfg.rerankerConfiguration);
  const contextConfigHash = sha256CanonicalManifest(cfg.contextConfiguration);
  const inferenceConfigHash = sha256CanonicalManifest({
    modelName: cfg.modelName,
    modelVersion: cfg.modelVersion,
    modelDigest: cfg.modelDigest,
    inferenceConfiguration: cfg.inferenceConfiguration,
    executionSeed: cfg.executionSeed,
  });
  const schedulingConfigHash = sha256CanonicalManifest(cfg.schedulingConfiguration);
  const evaluatorConfigHash = sha256CanonicalManifest({
    evaluatorVersions: cfg.evaluatorVersions,
    evaluatorConfiguration: sanitizeManifestRecord(cfg.evaluatorConfiguration),
  });

  const experimentConfigFingerprint = sha256CanonicalManifest({
    schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
    promptHash,
    retrievalConfigHash,
    rerankerConfigHash,
    contextConfigHash,
    inferenceConfigHash,
    schedulingConfigHash,
    evaluatorConfigHash,
  });

  return {
    schemaVersion: EXPERIMENT_MANIFEST_SCHEMA_VERSION,
    promptHash,
    retrievalConfigHash,
    rerankerConfigHash,
    contextConfigHash,
    inferenceConfigHash,
    schedulingConfigHash,
    evaluatorConfigHash,
    experimentConfigFingerprint,
  };
}
