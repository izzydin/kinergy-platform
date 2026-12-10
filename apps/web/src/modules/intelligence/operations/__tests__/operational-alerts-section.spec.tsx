import '@testing-library/jest-dom';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as api from '../api/ai-operations.api';
import { OperationalAlertsSection } from '../components/operational-alerts-section';
import type { AiAlertDetail, AiAlertsOverview } from '../types/ai-operations.types';

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function makeAlertsOverview(overrides?: Partial<AiAlertsOverview>): AiAlertsOverview {
  return {
    evaluatorStatus: 'AVAILABLE',
    generatedAt: '2026-12-09T12:00:00.000Z',
    windowStartAt: '2026-12-09T11:00:00.000Z',
    windowEndAt: '2026-12-09T12:00:00.000Z',
    summary: {
      activeCount: 2,
      criticalCount: 1,
      errorCount: 0,
      warningCount: 1,
      acknowledgedCount: 0,
      recentlyResolvedCount: 1,
    },
    activeAlerts: [
      {
        id: 'alert-1',
        ruleId: 'ALT-PROV-01',
        alertName: 'AI Provider Unreachable',
        description: 'Ollama connectivity remained UNAVAILABLE across consecutive health checks.',
        category: 'PROVIDER_AVAILABILITY',
        fingerprint: 'ai:provider:unreachable:ollama',
        state: 'FIRING',
        severity: 'CRITICAL',
        triggeringCondition: 'provider.connectivityStatus EQ',
        configuredThreshold: 'UNAVAILABLE state',
        observationWindowMs: 90_000,
        summary: 'Ollama unreachable',
        lastObservedValue: 'UNAVAILABLE',
        lastEvaluationStatus: 'BREACH',
        firstObservedAt: '2026-12-09T11:55:00.000Z',
        lastEvaluatedAt: '2026-12-09T12:00:00.000Z',
        firedAt: '2026-12-09T11:56:00.000Z',
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        lastNotifiedAt: '2026-12-09T11:56:00.000Z',
        reopenCount: 0,
        dashboardSectionHref: '#provider-model-health',
        runbookSection: '2.1 Provider Unavailable (AI-11.8-ALERT-RUNBOOKS.md)',
        notificationSummary: {
          sentCount: 1,
          failedCount: 1,
          suppressedCount: 0,
          pendingRetryCount: 0,
        },
      },
      {
        id: 'alert-2',
        ruleId: 'ALT-INF-03',
        alertName: 'Sustained CPU Pressure',
        description: 'CPU utilization >= 92% for 5 consecutive minutes.',
        category: 'INFRASTRUCTURE',
        fingerprint: 'ai:infra:cpu',
        state: 'PENDING',
        severity: 'WARNING',
        triggeringCondition: 'cpu GTE',
        configuredThreshold: '92 percent',
        observationWindowMs: 300_000,
        summary: 'CPU at 94%',
        lastObservedValue: '94',
        lastEvaluationStatus: 'BREACH',
        firstObservedAt: '2026-12-09T11:58:00.000Z',
        lastEvaluatedAt: '2026-12-09T12:00:00.000Z',
        firedAt: null,
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        lastNotifiedAt: null,
        reopenCount: 0,
        dashboardSectionHref: '#infrastructure-gpu-health',
        runbookSection: '2.6 Infrastructure Degradation (AI-11.8-ALERT-RUNBOOKS.md)',
        notificationSummary: {
          sentCount: 0,
          failedCount: 0,
          suppressedCount: 0,
          pendingRetryCount: 0,
        },
      },
    ],
    historicalAlerts: [
      {
        id: 'alert-3',
        ruleId: 'ALT-ING-04',
        alertName: 'Oldest Pending Ingestion Job Exceeded Limit',
        description: 'Oldest pending ingestion job age exceeded 300,000 ms.',
        category: 'INGESTION',
        fingerprint: 'ai:ingestion:backlog_age',
        state: 'RESOLVED',
        severity: 'WARNING',
        triggeringCondition: 'oldestPendingAgeMs GT',
        configuredThreshold: '300000 ms',
        observationWindowMs: 180_000,
        summary: 'Recovered',
        lastObservedValue: '1000',
        lastEvaluationStatus: 'HEALTHY',
        firstObservedAt: '2026-12-09T11:10:00.000Z',
        lastEvaluatedAt: '2026-12-09T11:20:00.000Z',
        firedAt: '2026-12-09T11:12:00.000Z',
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: '2026-12-09T11:20:00.000Z',
        lastNotifiedAt: '2026-12-09T11:20:00.000Z',
        reopenCount: 0,
        dashboardSectionHref: '#ingestion-pipeline',
        runbookSection: '2.4 Prolonged Processing (AI-11.8-ALERT-RUNBOOKS.md)',
        notificationSummary: {
          sentCount: 2,
          failedCount: 0,
          suppressedCount: 0,
          pendingRetryCount: 0,
        },
      },
    ],
    ...overrides,
  };
}

describe('AI-11.8.8 — Alert Management and Monitoring Dashboard Integration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders persisted alert summary counts, non-color severity indicators, delivery failure warning, and historical filter', async () => {
    jest.spyOn(api, 'fetchAiAlertsOverview').mockResolvedValue(makeAlertsOverview());

    renderWithQueryClient(
      <OperationalAlertsSection
        windowOption="1h"
        refreshIntervalMs={false}
        canManageAlerts={true}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ai-alerts-summary-cards')).toBeInTheDocument();
    });

    const summary = screen.getByTestId('ai-alerts-summary-cards');
    expect(summary).toHaveTextContent('Active Alerts2');
    expect(summary).toHaveTextContent('Critical1');
    expect(summary).toHaveTextContent('Warning1');
    expect(summary).toHaveTextContent('Resolved (1h)1');

    expect(screen.getByTestId('ai-alerts-delivery-warning')).toBeInTheDocument();
    expect(screen.getByTestId('alert-row-ALT-PROV-01')).toHaveTextContent('CRITICAL');
    expect(screen.getByTestId('alert-row-ALT-INF-03')).toHaveTextContent('WARNING');

    // Switch to historical resolved alerts in selected window
    fireEvent.click(screen.getByRole('button', { name: /Resolved in 1h \(1\)/i }));
    expect(screen.getByTestId('alert-row-ALT-ING-04')).toHaveTextContent('RESOLVED');
  });

  it('opens alert details with lifecycle transitions and notification history, and supports authorized acknowledgement', async () => {
    const overview = makeAlertsOverview();
    jest.spyOn(api, 'fetchAiAlertsOverview').mockResolvedValue(overview);
    const detail: AiAlertDetail = {
      alert: overview.activeAlerts[0]!,
      transitions: [
        {
          id: 't-1',
          alertInstanceId: 'alert-1',
          ruleId: 'ALT-PROV-01',
          fingerprint: 'ai:provider:unreachable:ollama',
          fromState: 'PENDING',
          toState: 'FIRING',
          severity: 'CRITICAL',
          reasonCode: 'PERSISTENCE_SATISFIED',
          summary: 'Ollama unreachable',
          notifyEligible: true,
          createdAt: '2026-12-09T11:56:00.000Z',
        },
      ],
      notificationAttempts: [
        {
          id: 'n-1',
          transitionId: 't-1',
          alertInstanceId: 'alert-1',
          ruleId: 'ALT-PROV-01',
          channel: 'SIGNED_WEBHOOK',
          status: 'TERMINAL_FAILED',
          attemptCount: 3,
          maxAttempts: 3,
          errorCategory: 'RETRY_EXHAUSTED',
          nextRetryAt: null,
          sentAt: null,
          createdAt: '2026-12-09T11:56:01.000Z',
        },
      ],
    };
    jest.spyOn(api, 'fetchAiAlertDetail').mockResolvedValue(detail);
    const ackSpy = jest.spyOn(api, 'acknowledgeAiAlert').mockResolvedValue({
      previousState: 'FIRING',
      newState: 'ACKNOWLEDGED',
      alreadyAcknowledged: false,
    });

    renderWithQueryClient(
      <OperationalAlertsSection
        windowOption="1h"
        refreshIntervalMs={false}
        canManageAlerts={true}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('alert-row-ALT-PROV-01')).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!);

    await waitFor(() => {
      expect(screen.getByTestId('ai-alert-detail-panel')).toHaveTextContent(
        '2.1 Provider Unavailable (AI-11.8-ALERT-RUNBOOKS.md)',
      );
    });

    const panel = screen.getByTestId('ai-alert-detail-panel');
    expect(panel).toHaveTextContent('PENDING → FIRING');
    expect(panel).toHaveTextContent('SIGNED_WEBHOOK: TERMINAL_FAILED');

    fireEvent.change(screen.getByLabelText('Acknowledgement note'), {
      target: { value: 'Checking Ollama container' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge Alert' }));

    await waitFor(() => {
      expect(ackSpy).toHaveBeenCalledWith('alert-1', 'Checking Ollama container');
    });
  });

  it('never displays empty state as healthy when evaluator is unavailable, and hides actions when unauthorized', async () => {
    jest.spyOn(api, 'fetchAiAlertsOverview').mockResolvedValue(
      makeAlertsOverview({
        evaluatorStatus: 'UNAVAILABLE',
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
      }),
    );

    const { unmount } = renderWithQueryClient(
      <OperationalAlertsSection
        windowOption="1h"
        refreshIntervalMs={false}
        canManageAlerts={true}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ai-alerts-unavailable')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('ai-alerts-empty')).not.toBeInTheDocument();

    unmount();
    jest.clearAllMocks();

    // Unauthorized mode does not trigger fetch or render ACK button
    const fetchSpy = jest.spyOn(api, 'fetchAiAlertsOverview');
    renderWithQueryClient(
      <OperationalAlertsSection
        windowOption="1h"
        refreshIntervalMs={false}
        canManageAlerts={false}
      />,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).not.toBeInTheDocument();
  });
});
