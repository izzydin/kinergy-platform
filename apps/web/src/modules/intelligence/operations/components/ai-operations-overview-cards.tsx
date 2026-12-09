import React from 'react';
import { Activity, AlertCircle, CheckCircle2, Clock, Database } from 'lucide-react';
import { Badge, Card, Skeleton } from '@kinergy-platform/ui';
import type { AiOperationsOverview, TelemetryDataAvailability } from '../types/ai-operations.types';

export interface AiOperationsOverviewCardsProps {
  readonly data?: AiOperationsOverview | null;
  readonly isLoading?: boolean;
}

function formatAvailabilityBadge(availability: TelemetryDataAvailability | undefined): {
  readonly label: string;
  readonly variant: 'default' | 'secondary' | 'destructive' | 'outline';
} {
  switch (availability) {
    case 'AVAILABLE':
      return { label: 'Available', variant: 'secondary' };
    case 'NO_OBSERVATIONS':
      return { label: 'No observations', variant: 'outline' };
    case 'STALE':
      return { label: 'Stale', variant: 'outline' };
    case 'PARTIAL':
      return { label: 'Partial', variant: 'outline' };
    case 'UNSUPPORTED':
      return { label: 'Unsupported', variant: 'outline' };
    case 'UNAVAILABLE':
    default:
      return { label: 'Unavailable', variant: 'destructive' };
  }
}

function formatMetricValue(
  value: number | null | undefined,
  availability: TelemetryDataAvailability | undefined,
  unit: string,
): string {
  if (availability === 'UNAVAILABLE' || availability === 'UNSUPPORTED') {
    return 'Unavailable';
  }
  if (value === null || value === undefined) {
    return availability === 'NO_OBSERVATIONS' ? 'No data' : 'Unavailable';
  }
  return `${value.toLocaleString('en-US')} ${unit}`;
}

export const AiOperationsOverviewCards: React.FC<AiOperationsOverviewCardsProps> = ({
  data,
  isLoading = false,
}) => {
  if (isLoading) {
    return (
      <div
        data-testid="ai-operations-cards-loading"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
      >
        {Array.from({ length: 4 }).map((_, idx) => (
          <Card key={idx} className="rounded-xl border-border/60 p-4 flex flex-col gap-3">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-8 w-24" />
            <Skeleton className="h-3 w-40" />
          </Card>
        ))}
      </div>
    );
  }

  const req = data?.aiRequests;
  const ing = data?.ingestion;
  const reqBadge = formatAvailabilityBadge(req?.availability);
  const ingBadge = formatAvailabilityBadge(ing?.availability);
  const selectedWindow = data?.timeRange.window ?? '1h';

  const cards = [
    {
      testId: 'kpi-ai-requests',
      name: 'AI Requests',
      value: formatMetricValue(req?.totalRequests, req?.availability, 'requests'),
      detail:
        req?.successfulRequests !== null && req?.successfulRequests !== undefined
          ? `${req.successfulRequests.toLocaleString('en-US')} succeeded · Current process`
          : 'Current API process scope',
      badge: reqBadge,
      icon: Activity,
    },
    {
      testId: 'kpi-failed-requests',
      name: 'Failed Requests',
      value: formatMetricValue(req?.failedRequests, req?.availability, 'failures'),
      detail:
        req?.failureRatePercent !== null && req?.failureRatePercent !== undefined
          ? `Failure rate: ${req.failureRatePercent}%`
          : 'Failure rate unavailable',
      badge: reqBadge,
      icon: AlertCircle,
    },
    {
      testId: 'kpi-avg-request-latency',
      name: 'Average Request Latency',
      value: formatMetricValue(req?.averageDurationMs, req?.availability, 'ms'),
      detail: 'End-to-end AI request mean · Current process',
      badge: reqBadge,
      icon: Clock,
    },
    {
      testId: 'kpi-indexed-documents',
      name: 'Indexed Documents',
      value: formatMetricValue(ing?.indexedDocuments, ing?.availability, 'documents'),
      detail: `Window: ${selectedWindow} · Tenant scoped`,
      badge: ingBadge,
      icon: ing?.availability === 'AVAILABLE' ? CheckCircle2 : Database,
    },
  ];

  return (
    <div
      data-testid="ai-operations-overview-cards"
      className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
    >
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <Card
            key={card.testId}
            data-testid={card.testId}
            className="rounded-xl border-border/60 bg-card/70 p-4 shadow-2xs flex flex-col justify-between gap-3"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{card.name}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                <Badge variant={card.badge.variant} className="text-[10px] font-medium">
                  {card.badge.label}
                </Badge>
                <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              </div>
            </div>
            <div>
              <p className="text-2xl font-bold tracking-tight text-foreground break-words">
                {card.value}
              </p>
              <p className="text-[11px] text-muted-foreground mt-1">{card.detail}</p>
            </div>
          </Card>
        );
      })}
    </div>
  );
};
