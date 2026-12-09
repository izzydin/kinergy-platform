import React, { useMemo, useState } from 'react';
import { FileWarning } from 'lucide-react';
import { Badge, Button, Card } from '@kinergy-platform/ui';
import type {
  AiOperationsIncidentItem,
  TelemetryDataAvailability,
} from '../types/ai-operations.types';

export interface RecentErrorsSectionProps {
  readonly availability: TelemetryDataAvailability;
  readonly items: readonly AiOperationsIncidentItem[];
}

export const RecentErrorsSection: React.FC<RecentErrorsSectionProps> = ({
  availability,
  items,
}) => {
  const [severityFilter, setSeverityFilter] = useState<'ALL' | 'ERROR' | 'WARN'>('ALL');
  const [searchTerm, setSearchTerm] = useState('');

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return items.filter((item) => {
      if (severityFilter !== 'ALL' && item.severity !== severityFilter) {
        return false;
      }
      if (!q) return true;
      return (
        item.component.toLowerCase().includes(q) ||
        (item.stage ?? '').toLowerCase().includes(q) ||
        (item.errorCategory ?? '').toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
      );
    });
  }, [items, severityFilter, searchTerm]);

  return (
    <Card
      id="recent-operational-errors"
      data-testid="section-recent-errors"
      className="rounded-xl border-border/60 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileWarning className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Recent Operational Errors &amp; Incidents</h2>
        </div>
        <Badge variant="outline" className="text-[10px]">
          {availability} ({filtered.length}/{items.length})
        </Badge>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Filter errors by severity" className="inline-flex gap-1">
          {(['ALL', 'ERROR', 'WARN'] as const).map((sev) => (
            <Button
              key={sev}
              type="button"
              size="sm"
              variant={severityFilter === sev ? 'default' : 'outline'}
              aria-pressed={severityFilter === sev}
              onClick={() => setSeverityFilter(sev)}
              className="h-7 px-2.5 text-xs"
            >
              {sev}
            </Button>
          ))}
        </div>

        <input
          type="search"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder="Filter component, stage, or category..."
          aria-label="Filter operational errors"
          className="h-8 w-full sm:w-64 rounded-md border border-border/60 bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="text-xs text-muted-foreground py-2">
          No operational warnings or errors match the current filter.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-border/50 text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Timestamp (UTC)</th>
                <th className="py-2 pr-3 font-medium">Severity</th>
                <th className="py-2 pr-3 font-medium">Component</th>
                <th className="py-2 pr-3 font-medium">Stage</th>
                <th className="py-2 pr-3 font-medium">Error Category</th>
                <th className="py-2 pr-3 font-medium">Outcome</th>
                <th className="py-2 font-medium">Correlation</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item, idx) => (
                <tr key={`${item.timestamp}-${idx}`} className="border-b border-border/30">
                  <td className="py-2 pr-3 whitespace-nowrap font-mono text-[11px]">
                    {new Date(item.timestamp).toISOString().replace('T', ' ').slice(0, 19)}
                  </td>
                  <td className="py-2 pr-3">
                    <Badge
                      variant={item.severity === 'ERROR' ? 'destructive' : 'outline'}
                      className="text-[10px]"
                    >
                      {item.severity}
                    </Badge>
                  </td>
                  <td className="py-2 pr-3">{item.component}</td>
                  <td className="py-2 pr-3">{item.stage ?? '—'}</td>
                  <td className="py-2 pr-3 font-medium">{item.errorCategory ?? item.category}</td>
                  <td className="py-2 pr-3">{item.outcome ?? '—'}</td>
                  <td className="py-2 font-mono text-[11px]">{item.correlationId ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-[11px] text-muted-foreground">
        Redacted operational telemetry only (distinct from AI-10 security audit logs). Prompts,
        document contents, credentials, and raw stack traces are never displayed.
      </p>
    </Card>
  );
};
