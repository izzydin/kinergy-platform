import { IGenerateGroundedAnswerUseCase, RAGTurnExecutionCommand } from '@kinergy-platform/core';
import { validateEnv } from '../../../config/env.validation';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { InMemoryLangGraphCheckpointerAdapter } from '../adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { InvalidGraphExecutionConfigException } from '../errors/langgraph-runtime.exceptions';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingRoutingClassifierService } from '../services/scheduling-routing-classifier.service';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';

describe('AI-14.4.2 — Canary Isolation & Rollout Controls', () => {
  const validProdBaseEnv = {
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://kinergy_app:prod_secret_val@db.internal:5432/kinergy_prod?sslmode=require',
    JWT_ACCESS_SECRET: 'custom-prod-access-secret-minimum-32-chars-val!',
    JWT_REFRESH_SECRET: 'custom-prod-refresh-secret-minimum-32-chars-val!',
    CORS_ORIGINS: 'https://app.kinergy.example',
    AI_ENABLED: 'true',
    AI_PREVIEW_TOKEN_SECRET: 'custom-prod-preview-secret-minimum-32-chars-val!',
    AI_OLLAMA_BASE_URL: 'https://ollama.internal:11434',
    AI_EMBEDDING_DIMENSIONS: '1024',
  };

  it('defaults AI_LANGGRAPH_ENABLED to false and rejects unsafe production checkpointer or wildcard allowlists', () => {
    const parsed = validateEnv(validProdBaseEnv);
    expect(parsed.AI_LANGGRAPH_ENABLED).toBe(false);

    expect(() =>
      validateEnv({
        ...validProdBaseEnv,
        DATABASE_URL: 'postgresql://kinergy_app:prod_secret_val@db.internal:5432/kinergy_prod',
      }),
    ).toThrow(/sslmode=require/i);

    expect(() =>
      validateEnv({ ...validProdBaseEnv, LANGGRAPH_CHECKPOINTER_PROVIDER: 'memory' }),
    ).toThrow(/cannot be "memory" in production/i);

    expect(() =>
      validateEnv({ ...validProdBaseEnv, AI_LANGGRAPH_CANARY_TENANT_IDS: 'tenant-1,*' }),
    ).toThrow(/Wildcard "\*" is prohibited/i);

    expect(() => validateEnv({ ...validProdBaseEnv, AI_LANGGRAPH_CANARY_USER_IDS: '*' })).toThrow(
      /Wildcard "\*" is prohibited/i,
    );
  });

  it('enforces server-side tenant and user allowlists fail-closed in LangGraphRuntimeAdapter', () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();

    const disabledRuntime = new LangGraphRuntimeAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: false,
        langgraphCanaryTenantIds: ['tenant-canary'],
      },
      checkpointer,
    );
    expect(
      disabledRuntime.isEnabledForContext({ tenantId: 'tenant-canary', actorId: 'user-1' }),
    ).toBe(false);

    const tenantScopedRuntime = new LangGraphRuntimeAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
        langgraphCanaryTenantIds: ['tenant-canary'],
        langgraphCanaryUserIds: ['user-pilot'],
      },
      checkpointer,
    );
    expect(
      tenantScopedRuntime.isEnabledForContext({ tenantId: 'tenant-canary', actorId: 'user-pilot' }),
    ).toBe(true);
    expect(
      tenantScopedRuntime.isEnabledForContext({ tenantId: 'tenant-other', actorId: 'user-pilot' }),
    ).toBe(false);
    expect(
      tenantScopedRuntime.isEnabledForContext({ tenantId: 'tenant-canary', actorId: 'user-other' }),
    ).toBe(false);
    expect(tenantScopedRuntime.isEnabledForContext({ tenantId: '', actorId: 'user-pilot' })).toBe(
      false,
    );
    expect(tenantScopedRuntime.isEnabledForContext({})).toBe(false);

    const openCanaryRuntime = new LangGraphRuntimeAdapter(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
      },
      checkpointer,
    );
    expect(openCanaryRuntime.isEnabledForContext({ tenantId: 'any-tenant', actorId: 'u1' })).toBe(
      true,
    );
  });

  it('routes non-canary NL turns to ordinary RAG and blocks forged schedulingAction metadata', async () => {
    const ragExecute = jest.fn().mockResolvedValue({
      answer: 'Respuesta RAG ordinaria.',
      grounded: true,
      sources: [],
      metadata: { model: 'qwen3:4b', retrievalCount: 1, latencyMs: 100, finishReason: 'stop' },
    });
    const ragOrchestrator = { execute: ragExecute } as unknown as IGenerateGroundedAnswerUseCase;

    const router = {
      isSchedulingEnabled: jest.fn().mockReturnValue(true),
      isSchedulingEnabledForContext: jest.fn(
        (ctx: { tenantId?: string | null }) => ctx.tenantId === 'tenant-canary',
      ),
      inspectActiveWorkflow: jest
        .fn()
        .mockResolvedValue({ hasActiveWorkflow: false, activePhase: null }),
      executeSchedulingTurn: jest.fn().mockResolvedValue({
        outcome: 'SUCCESS',
        content: 'Agendamiento canary',
        isGrounded: false,
        sources: [],
        metadata: { model: 'langgraph-scheduling', retrievalCount: 0, latencyMs: 50 },
      }),
    } as unknown as SchedulingTurnRouterService;

    const classifier = {
      classifyTurn: jest.fn().mockResolvedValue({
        category: 'SCHEDULING',
        intent: 'CHECK_AVAILABILITY',
        source: 'llm',
      }),
    } as unknown as SchedulingRoutingClassifierService;

    const adapter = new RAGTurnPipelineAdapter(ragOrchestrator, router, classifier);

    const baseCommand = (
      tenantId: string,
      metadata?: Record<string, unknown>,
    ): RAGTurnExecutionCommand => ({
      conversationId: 'conv-1',
      turnId: 'turn-1',
      attemptId: 'att-1',
      attemptNumber: 1,
      userMessageId: 'msg-1',
      tenantId,
      userPrompt: 'Quiero agendar una cita',
      canonicalHistory: [],
      actorContext: { userId: 'user-1', roles: ['RECEPTIONIST'], permissions: [] },
      userMessageMetadata: metadata,
    });

    // 1. Non-canary NL turn -> ordinary RAG, zero scheduling calls
    const nonCanaryNl = await adapter.executeTurn(baseCommand('tenant-prod-general'));
    expect(nonCanaryNl.outcome).toBe('SUCCESS');
    expect(nonCanaryNl.content).toBe('Respuesta RAG ordinaria.');
    expect(ragExecute).toHaveBeenCalledTimes(1);
    expect(router.inspectActiveWorkflow).not.toHaveBeenCalled();
    expect(classifier.classifyTurn).not.toHaveBeenCalled();

    // 2. Non-canary forged structured action -> fail closed, zero LangGraph execution
    const forgedAction = await adapter.executeTurn(
      baseCommand('tenant-prod-general', {
        schedulingAction: { type: 'CONFIRM_OPERATION', operationId: 'op-1' },
      }),
    );
    expect(forgedAction.outcome).toBe('FAILED');
    expect(forgedAction.errorCode).toBe('SCHEDULING_UNAVAILABLE');
    expect(router.executeSchedulingTurn).not.toHaveBeenCalled();

    // 3. Canary tenant NL turn -> routed to scheduling
    const canaryNl = await adapter.executeTurn(baseCommand('tenant-canary'));
    expect(canaryNl.content).toBe('Agendamiento canary');
    expect(router.inspectActiveWorkflow).toHaveBeenCalledTimes(1);
    expect(router.executeSchedulingTurn).toHaveBeenCalledTimes(1);
  });

  it('rejects direct LangGraphExecutionService execution for non-canary or disabled contexts', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const config: AiConfiguration = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCanaryTenantIds: ['tenant-canary'],
    };
    const runtime = new LangGraphRuntimeAdapter(config, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer, []);
    const execService = new LangGraphExecutionService(config, runtime, registry);

    await expect(
      execService.execute({
        graphId: 'scheduling.clarification',
        threadId: 'conv-1',
        trustedContext: {
          actorId: 'user-1',
          tenantId: 'tenant-unauthorized',
          roles: ['RECEPTIONIST'],
          permissions: [],
          conversationId: 'conv-1',
          executionId: 'exec-1',
        },
      }),
    ).rejects.toThrow(InvalidGraphExecutionConfigException);
  });
});
