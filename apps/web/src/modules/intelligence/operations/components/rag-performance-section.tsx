import React from 'react';
import { Layers, Sparkles } from 'lucide-react';
import { Badge, Card } from '@kinergy-platform/ui';
import type {
  AiOperationsHealthSummary,
  AiOperationsRagPerformance,
} from '../types/ai-operations.types';

export interface RagPerformanceSectionProps {
  readonly data: AiOperationsRagPerformance;
  readonly health: AiOperationsHealthSummary | null;
}

function fmt(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined) return 'Unavailable';
  return `${value.toLocaleString('en-US')} ${unit}`;
}

export const RagPerformanceSection: React.FC<RagPerformanceSectionProps> = ({ data, health }) => {
  const stageEntries = Object.entries(data.retrieval.stageBreakdown ?? {});
  const streamingEntries = Object.entries(data.generation.streamingOutcomes ?? {});

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <Card
        id="retrieval-embedding"
        data-testid="section-retrieval-embedding"
        className="rounded-xl border-border/60 p-4 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold">Retrieval &amp; Embedding</h2>
          </div>
          <Badge variant="outline" className="text-[10px]">
            {data.availability}
          </Badge>
        </div>

        <dl className="grid grid-cols-2 gap-3 text-xs">
          <div>
            <dt className="text-muted-foreground">Avg Embedding Duration</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.embedding.averageDurationMs, 'ms')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Avg Retrieval Duration</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.retrieval.averageDurationMs, 'ms')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Avg Retrieved Chunks</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.retrieval.averageChunks, 'chunks')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Failures / Empty</dt>
            <dd className="font-semibold mt-0.5">
              {data.retrieval.failureCount ?? 'Unavailable'} /{' '}
              {data.retrieval.emptyCount ?? 'Unavailable'}
            </dd>
          </div>
        </dl>

        {stageEntries.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-medium text-muted-foreground">
              Observed Stage Breakdown
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px]">
              {stageEntries.map(([stage, stats]) => (
                <div key={stage} className="rounded-md border border-border/50 px-2.5 py-1.5">
                  <p className="font-medium capitalize">{stage}</p>
                  <p className="text-muted-foreground">
                    {stats.averageDurationMs !== null ? `${stats.averageDurationMs} ms` : '—'} (
                    {stats.count})
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        <p className="text-[11px] text-muted-foreground">
          Retrieval trends over time: <strong>Unsupported</strong> (process-local cumulative
          histograms).
        </p>
      </Card>

      <Card
        id="generation-performance"
        data-testid="section-generation-performance"
        className="rounded-xl border-border/60 p-4 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold">Generation</h2>
          </div>
          <Badge variant="outline" className="text-[10px]">
            {data.availability}
          </Badge>
        </div>

        <dl className="grid grid-cols-2 gap-3 text-xs">
          <div>
            <dt className="text-muted-foreground">Provider / Model</dt>
            <dd className="font-semibold mt-0.5 truncate">
              {health?.provider.providerId ?? 'Unavailable'} ·{' '}
              {health?.models.llm.configuredIdentifier ?? 'Unavailable'}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Provider Generation Duration</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.generation.averageDurationMs, 'ms')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Avg Time to First Token</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.generation.averageTtftMs, 'ms')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Generation Failures</dt>
            <dd className="font-semibold mt-0.5">
              {fmt(data.generation.failureCount, 'failures')}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Provider Prompt Tokens</dt>
            <dd className="font-semibold mt-0.5">{fmt(data.generation.promptTokens, 'tokens')}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Provider Output Tokens</dt>
            <dd className="font-semibold mt-0.5">
              {fmt(data.generation.completionTokens, 'tokens')}
            </dd>
          </div>
        </dl>

        {streamingEntries.length > 0 && (
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            {streamingEntries.map(([outcome, count]) => (
              <Badge key={outcome} variant="secondary" className="text-[10px]">
                Stream {outcome}: {count}
              </Badge>
            ))}
          </div>
        )}

        <p className="text-[11px] text-muted-foreground">
          Note: Provider generation duration excludes RAG retrieval and persistence included in
          end-to-end AI request latency. Token counts are shown only when reported by the provider.
        </p>
      </Card>
    </div>
  );
};
