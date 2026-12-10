import '@testing-library/jest-dom';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as authProvider from '../../../../app/providers/auth-provider';
import { navigationRegistry } from '../../../../app/navigation/navigation-registry';
import { moduleRegistry } from '../../../../app/routes/module-registry';
import * as api from '../api/ai-operations.api';
import { AiOperationsPage } from '../routes/ai-operations-page';
import '../routes/ai-operations.router';
import type { AiOperationsOverview } from '../types/ai-operations.types';

function makeOverview(overrides?: Partial<AiOperationsOverview>): AiOperationsOverview {
  return {
    timeRange: {
      startAt: '2026-12-09T11:00:00.000Z',
      endAt: '2026-12-09T12:00:00.000Z',
      window: '1h',
      intervalMinutes: 60,
      timezone: 'UTC',
    },
    overallAvailability: 'AVAILABLE',
    partialFailures: [],
    aiRequests: {
      availability: 'AVAILABLE',
      scope: 'CURRENT_PROCESS',
      totalRequests: 42,
      successfulRequests: 40,
      failedRequests: 2,
      failureRatePercent: 4.76,
      averageDurationMs: 185.5,
      durationBuckets: [{ le: '250', count: 40 }],
      volumeOverTimeSupported: false,
    },
    ragPerformance: {
      availability: 'AVAILABLE',
      scope: 'CURRENT_PROCESS',
      embedding: { count: 40, averageDurationMs: 18 },
      retrieval: {
        count: 40,
        averageDurationMs: 32,
        failureCount: 0,
        emptyCount: 2,
        averageChunks: 4.5,
      },
      generation: {
        count: 40,
        averageDurationMs: 130,
        failureCount: 2,
        ttftCount: 38,
        averageTtftMs: 55,
        promptTokens: 4200,
        completionTokens: 1800,
        streamingOutcomes: { completed: 38 },
      },
    },
    ingestion: {
      availability: 'AVAILABLE',
      window: '1h',
      uploadedDocuments: 15,
      pendingJobs: 1,
      activeJobs: 0,
      indexedDocuments: 14,
      failedJobs: 0,
      retryAttempts: 0,
      throughputPerHour: 14,
      stageDurationsMs: {},
    },
    health: {
      enabled: true,
      overallStatus: 'HEALTHY',
      capabilities: { generation: 'AVAILABLE', embedding: 'AVAILABLE' },
      provider: {
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'AVAILABLE',
        version: '0.5.7',
      },
      models: {
        llm: { configuredIdentifier: 'qwen3:4b', availability: 'AVAILABLE', loadedState: 'LOADED' },
        embedding: {
          configuredIdentifier: 'bge-m3:latest',
          availability: 'AVAILABLE',
          loadedState: 'NOT_LOADED',
        },
      },
      freshness: { isStale: false, ageMs: 100, staleAfterMs: 60_000 },
      infrastructure: {
        overallStatus: 'HEALTHY',
        aiRuntime: { ollamaProcessStatus: 'RUNNING', apiStatus: 'AVAILABLE' },
        compute: {
          gpuStatus: 'UNSUPPORTED',
          cpuStatus: 'AVAILABLE',
          cpuUtilizationPercent: 24,
          systemMemoryStatus: 'AVAILABLE',
          systemMemoryUtilizationPercent: 48,
        },
        storage: { status: 'AVAILABLE' },
        containers: { status: 'UNSUPPORTED', reason: 'DOCKER_SOCKET_UNMOUNTED' },
        database: {
          postgresStatus: 'AVAILABLE',
          reachable: true,
          pgvectorStatus: 'AVAILABLE',
          poolExhausted: false,
        },
        pressure: { overallPressure: 'NORMAL', bottlenecks: [] },
      },
    },
    recentErrors: {
      availability: 'NO_OBSERVATIONS',
      totalReturned: 0,
      limit: 20,
      items: [],
    },
    generatedAt: '2026-12-09T12:00:00.000Z',
    ...overrides,
  };
}

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('AI-11.7.4 — Kynergy AI Operations Dashboard Foundation', () => {
  beforeEach(() => {
    jest.spyOn(api, 'fetchAiAlertsOverview').mockResolvedValue({
      evaluatorStatus: 'AVAILABLE',
      generatedAt: '2026-12-09T12:00:00.000Z',
      windowStartAt: '2026-12-09T11:00:00.000Z',
      windowEndAt: '2026-12-09T12:00:00.000Z',
      summary: {
        activeCount: 0,
        criticalCount: 0,
        errorCount: 0,
        warningCount: 0,
        acknowledgedCount: 0,
        recentlyResolvedCount: 0,
      },
      activeAlerts: [],
      historicalAlerts: [],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. registers protected /admin/ai-operations route and admin navigation with ai.conversations.audit', () => {
    const mod = moduleRegistry.getRegisteredModules().find((m) => m.id === 'ai-operations');
    expect(mod).toBeDefined();
    expect(mod?.prefix).toBe('/admin/ai-operations');
    expect(mod?.isProtected).toBe(true);
    expect(mod?.requiredPermissions).toEqual(['ai.conversations.audit']);

    const navItem = navigationRegistry.getItems().find((n) => n.id === 'ai-operations');
    expect(navItem).toBeDefined();
    expect(navItem?.section).toBe('admin');
    expect(navItem?.requiredPermissions).toEqual(['ai.conversations.audit']);
  });

  it('2. renders loading skeleton then binds real telemetry to KPI cards and section links', async () => {
    jest.spyOn(api, 'fetchAiOperationsOverview').mockResolvedValue(makeOverview());

    renderWithQueryClient(<AiOperationsPage />);
    expect(screen.getByTestId('ai-operations-cards-loading')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-overview-cards')).toBeInTheDocument();
    });

    expect(screen.getByRole('heading', { name: 'Kynergy AI Operations' })).toBeInTheDocument();
    expect(screen.getByTestId('kpi-ai-requests')).toHaveTextContent('42 requests');
    expect(screen.getByTestId('kpi-failed-requests')).toHaveTextContent('2 failures');
    expect(screen.getByTestId('kpi-avg-request-latency')).toHaveTextContent('185.5 ms');
    expect(screen.getByTestId('kpi-indexed-documents')).toHaveTextContent('14 documents');

    const nav = screen.getByRole('navigation', { name: 'AI Operations Sections' });
    expect(nav).toHaveTextContent('AI Request Performance');
    expect(nav).toHaveTextContent('Infrastructure & GPU');
  });

  it('3. renders empty NO_OBSERVATIONS state cleanly without fabricating unavailable metrics', async () => {
    jest.spyOn(api, 'fetchAiOperationsOverview').mockResolvedValue(
      makeOverview({
        aiRequests: {
          availability: 'NO_OBSERVATIONS',
          scope: 'CURRENT_PROCESS',
          totalRequests: 0,
          successfulRequests: 0,
          failedRequests: 0,
          failureRatePercent: null,
          averageDurationMs: null,
          durationBuckets: [],
          volumeOverTimeSupported: false,
        },
        ragPerformance: {
          availability: 'NO_OBSERVATIONS',
          scope: 'CURRENT_PROCESS',
          embedding: { count: 0, averageDurationMs: null },
          retrieval: {
            count: 0,
            averageDurationMs: null,
            failureCount: 0,
            emptyCount: 0,
            averageChunks: null,
          },
          generation: {
            count: 0,
            averageDurationMs: null,
            failureCount: 0,
            ttftCount: 0,
            averageTtftMs: null,
            promptTokens: null,
            completionTokens: null,
            streamingOutcomes: {},
          },
        },
      }),
    );

    renderWithQueryClient(<AiOperationsPage />);
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-empty-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('kpi-avg-request-latency')).toHaveTextContent('No data');
  });

  it('4. renders UNAVAILABLE metrics as Unavailable rather than zero, and shows partial/stale banners', async () => {
    jest.spyOn(api, 'fetchAiOperationsOverview').mockResolvedValue(
      makeOverview({
        overallAvailability: 'PARTIAL',
        partialFailures: ['metrics'],
        aiRequests: {
          availability: 'UNAVAILABLE',
          scope: 'CURRENT_PROCESS',
          totalRequests: null,
          successfulRequests: null,
          failedRequests: null,
          failureRatePercent: null,
          averageDurationMs: null,
          durationBuckets: [],
          volumeOverTimeSupported: false,
        },
        health: {
          ...makeOverview().health!,
          freshness: { isStale: true, ageMs: 120_000, staleAfterMs: 60_000 },
        },
      }),
    );

    renderWithQueryClient(<AiOperationsPage />);
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-partial-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-operations-stale-banner')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-ai-requests')).toHaveTextContent('Unavailable');
    expect(screen.getByTestId('kpi-ai-requests')).not.toHaveTextContent('0 requests');
  });

  it('5. handles API failure with retry and unauthorized 403 error state', async () => {
    const spy = jest
      .spyOn(api, 'fetchAiOperationsOverview')
      .mockRejectedValueOnce(new Error('Network timeout'));

    renderWithQueryClient(<AiOperationsPage />);
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-api-error')).toBeInTheDocument();
    });

    spy.mockResolvedValueOnce(makeOverview());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-overview-cards')).toBeInTheDocument();
    });

    spy.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-unauthorized')).toBeInTheDocument();
    });
  });

  it('6. renders all detailed operational sections, 5 distinct provider states, GPU/host scopes, and filters redacted errors', async () => {
    jest.spyOn(api, 'fetchAiOperationsOverview').mockResolvedValue(
      makeOverview({
        ragPerformance: {
          ...makeOverview().ragPerformance,
          retrieval: {
            ...makeOverview().ragPerformance.retrieval,
            stageBreakdown: {
              semantic: { count: 40, averageDurationMs: 14 },
              lexical: { count: 40, averageDurationMs: 8 },
            },
          },
          generation: {
            ...makeOverview().ragPerformance.generation,
            promptTokens: null,
            completionTokens: null,
          },
        },
        ingestion: {
          ...makeOverview().ingestion,
          stageDurationsMs: {
            PARSING: { count: 14, averageMs: 42 },
            VECTOR_PERSISTENCE: { count: 14, averageMs: 19 },
          },
        },
        recentErrors: {
          availability: 'AVAILABLE',
          totalReturned: 2,
          limit: 20,
          items: [
            {
              timestamp: '2026-12-09T11:55:00.000Z',
              category: 'ai.generation.failed',
              component: 'OllamaLLMAdapter',
              stage: 'GENERATION',
              errorCategory: 'PROVIDER_TIMEOUT',
              errorCode: 'PROVIDER_TIMEOUT',
              severity: 'ERROR',
              outcome: 'FAILED',
              correlationId: 'corr-abc',
            },
            {
              timestamp: '2026-12-09T11:50:00.000Z',
              category: 'ai.provider.model_unavailable',
              component: 'AiHealthService',
              stage: 'LLM',
              errorCategory: 'MODEL_UNAVAILABLE',
              errorCode: 'MODEL_NOT_FOUND',
              severity: 'WARN',
              outcome: 'FAILED',
              correlationId: null,
            },
          ],
        },
      }),
    );

    renderWithQueryClient(<AiOperationsPage />);
    await waitFor(() => {
      expect(screen.getByTestId('section-ai-request-performance')).toBeInTheDocument();
    });

    // Request performance & unsupported time-series notice
    expect(screen.getByTestId('section-ai-request-performance')).toHaveTextContent('4.76%');
    expect(screen.getByTestId('section-ai-request-performance')).toHaveTextContent('Unsupported');

    // Retrieval & Generation (null tokens shown as Unavailable, semantic/lexical stages shown)
    expect(screen.getByTestId('section-retrieval-embedding')).toHaveTextContent('semantic');
    expect(screen.getByTestId('section-retrieval-embedding')).toHaveTextContent('lexical');
    expect(screen.getByTestId('section-generation-performance')).toHaveTextContent('Unavailable');

    // Ingestion queue vs stage durations
    expect(screen.getByTestId('section-ingestion-pipeline')).toHaveTextContent('14 docs/hr');
    expect(screen.getByTestId('section-ingestion-pipeline')).toHaveTextContent(
      'VECTOR_PERSISTENCE',
    );

    // 5 distinct provider/model/inference states
    const providerSection = screen.getByTestId('section-provider-model-health');
    expect(providerSection).toHaveTextContent('1. Ollama Process');
    expect(providerSection).toHaveTextContent('2. Ollama API');
    expect(providerSection).toHaveTextContent('3. Models Installed');
    expect(providerSection).toHaveTextContent('4. Models Loaded');
    expect(providerSection).toHaveTextContent('5. Inference Execution');

    // Infrastructure & GPU scope
    const infraSection = screen.getByTestId('section-infrastructure-gpu');
    expect(infraSection).toHaveTextContent('Memory Scope: HOST');
    expect(infraSection).toHaveTextContent('GPU telemetry unsupported in this environment.');
    expect(infraSection).toHaveTextContent('DOCKER_SOCKET_UNMOUNTED');

    // Recent errors filter by severity
    const errSection = screen.getByTestId('section-recent-errors');
    expect(errSection).toHaveTextContent('PROVIDER_TIMEOUT');
    expect(errSection).toHaveTextContent('MODEL_UNAVAILABLE');
    fireEvent.click(screen.getByRole('button', { name: 'ERROR' }));
    expect(errSection).toHaveTextContent('PROVIDER_TIMEOUT');
    expect(errSection).not.toHaveTextContent('MODEL_UNAVAILABLE');
  });

  it('7. supports 15m/1h/24h/7d presets with UTC bounds, AbortSignal, configurable auto-refresh, and preserves data on refresh error', async () => {
    const now = Date.parse('2026-12-09T12:00:00.000Z');
    expect(api.computeUtcWindowBounds('15m', now)).toEqual({
      startAt: '2026-12-09T11:45:00.000Z',
      endAt: '2026-12-09T12:00:00.000Z',
    });
    expect(api.computeUtcWindowBounds('7d', now)).toEqual({
      startAt: '2026-12-02T12:00:00.000Z',
      endAt: '2026-12-09T12:00:00.000Z',
    });

    const spy = jest.spyOn(api, 'fetchAiOperationsOverview').mockResolvedValue(makeOverview());
    renderWithQueryClient(<AiOperationsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-scope-bar')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '1h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('ai-operations-last-updated')).toBeInTheDocument();
    expect(spy.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);

    // Switch to 15m preset
    fireEvent.click(screen.getByRole('button', { name: '15m' }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ window: '15m' }),
        expect.any(AbortSignal),
      );
    });

    // Change auto-refresh interval
    const select = screen.getByLabelText('Auto-refresh interval');
    fireEvent.change(select, { target: { value: 'off' } });
    expect((select as HTMLSelectElement).value).toBe('off');

    // Refresh failure preserves valid previous data
    spy.mockRejectedValueOnce(new Error('Gateway timeout'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh telemetry' }));
    await waitFor(() => {
      expect(screen.getByTestId('ai-operations-refresh-error')).toBeInTheDocument();
    });
    expect(screen.getByTestId('kpi-ai-requests')).toHaveTextContent('42 requests');
  });

  it('8. denies direct frontend rendering for ordinary AI Assistant user without calling monitoring API', () => {
    const spy = jest.spyOn(api, 'fetchAiOperationsOverview');
    jest.spyOn(authProvider, 'useOptionalAuth').mockReturnValue({
      status: 'authenticated',
      currentUser: {
        id: 'u-1',
        email: 'user@kinergy.local',
        roles: ['OPERATOR'],
        permissions: ['ai.knowledge.query'],
        tenantId: 'tenant-1',
      },
      accessToken: 'tok',
      isAuthenticated: true,
      isLoading: false,
      error: null,
      login: jest.fn(),
      logout: jest.fn(),
      hasRole: (r: string) => r === 'OPERATOR',
      hasPermission: (p: string) => p === 'ai.knowledge.query',
      refreshSession: jest.fn(),
    } as never);

    renderWithQueryClient(<AiOperationsPage />);

    expect(screen.getByTestId('ai-operations-unauthorized')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });
});
