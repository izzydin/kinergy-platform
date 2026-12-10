import React, { useState } from 'react';
import { AlertTriangle, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge, Button } from '@kinergy-platform/ui';
import { useOptionalAuth } from '../../../../app/providers/auth-provider';
import { AiOperationsOverviewCards } from '../components/ai-operations-overview-cards';
import { AiRequestPerformanceSection } from '../components/ai-request-performance-section';
import { RagPerformanceSection } from '../components/rag-performance-section';
import { IngestionPipelineSection } from '../components/ingestion-pipeline-section';
import { ProviderModelHealthSection } from '../components/provider-model-health-section';
import { InfrastructureGpuSection } from '../components/infrastructure-gpu-section';
import { RecentErrorsSection } from '../components/recent-errors-section';
import { OperationalAlertsSection } from '../components/operational-alerts-section';
import { useAiOperationsOverview } from '../hooks/use-ai-operations';
import type { MonitoringWindowOption } from '../types/ai-operations.types';

const SECTION_LINKS = [
  { href: '#ai-operational-alerts', label: 'Operational Alerts' },
  { href: '#ai-request-performance', label: 'AI Request Performance' },
  { href: '#retrieval-embedding', label: 'Retrieval & Embedding' },
  { href: '#generation-performance', label: 'Generation' },
  { href: '#ingestion-pipeline', label: 'Ingestion Pipeline' },
  { href: '#provider-model-health', label: 'Provider & Model Health' },
  { href: '#infrastructure-gpu-health', label: 'Infrastructure & GPU' },
  { href: '#recent-operational-errors', label: 'Recent Errors' },
] as const;

const WINDOW_OPTIONS: readonly MonitoringWindowOption[] = ['15m', '1h', '24h', '7d'];
const REFRESH_OPTIONS: readonly { readonly label: string; readonly value: number | false }[] = [
  { label: 'Off', value: false },
  { label: '15s', value: 15_000 },
  { label: '30s', value: 30_000 },
  { label: '60s', value: 60_000 },
];

function isUnauthorizedError(error: Error | null): boolean {
  if (!error) return false;
  const msg = error.message.toLowerCase();
  const status =
    (error as { status?: number; response?: { status?: number } }).status ??
    (error as { response?: { status?: number } }).response?.status;
  return (
    status === 401 ||
    status === 403 ||
    msg.includes('403') ||
    msg.includes('401') ||
    msg.includes('forbidden') ||
    msg.includes('unauthorized')
  );
}

export const AiOperationsPage: React.FC = () => {
  const auth = useOptionalAuth();
  const hasAuditPermission = auth ? auth.hasPermission('ai.conversations.audit') : true;
  const [windowOption, setWindowOption] = useState<MonitoringWindowOption>('1h');
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<number | false>(30_000);
  const { data, dataUpdatedAt, isLoading, isFetching, isError, error, refetch } =
    useAiOperationsOverview({
      window: windowOption,
      refetchIntervalMs: hasAuditPermission ? refreshIntervalMs : false,
      enabled: hasAuditPermission,
    });

  const unauthorized = !hasAuditPermission || (isError && isUnauthorizedError(error));

  if (unauthorized) {
    return (
      <div
        role="alert"
        data-testid="ai-operations-unauthorized"
        className="rounded-xl border border-destructive/40 bg-destructive/5 p-6 space-y-2"
      >
        <div className="flex items-center gap-2 text-destructive font-semibold">
          <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          <h1>Unauthorized Access</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          You do not have permission to view Kynergy AI Operations telemetry. Requires{' '}
          <code>ai.conversations.audit</code>.
        </p>
      </div>
    );
  }

  const isStale = data?.overallAvailability === 'STALE' || data?.health?.freshness.isStale === true;
  const isPartial =
    data?.overallAvailability === 'PARTIAL' || (data?.partialFailures.length ?? 0) > 0;
  const isEmpty =
    data &&
    data.aiRequests.availability === 'NO_OBSERVATIONS' &&
    data.ragPerformance.availability === 'NO_OBSERVATIONS' &&
    data.recentErrors.availability === 'NO_OBSERVATIONS';

  return (
    <div className="space-y-6 pb-10" data-testid="ai-operations-page">
      {/* Page Header */}
      <header className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              Kynergy AI Operations
            </h1>
            {data && (
              <Badge variant="outline" className="text-xs font-medium">
                Status: {data.overallAvailability}
              </Badge>
            )}
            {isFetching && !isLoading && (
              <Badge
                variant="secondary"
                data-testid="ai-operations-refreshing"
                className="text-xs font-medium inline-flex items-center gap-1"
              >
                <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />
                Refreshing
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            Operational telemetry for Kynergy Intelligence across AI requests, RAG pipeline,
            ingestion, providers, and infrastructure.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Time window selection"
            className="inline-flex rounded-lg border border-border/60 bg-card p-0.5"
          >
            {WINDOW_OPTIONS.map((opt) => (
              <Button
                key={opt}
                type="button"
                size="sm"
                variant={windowOption === opt ? 'default' : 'ghost'}
                aria-pressed={windowOption === opt}
                onClick={() => setWindowOption(opt)}
                className="h-7 px-2.5 text-xs"
              >
                {opt}
              </Button>
            ))}
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Auto-refresh</span>
            <select
              aria-label="Auto-refresh interval"
              value={refreshIntervalMs === false ? 'off' : String(refreshIntervalMs)}
              onChange={(e) => {
                const v = e.target.value;
                setRefreshIntervalMs(v === 'off' ? false : Number(v));
              }}
              className="h-8 rounded-md border border-border/60 bg-card px-2 text-xs text-foreground"
            >
              {REFRESH_OPTIONS.map((opt) => (
                <option key={opt.label} value={opt.value === false ? 'off' : String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void refetch()}
            disabled={isFetching}
            aria-label="Refresh telemetry"
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>
      </header>

      {/* Active UTC Range & Scope Distinction Bar */}
      {data && (
        <div
          data-testid="ai-operations-scope-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground"
        >
          <span>
            Window ({data.timeRange.timezone}):{' '}
            <strong className="text-foreground">
              {data.timeRange.startAt.slice(0, 19).replace('T', ' ')} –{' '}
              {data.timeRange.endAt.slice(0, 19).replace('T', ' ')} UTC
            </strong>{' '}
            · Provider &amp; Infra Health reflect <strong>current live snapshot</strong> (separate
            from windowed ingestion &amp; process-local RAG metrics).
          </span>
          {dataUpdatedAt > 0 && (
            <span data-testid="ai-operations-last-updated">
              Last updated: {new Date(dataUpdatedAt).toISOString().slice(11, 19)} UTC
            </span>
          )}
        </div>
      )}

      {/* Section Navigation */}
      <nav
        aria-label="AI Operations Sections"
        className="flex items-center gap-2 overflow-x-auto pb-1 border-b border-border/50"
      >
        {SECTION_LINKS.map((item) => (
          <a
            key={item.href}
            href={item.href}
            className="shrink-0 rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {item.label}
          </a>
        ))}
      </nav>

      {/* Operational State Banners */}
      {isError && data && (
        <div
          role="status"
          data-testid="ai-operations-refresh-error"
          className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 flex items-center justify-between gap-2.5 text-xs"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
            <span>
              <strong>Refresh failed:</strong> Showing last valid telemetry. ({error?.message})
            </span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
            Retry
          </Button>
        </div>
      )}

      {isError && !data && (
        <div
          role="alert"
          data-testid="ai-operations-api-error"
          className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="h-5 w-5 text-destructive shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-semibold text-foreground">
                Unable to load AI operations telemetry
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {error?.message || 'The monitoring overview endpoint returned an error.'}
              </p>
            </div>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
            Retry
          </Button>
        </div>
      )}

      {isPartial && data && (
        <div
          role="status"
          data-testid="ai-operations-partial-banner"
          className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 flex items-center gap-2.5 text-xs"
        >
          <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
          <span>
            <strong>Partial telemetry:</strong> Some telemetry sources are currently unavailable (
            {data.partialFailures.join(', ') || 'metrics'}). Missing metrics are shown as
            Unavailable.
          </span>
        </div>
      )}

      {isStale && data && (
        <div
          role="status"
          data-testid="ai-operations-stale-banner"
          className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 flex items-center gap-2.5 text-xs"
        >
          <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
          <span>
            <strong>Stale telemetry:</strong> Health observations have exceeded their freshness TTL.
          </span>
        </div>
      )}

      {isEmpty && (
        <div
          role="status"
          data-testid="ai-operations-empty-banner"
          className="rounded-xl border border-border/60 bg-muted/30 p-3.5 text-xs text-muted-foreground"
        >
          No AI request or RAG observations have been recorded in the current API process yet.
        </div>
      )}

      {/* Operational Alerts Overview & Lifecycle */}
      <OperationalAlertsSection
        windowOption={windowOption}
        refreshIntervalMs={hasAuditPermission ? refreshIntervalMs : false}
        canManageAlerts={hasAuditPermission}
      />

      {/* Primary KPI Overview Cards */}
      <section id="ai-request-performance" aria-label="Primary AI operational indicators">
        <AiOperationsOverviewCards data={data} isLoading={isLoading} />
      </section>

      {/* Detailed Operational Sections */}
      {data && (
        <div className="space-y-4">
          <AiRequestPerformanceSection data={data.aiRequests} />
          <RagPerformanceSection data={data.ragPerformance} health={data.health} />
          <IngestionPipelineSection data={data.ingestion} />
          <ProviderModelHealthSection health={data.health} />
          <InfrastructureGpuSection health={data.health} />
          <RecentErrorsSection
            availability={data.recentErrors.availability}
            items={data.recentErrors.items}
          />
        </div>
      )}
    </div>
  );
};
