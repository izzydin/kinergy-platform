import { existsSync } from 'node:fs';
import { ControlledFailureInjector, InjectableFailureKind } from './controlled-failure-injector';
import {
  assertCheckpointIsolated,
  assertCorrelationConsistency,
  assertMetricIncremented,
  assertSanitizedOutboundPayloads,
  assertToolCallRecorded,
  assertTraceHierarchy,
} from './e2e-evidence-helpers';
import { createE2eTestEnvironment, resolveProfileRequirements } from './e2e-test-environment';
import {
  createSyntheticRagFixtures,
  createSyntheticSchedulingFixtures,
} from './synthetic-ai-fixtures';

describe('AI-15.13.2 — Shared E2E Test Infrastructure and Fixtures', () => {
  it('creates synthetic RAG and Scheduling fixtures without real PII and cleans up temp resources', () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE' });
    const tempDir = env.tempDir;
    expect(existsSync(tempDir)).toBe(true);

    const rag = createSyntheticRagFixtures({ tenantId: env.tenantId, runId: env.testRunId });
    const sched = createSyntheticSchedulingFixtures({
      tenantId: env.tenantId,
      facilityId: env.facilityId,
      runId: env.testRunId,
      threadId: env.threadId,
    });

    expect(rag.documents[0]?.tenantId).toBe(env.tenantId);
    expect(rag.supportedMatch.expectedChunkIds).toEqual([rag.documents[0]?.chunkId]);
    expect(sched.appointment.initialStatus).toBe('SCHEDULED');
    expect(sched.appointment.allowedNextOnCheckIn).toBe('CHECKED_IN');
    expect(sched.appointment.allowedNextOnStart).toBe('IN_PROGRESS');

    env.cleanup();
    expect(existsSync(tempDir)).toBe(false);
    expect(env.checkpoints.size).toBe(0);
    expect(env.toolCalls).toHaveLength(0);
  });

  it('enforces tenant and checkpoint isolation across parallel E2E environments', async () => {
    const [envA, envB] = await Promise.all([
      Promise.resolve(createE2eTestEnvironment()),
      Promise.resolve(createE2eTestEnvironment()),
    ]);

    try {
      envA.checkpoints.set(envA.threadId, { phase: 'NEEDS_CLARIFICATION', owner: envA.tenantId });
      envB.checkpoints.set(envB.threadId, { phase: 'AWAITING_CONFIRMATION', owner: envB.tenantId });

      assertCheckpointIsolated(envA, envB);
    } finally {
      envA.cleanup();
      envB.cleanup();
    }
  });

  it('supports scoped deterministic failure injection for all 10 failure modes without leaking across tests', () => {
    const injector = new ControlledFailureInjector();
    const allFailures: InjectableFailureKind[] = [
      'EMBEDDING_FAILURE',
      'VECTOR_RETRIEVAL_FAILURE',
      'FULLTEXT_RETRIEVAL_FAILURE',
      'RERANKER_FAILURE',
      'LLM_TIMEOUT',
      'TOOL_EXECUTION_FAILURE',
      'DATABASE_FAILURE',
      'CHECKPOINT_FAILURE',
      'LANGSMITH_DELIVERY_FAILURE',
      'INVALID_LANGSMITH_CREDENTIALS',
    ];

    for (const kind of allFailures) {
      injector.inject(kind, { once: true });
      expect(injector.hasActiveRule(kind)).toBe(true);
      expect(() => injector.maybeThrow(kind)).toThrow(kind);
      // One-shot rule automatically clears after throwing
      expect(injector.hasActiveRule(kind)).toBe(false);
    }

    injector.inject('DATABASE_FAILURE', { once: false });
    expect(() => injector.maybeThrow('DATABASE_FAILURE')).toThrow();
    injector.clear();
    expect(injector.hasActiveRule('DATABASE_FAILURE')).toBe(false);
  });

  it('configures profile requirements and excludes LangSmith secrets by default', async () => {
    expect(resolveProfileRequirements('FAST_ACCEPTANCE')).toEqual({
      profile: 'FAST_ACCEPTANCE',
      requiresDatabase: false,
      requiresOllama: false,
      requiresLangSmith: false,
    });
    expect(resolveProfileRequirements('FULL_INTEGRATION').requiresDatabase).toBe(true);
    expect(resolveProfileRequirements('MODEL_BACKED').requiresOllama).toBe(true);

    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE' });
    try {
      expect(env.envConfig['AI_LANGSMITH_ENABLED']).toBe('false');
      expect(env.envConfig['AI_LANGSMITH_INPUTS_ENABLED']).toBe('false');
      expect(env.envConfig['AI_LANGSMITH_OUTPUTS_ENABLED']).toBe('false');
      expect(env.envConfig['AI_LANGSMITH_API_KEY']).toBeUndefined();

      await env.fetchCapture('https://api.smith.example.invalid/runs', {
        body: JSON.stringify({ run: 'rag.execute', tenantHash: 'sha256_abc' }),
      });

      assertSanitizedOutboundPayloads(env.outboundTelemetry, ['SYNTH_CLIENT_MARKER']);
      assertTraceHierarchy(
        [
          { name: 'rag.execute', traceId: 'tr-1', status: 'SUCCESS' },
          { name: 'rag.llm.generate', traceId: 'tr-1', parentRunId: 'r-1', status: 'SUCCESS' },
        ],
        'rag.execute',
        ['rag.llm.generate'],
      );
      assertCorrelationConsistency(
        [
          { name: 'rag.execute', traceId: 'tr-1', status: 'SUCCESS' },
          { name: 'rag.llm.generate', traceId: 'tr-1', parentRunId: 'r-1', status: 'SUCCESS' },
        ],
        'tr-1',
      );

      env.toolCalls.push({
        toolName: 'check_appointment_availability',
        args: { serviceId: 'syn-svc-1' },
        status: 'SUCCESS',
      });
      assertToolCallRecorded(env, 'check_appointment_availability', { serviceId: 'syn-svc-1' });

      env.metricsCounters.set('rag_requests_total', 1);
      assertMetricIncremented(env, 'rag_requests_total', 1);
    } finally {
      env.cleanup();
    }
  });
});
