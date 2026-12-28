import { ExperimentManifestService } from '../../experiment-manifest.service';
import { ExperimentExecutionRecord } from '../../reproducible-experiment.runner';
import { LangSmithExperimentTrackerAdapter } from '../langsmith-experiment-tracker.adapter';

describe('AI-15.11.5 LangSmithExperimentTrackerAdapter', () => {
  const manifestService = new ExperimentManifestService();
  const manifest = manifestService.buildManifest({
    experimentId: 'exp-ls-track-001',
    experimentName: 'ls-track-test',
    subsystem: 'rag',
    datasetVersion: '1.0.0',
    datasetFingerprint: 'sha256-ds-1',
    aiConfig: { chatModel: 'qwen3:4b', retrievalSearchMode: 'HYBRID', retrievalDefaultTopK: 5 },
    promptVersion: 'v1',
    evaluatorVersions: { deterministic_retrieval_metrics: '1.0.0' },
  });

  const record: ExperimentExecutionRecord = {
    experimentId: manifest.experimentId,
    experimentName: manifest.experimentName,
    workload: 'RAG_ONLY',
    state: 'FINALIZED',
    effectiveConfigFingerprint: manifest.fingerprints.experimentConfigFingerprint,
    datasetVersion: manifest.datasetVersion,
    datasetFingerprint: manifest.datasetFingerprint,
    applicationCommit: String(manifest.sourceProvenance.applicationCommit),
    modelName: manifest.effectiveConfig.modelName,
    evaluatorVersions: manifest.effectiveConfig.evaluatorVersions,
    startedAt: '2026-12-28T12:00:00.000Z',
    completedAt: '2026-12-28T12:00:05.000Z',
    totalDurationMs: 5000,
    failureCategory: 'NONE',
    repetitions: [],
  };

  it('returns SKIPPED without network calls when LangSmith is disabled or API key missing', async () => {
    const fetchSpy = jest.fn();
    const adapter = new LangSmithExperimentTrackerAdapter({
      enabled: false,
      fetchImplementation: fetchSpy as unknown as typeof fetch,
    });

    const res = await adapter.trackExperiment({ manifest, record });
    expect(res.status).toBe('SKIPPED');
    expect(res.reason).toBe('LANGSMITH_DISABLED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('exports allowlisted metadata idempotently via upsert:true against mock LangSmith REST API', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/info')) {
        return new Response(JSON.stringify({ version: '0.14.6' }), { status: 200 });
      }
      if (url.includes('/sessions') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ id: 'ls-proj-uuid-1', name: 'kinergy-exp-exp-ls-track-001' }),
          { status: 200 },
        );
      }
      if (url.includes('/sessions/') && init?.method === 'PATCH') {
        return new Response(
          JSON.stringify({ id: 'ls-proj-uuid-1', name: 'kinergy-exp-exp-ls-track-001' }),
          { status: 200 },
        );
      }
      if (url.includes('/feedback') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'fb-1', key: 'ndcg' }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const adapter = new LangSmithExperimentTrackerAdapter({
      enabled: true,
      apiKey: 'ls-test-key',
      fetchImplementation: mockFetch,
    });

    const res = await adapter.trackExperiment({
      manifest,
      record,
      referenceDatasetId: 'ds-uuid-1',
      rootRunId: 'run-uuid-1',
      aggregateScores: { chunk_ndcg_at_5: 0.91 },
    });

    expect(res.status).toBe('EXPORTED');
    expect(res.langsmithProjectId).toBe('ls-proj-uuid-1');
    expect(res.exportedMetadata['eval_run_id']).toBe('exp-ls-track-001');
    expect(JSON.stringify(res)).not.toContain('ls-test-key');
    expect(calls.some((c) => c.includes('/sessions'))).toBe(true);
  });

  it('isolates LangSmith API outages as FAILED_SAFE without invalidating AI-12 results', async () => {
    const failingFetch: typeof fetch = (async () => {
      throw new Error('Network unreachable');
    }) as unknown as typeof fetch;

    const adapter = new LangSmithExperimentTrackerAdapter({
      enabled: true,
      apiKey: 'ls-test-key',
      timeoutMs: 250,
      maxRetries: 0,
      fetchImplementation: failingFetch,
    });

    const res = await adapter.trackExperiment({ manifest, record });
    expect(res.status).toBe('FAILED_SAFE');
    expect(res.reason).toContain('LANGSMITH_EXPORT_FAILED');
  }, 15000);
});
