import {
  canonicalizeManifestJson,
  computeExperimentFingerprints,
  EXPERIMENT_MANIFEST_SCHEMA_VERSION,
  ExperimentConfigSlice,
  sanitizeManifestRecord,
} from '../evaluation/experiment-manifest.contracts';

function makeBaseConfig(): ExperimentConfigSlice {
  return {
    promptVersion: 'v1.0.0',
    promptHash: 'abc123',
    modelName: 'qwen3:4b',
    modelVersion: 'UNKNOWN',
    modelDigest: 'UNKNOWN',
    embeddingModel: 'bge-m3:latest',
    embeddingModelVersion: 'UNKNOWN',
    retrievalConfiguration: {
      searchMode: 'HYBRID',
      topK: 5,
      similarityThreshold: 0.3,
      semanticCandidateLimit: 20,
      keywordCandidateLimit: 20,
      rrfConstant: 60,
    },
    rerankerConfiguration: {
      enabled: false,
      provider: 'mock',
      model: 'NOT_APPLICABLE',
      maxCandidates: 10,
      timeoutMs: 3000,
    },
    contextConfiguration: {
      maxContextTokens: 4096,
      targetChunkTokens: 400,
      overlapTokens: 50,
      chunkingStrategy: 'recursive',
    },
    inferenceConfiguration: {
      provider: 'ollama',
      temperature: 0.2,
      maxTokens: 512,
      contextWindow: 4096,
      maxConcurrent: 1,
      timeoutMs: 30000,
    },
    schedulingConfiguration: 'NOT_APPLICABLE',
    evaluatorVersions: { deterministic_retrieval_metrics: '1.0.0' },
    evaluatorConfiguration: { k: 5 },
    executionSeed: 'UNKNOWN',
  };
}

describe('AI-15.11.2 Experiment Manifest Contracts & Fingerprinting', () => {
  it('produces deterministic canonical JSON and fingerprints independent of key order', () => {
    const a = canonicalizeManifestJson({ b: 2, a: 1, nested: { z: null, a: 'x' } });
    const b = canonicalizeManifestJson({ nested: { a: 'x', z: null }, a: 1, b: 2 });
    expect(a).toBe(b);

    const fp1 = computeExperimentFingerprints(makeBaseConfig());
    const fp2 = computeExperimentFingerprints(makeBaseConfig());
    expect(fp1).toEqual(fp2);
    expect(fp1.schemaVersion).toBe(EXPERIMENT_MANIFEST_SCHEMA_VERSION);
  });

  it('detects single-parameter changes in the affected dimension hash and composite fingerprint', () => {
    const base = makeBaseConfig();
    const modified: ExperimentConfigSlice = {
      ...base,
      inferenceConfiguration: {
        ...base.inferenceConfiguration,
        temperature: 0.0,
      },
    };

    const fpBase = computeExperimentFingerprints(base);
    const fpMod = computeExperimentFingerprints(modified);

    expect(fpMod.inferenceConfigHash).not.toBe(fpBase.inferenceConfigHash);
    expect(fpMod.experimentConfigFingerprint).not.toBe(fpBase.experimentConfigFingerprint);
    expect(fpMod.retrievalConfigHash).toBe(fpBase.retrievalConfigHash);
    expect(fpMod.promptHash).toBe(fpBase.promptHash);
  });

  it('strips secrets and sensitive keys from canonicalized and sanitized records', () => {
    const sanitized = sanitizeManifestRecord({
      topK: 5,
      langsmithApiKey: 'ls_secret_123',
      hmacSecret: 'hmac_abc',
      rawPrompt: 'patient has knee pain',
      clientName: 'Juan',
    });
    expect(sanitized).toEqual({ topK: 5 });

    const canon = canonicalizeManifestJson({
      safeKey: 'ok',
      password: 'hidden',
      authorization: 'Bearer xyz',
    });
    expect(canon).toBe('{"safeKey":"ok"}');
  });
});
