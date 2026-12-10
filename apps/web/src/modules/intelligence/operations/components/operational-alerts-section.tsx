import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  Info,
  ShieldAlert,
  X,
} from 'lucide-react';
import { Badge, Button } from '@kinergy-platform/ui';
import {
  useAcknowledgeAiAlert,
  useAiAlertDetail,
  useAiAlertsOverview,
} from '../hooks/use-ai-operations';
import type {
  AiAlertSeverity,
  AiAlertView,
  MonitoringWindowOption,
} from '../types/ai-operations.types';

export interface OperationalAlertsSectionProps {
  readonly windowOption: MonitoringWindowOption;
  readonly refreshIntervalMs: number | false;
  readonly canManageAlerts: boolean;
}

function renderSeverityBadge(severity: AiAlertSeverity) {
  switch (severity) {
    case 'CRITICAL':
      return (
        <Badge
          variant="destructive"
          className="inline-flex items-center gap-1 text-[11px] font-semibold"
        >
          <ShieldAlert className="h-3 w-3" aria-hidden="true" />
          CRITICAL
        </Badge>
      );
    case 'ERROR':
      return (
        <Badge
          variant="destructive"
          className="inline-flex items-center gap-1 text-[11px] font-semibold bg-orange-600 text-white"
        >
          <AlertCircle className="h-3 w-3" aria-hidden="true" />
          ERROR
        </Badge>
      );
    case 'WARNING':
      return (
        <Badge
          variant="secondary"
          className="inline-flex items-center gap-1 text-[11px] font-semibold bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/40"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          WARNING
        </Badge>
      );
    default:
      return (
        <Badge
          variant="outline"
          className="inline-flex items-center gap-1 text-[11px] font-semibold"
        >
          <Info className="h-3 w-3" aria-hidden="true" />
          INFO
        </Badge>
      );
  }
}

function formatDurationSince(isoStart: string, isoEnd?: string | null): string {
  const startMs = Date.parse(isoStart);
  const endMs = isoEnd ? Date.parse(isoEnd) : Date.now();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return '—';
  }
  const sec = Math.floor((endMs - startMs) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  return `${hrs}h ${min % 60}m`;
}

export const OperationalAlertsSection: React.FC<OperationalAlertsSectionProps> = ({
  windowOption,
  refreshIntervalMs,
  canManageAlerts,
}) => {
  const [viewMode, setViewMode] = useState<'active' | 'historical'>('active');
  const [selectedAlertId, setSelectedAlertId] = useState<string | null>(null);
  const [ackNote, setAckNote] = useState('');

  const { data, isLoading, isError, error, refetch } = useAiAlertsOverview({
    window: windowOption,
    refetchIntervalMs: refreshIntervalMs,
    enabled: canManageAlerts,
  });

  const detailQuery = useAiAlertDetail(selectedAlertId, canManageAlerts);
  const ackMutation = useAcknowledgeAiAlert();

  const handleAcknowledge = async (alertId: string, note?: string) => {
    try {
      await ackMutation.mutateAsync({
        alertId,
        note: note?.trim() ? note.trim() : undefined,
      });
      setAckNote('');
    } catch {
      // Handled via ackMutation.error
    }
  };

  const evaluatorUnavailable =
    isError || (data !== undefined && data.evaluatorStatus === 'UNAVAILABLE');
  const activeAlerts = data?.activeAlerts ?? [];
  const historicalAlerts = data?.historicalAlerts ?? [];
  const hasDeliveryFailures = activeAlerts.some((a) => a.notificationSummary.failedCount > 0);
  const displayedAlerts: readonly AiAlertView[] =
    viewMode === 'active' ? activeAlerts : historicalAlerts;

  return (
    <section
      id="ai-operational-alerts"
      aria-labelledby="ai-operational-alerts-heading"
      data-testid="ai-operational-alerts-section"
      className="rounded-xl border border-border/60 bg-card p-5 space-y-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2
              id="ai-operational-alerts-heading"
              className="text-base font-semibold text-foreground"
            >
              Operational Alerts &amp; Incident Lifecycle
            </h2>
            {data && (
              <Badge variant="outline" className="text-[11px]">
                Evaluator: {data.evaluatorStatus}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Active incidents remain visible across all time filters; historical resolved alerts
            reflect the selected UTC window ({windowOption}).
          </p>
        </div>

        <div
          role="group"
          aria-label="Alert list filter"
          className="inline-flex rounded-lg border border-border/60 bg-background p-0.5 self-start"
        >
          <Button
            type="button"
            size="sm"
            variant={viewMode === 'active' ? 'default' : 'ghost'}
            aria-pressed={viewMode === 'active'}
            onClick={() => setViewMode('active')}
            className="h-7 px-2.5 text-xs"
          >
            Active ({data?.summary.activeCount ?? 0})
          </Button>
          <Button
            type="button"
            size="sm"
            variant={viewMode === 'historical' ? 'default' : 'ghost'}
            aria-pressed={viewMode === 'historical'}
            onClick={() => setViewMode('historical')}
            className="h-7 px-2.5 text-xs"
          >
            Resolved in {windowOption} ({data?.summary.recentlyResolvedCount ?? 0})
          </Button>
        </div>
      </div>

      {/* Persisted Backend Summary Counts */}
      {data && (
        <div
          data-testid="ai-alerts-summary-cards"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3"
        >
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Active Alerts</div>
            <div className="text-lg font-bold text-foreground mt-0.5">
              {data.summary.activeCount}
            </div>
          </div>
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Critical</div>
            <div className="text-lg font-bold text-destructive mt-0.5">
              {data.summary.criticalCount}
            </div>
          </div>
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Error</div>
            <div className="text-lg font-bold text-orange-600 mt-0.5">
              {data.summary.errorCount}
            </div>
          </div>
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Warning</div>
            <div className="text-lg font-bold text-amber-600 mt-0.5">
              {data.summary.warningCount}
            </div>
          </div>
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Acknowledged</div>
            <div className="text-lg font-bold text-foreground mt-0.5">
              {data.summary.acknowledgedCount}
            </div>
          </div>
          <div className="rounded-lg border border-border/50 bg-background/60 p-3">
            <div className="text-[11px] text-muted-foreground">Resolved ({windowOption})</div>
            <div className="text-lg font-bold text-emerald-600 mt-0.5">
              {data.summary.recentlyResolvedCount}
            </div>
          </div>
        </div>
      )}

      {/* Status & Failure Banners */}
      {isLoading && (
        <div
          data-testid="ai-alerts-loading"
          className="rounded-lg border border-border/50 p-4 text-xs text-muted-foreground"
        >
          Loading persisted operational alerts…
        </div>
      )}

      {evaluatorUnavailable && (
        <div
          role="alert"
          data-testid="ai-alerts-unavailable"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3.5 flex items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2">
            <BellOff className="h-4 w-4 text-destructive shrink-0" aria-hidden="true" />
            <span>
              <strong>Alert evaluator unavailable:</strong>{' '}
              {error?.message ||
                'Persisted alert state cannot be verified right now. Do not assume healthy operations.'}
            </span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
            Retry
          </Button>
        </div>
      )}

      {hasDeliveryFailures && (
        <div
          role="status"
          data-testid="ai-alerts-delivery-warning"
          className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs flex items-center gap-2"
        >
          <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
          <span>
            One or more external alert notification deliveries failed; inspect alert details for
            channel retry status.
          </span>
        </div>
      )}

      {/* Alert List */}
      {!isLoading && !evaluatorUnavailable && displayedAlerts.length === 0 && (
        <div
          data-testid="ai-alerts-empty"
          className="rounded-lg border border-border/40 bg-muted/20 p-4 flex items-center gap-2 text-xs text-muted-foreground"
        >
          <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
          <span>
            {viewMode === 'active'
              ? 'No active operational alerts in the current evaluator state.'
              : `No resolved operational alerts recorded in the selected ${windowOption} window.`}
          </span>
        </div>
      )}

      {!evaluatorUnavailable && displayedAlerts.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Severity</th>
                <th className="py-2 pr-3 font-medium">Alert</th>
                <th className="py-2 pr-3 font-medium">Component</th>
                <th className="py-2 pr-3 font-medium">State</th>
                <th className="py-2 pr-3 font-medium">Duration</th>
                <th className="py-2 pr-3 font-medium">Ack</th>
                <th className="py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {displayedAlerts.map((alert) => (
                <tr key={alert.id} data-testid={`alert-row-${alert.ruleId}`}>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    {renderSeverityBadge(alert.severity)}
                  </td>
                  <td className="py-2.5 pr-3">
                    <div className="font-medium text-foreground">{alert.alertName}</div>
                    <div className="text-[11px] text-muted-foreground">
                      <code>{alert.ruleId}</code> · {alert.summary}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <a
                      href={alert.dashboardSectionHref}
                      className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                    >
                      {alert.category}
                    </a>
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <Badge variant="outline" className="text-[11px]">
                      {alert.state}
                    </Badge>
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      {formatDurationSince(alert.firstObservedAt, alert.resolvedAt)}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap text-muted-foreground">
                    {alert.acknowledgedBy ? `Ack (${alert.acknowledgedBy})` : 'Unacknowledged'}
                  </td>
                  <td className="py-2.5 whitespace-nowrap text-right space-x-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-[11px]"
                      onClick={() => setSelectedAlertId(alert.id)}
                    >
                      Details
                    </Button>
                    {canManageAlerts && alert.state === 'FIRING' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className="h-7 px-2 text-[11px]"
                        disabled={ackMutation.isPending}
                        onClick={() => void handleAcknowledge(alert.id)}
                      >
                        Acknowledge
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Alert Detail View */}
      {selectedAlertId && (
        <div
          role="region"
          aria-label="Alert details"
          data-testid="ai-alert-detail-panel"
          className="rounded-lg border border-border bg-muted/20 p-4 space-y-3 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {detailQuery.data?.alert.alertName ?? 'Loading alert details…'}
              </h3>
              {detailQuery.data && (
                <p className="text-muted-foreground mt-0.5">{detailQuery.data.alert.description}</p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Close alert details"
              onClick={() => setSelectedAlertId(null)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>

          {detailQuery.data && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-[11px]">
                <div>
                  <span className="text-muted-foreground">Condition:</span>{' '}
                  <strong>{detailQuery.data.alert.triggeringCondition}</strong>
                </div>
                <div>
                  <span className="text-muted-foreground">Threshold:</span>{' '}
                  <strong>{detailQuery.data.alert.configuredThreshold}</strong>
                </div>
                <div>
                  <span className="text-muted-foreground">Observed:</span>{' '}
                  <strong>{detailQuery.data.alert.lastObservedValue ?? '—'}</strong>
                </div>
                <div>
                  <span className="text-muted-foreground">First Observed:</span>{' '}
                  <span>{detailQuery.data.alert.firstObservedAt}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Last Evaluated:</span>{' '}
                  <span>{detailQuery.data.alert.lastEvaluatedAt ?? '—'}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Runbook:</span>{' '}
                  <span>{detailQuery.data.alert.runbookSection}</span>
                </div>
              </div>

              {canManageAlerts && detailQuery.data.alert.state === 'FIRING' && (
                <div className="flex flex-col sm:flex-row gap-2 pt-1">
                  <input
                    type="text"
                    value={ackNote}
                    onChange={(e) => setAckNote(e.target.value)}
                    maxLength={200}
                    aria-label="Acknowledgement note"
                    placeholder="Optional operational note (no sensitive data)…"
                    className="flex-1 h-8 rounded-md border border-border bg-background px-2.5 text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={ackMutation.isPending}
                    onClick={() => void handleAcknowledge(detailQuery.data.alert.id, ackNote)}
                  >
                    Acknowledge Alert
                  </Button>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                <div>
                  <h4 className="font-semibold text-foreground mb-1">Lifecycle Transitions</h4>
                  <ul className="space-y-1 text-[11px] text-muted-foreground">
                    {detailQuery.data.transitions.map((t) => (
                      <li key={t.id}>
                        <code>
                          {t.fromState} → {t.toState}
                        </code>{' '}
                        ({t.reasonCode}) · {t.createdAt}
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h4 className="font-semibold text-foreground mb-1">
                    Notification Delivery History
                  </h4>
                  {detailQuery.data.notificationAttempts.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">
                      No delivery attempts recorded.
                    </p>
                  ) : (
                    <ul className="space-y-1 text-[11px] text-muted-foreground">
                      {detailQuery.data.notificationAttempts.map((a) => (
                        <li key={a.id}>
                          <strong>{a.channel}</strong>: {a.status} (attempts: {a.attemptCount}/
                          {a.maxAttempts}
                          {a.errorCategory ? `, ${a.errorCategory}` : ''})
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
};
