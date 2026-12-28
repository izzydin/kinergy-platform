import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ExperimentManifestService,
  FilesystemExperimentManifestRepository,
} from '../experiment-manifest.service';

describe('AI-15.11.2 ExperimentManifestService & Immutable Persistence', () => {
  const service = new ExperimentManifestService();

  it('separates requested, effective, and observed runtime config and uses UNKNOWN for unavailable runtime values', () => {
    const manifest = service.buildManifest({
      experimentId: 'exp-rag-001',
      experimentName: 'qwen3-temp-0-vs-02',
      subsystem: 'rag',
      datasetVersion: '1.0.0',
      datasetFingerprint: 'sha256-dataset-1',
      aiConfig: { chatTemperature: 0.0, chatModel: 'qwen3:4b' },
      requestedConfig: { modelName: 'qwen3:4b' },
      promptVersion: 'kinergy-rag-v1',
      evaluatorVersions: { deterministic_retrieval_metrics: '1.0.0' },
      workspaceRoot: process.cwd(),
    });

    expect(manifest.requestedConfig.modelName).toBe('qwen3:4b');
    expect(manifest.effectiveConfig.inferenceConfiguration.temperature).toBe(0.0);
    expect(manifest.effectiveConfig.schedulingConfiguration).toBe('NOT_APPLICABLE');
    expect(manifest.observedRuntime.modelDigest).toBe('UNKNOWN');
    expect(manifest.observedRuntime.executionSeed).toBe('UNKNOWN');
    expect(manifest.sourceProvenance.runtimeVersion.nodeVersion).toBe(process.version);
    expect(JSON.stringify(manifest)).not.toContain('langsmithApiKey');
    expect(JSON.stringify(manifest)).not.toContain('langsmithHmacSecret');
  });

  it('marks reproducibilityQualified false when working tree is dirty or commit unavailable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinergy-manifest-nogit-'));
    try {
      const manifest = service.buildManifest({
        experimentId: 'exp-dirty-001',
        experimentName: 'no-git-test',
        subsystem: 'scheduling',
        datasetVersion: '1.0.0',
        datasetFingerprint: 'sha256-sched-1',
        promptVersion: 'v1',
        evaluatorVersions: { deterministic_scheduling_intent: '1.0.0' },
        workspaceRoot: tmpDir,
      });

      expect(manifest.sourceProvenance.applicationCommit).toBe('UNKNOWN');
      expect(manifest.reproducibilityQualified).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces immutable persistence in FilesystemExperimentManifestRepository', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinergy-manifest-store-'));
    try {
      const repo = new FilesystemExperimentManifestRepository(tmpDir);
      const manifest = service.buildManifest({
        experimentId: 'exp-imm-001',
        experimentName: 'immutability-test',
        subsystem: 'rag',
        datasetVersion: '1.0.0',
        datasetFingerprint: 'sha256-1',
        promptVersion: 'v1',
        evaluatorVersions: { deterministic_retrieval_metrics: '1.0.0' },
      });

      const savedPath = repo.saveManifest(manifest);
      expect(fs.existsSync(savedPath)).toBe(true);
      expect(repo.findManifestById('exp-imm-001')?.experimentId).toBe('exp-imm-001');

      // Second save for same experimentId must throw
      expect(() => repo.saveManifest(manifest)).toThrow(/already exists/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
