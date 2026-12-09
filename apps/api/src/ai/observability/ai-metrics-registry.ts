import {
  AiMetricDefinition,
  AiMetricLabels,
  AiMetricName,
  PROHIBITED_METRIC_LABELS,
} from './ai-metrics.types';

export interface HistogramSeriesSnapshot {
  readonly labels: Readonly<Record<string, string>>;
  readonly count: number;
  readonly sum: number;
  readonly buckets: Readonly<Record<string, number>>;
}

export interface ScalarSeriesSnapshot {
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

export interface AiMetricSnapshot {
  readonly definition: AiMetricDefinition;
  readonly scalarSeries: readonly ScalarSeriesSnapshot[];
  readonly histogramSeries: readonly HistogramSeriesSnapshot[];
}

interface InternalHistogramState {
  readonly labels: Readonly<Record<string, string>>;
  count: number;
  sum: number;
  readonly bucketCounts: number[];
}

interface InternalScalarState {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
}

interface RegisteredMetricEntry {
  readonly definition: AiMetricDefinition;
  readonly scalars: Map<string, InternalScalarState>;
  readonly histograms: Map<string, InternalHistogramState>;
}

const DEFAULT_MAX_SERIES_PER_METRIC = 200;
const MAX_LABEL_VALUE_LENGTH = 64;

function cleanLabelValue(raw: string | number | boolean): string {
  const normalized = String(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (
    /Bearer\s+[A-Za-z0-9._~+/=-]+/i.test(normalized) ||
    /sk-[A-Za-z0-9_-]{8,}/.test(normalized) ||
    /postgres(?:ql)?:\/\/\S+/i.test(normalized) ||
    /https?:\/\/\S+/i.test(normalized)
  ) {
    return '[REDACTED]';
  }
  return normalized.slice(0, MAX_LABEL_VALUE_LENGTH);
}

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatLabelsKey(labels: Readonly<Record<string, string>>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}=${labels[k]}`).join('|');
}

function formatPrometheusLabels(labels: Readonly<Record<string, string>>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return `{${keys.map((k) => `${k}="${escapePrometheusLabelValue(labels[k]!)}"`).join(',')}}`;
}

/**
 * Deterministic, bounded-cardinality, zero-dependency Prometheus-compatible
 * metrics registry for Kynergy AI observability.
 */
export class AiMetricsRegistry {
  private readonly metrics = new Map<string, RegisteredMetricEntry>();
  private readonly maxSeriesPerMetric: number;

  constructor(maxSeriesPerMetric = DEFAULT_MAX_SERIES_PER_METRIC) {
    this.maxSeriesPerMetric = Math.max(10, maxSeriesPerMetric);
  }

  /**
   * Idempotently registers a metric definition. Repeated calls with the same
   * name and type return the existing entry without throwing duplicate errors.
   */
  public register(definition: AiMetricDefinition): void {
    const existing = this.metrics.get(definition.name);
    if (existing) {
      if (existing.definition.type !== definition.type) {
        throw new Error(
          `Metric '${definition.name}' already registered with type '${existing.definition.type}'.`,
        );
      }
      return;
    }

    this.metrics.set(definition.name, {
      definition,
      scalars: new Map(),
      histograms: new Map(),
    });
  }

  public hasMetric(name: string): boolean {
    return this.metrics.has(name);
  }

  public listMetricNames(): string[] {
    return Array.from(this.metrics.keys()).sort();
  }

  public sanitizeLabels(
    allowedLabels: readonly string[],
    rawLabels?: AiMetricLabels,
  ): Readonly<Record<string, string>> {
    if (!rawLabels) return {};
    const allowSet = new Set(allowedLabels);
    const cleaned: Record<string, string> = {};

    for (const [key, value] of Object.entries(rawLabels)) {
      if (value === undefined || PROHIBITED_METRIC_LABELS.has(key) || !allowSet.has(key)) {
        continue;
      }
      const strVal = cleanLabelValue(value);
      if (strVal.length > 0) {
        cleaned[key] = strVal;
      }
    }

    return cleaned;
  }

  public increment(name: AiMetricName, rawLabels?: AiMetricLabels, amount = 1): boolean {
    if (!Number.isFinite(amount) || amount < 0) {
      return false;
    }
    const entry = this.metrics.get(name);
    if (!entry || entry.definition.type !== 'counter') {
      return false;
    }

    const labels = this.sanitizeLabels(entry.definition.allowedLabels, rawLabels);
    const key = formatLabelsKey(labels);
    let series = entry.scalars.get(key);
    if (!series) {
      if (entry.scalars.size >= this.maxSeriesPerMetric) {
        return false;
      }
      series = { labels, value: 0 };
      entry.scalars.set(key, series);
    }
    series.value += amount;
    return true;
  }

  public setGauge(name: AiMetricName, value: number, rawLabels?: AiMetricLabels): boolean {
    if (!Number.isFinite(value)) {
      return false;
    }
    const entry = this.metrics.get(name);
    if (!entry || entry.definition.type !== 'gauge') {
      return false;
    }

    const labels = this.sanitizeLabels(entry.definition.allowedLabels, rawLabels);
    const key = formatLabelsKey(labels);
    let series = entry.scalars.get(key);
    if (!series) {
      if (entry.scalars.size >= this.maxSeriesPerMetric) {
        return false;
      }
      series = { labels, value };
      entry.scalars.set(key, series);
    } else {
      series.value = value;
    }
    return true;
  }

  public observe(name: AiMetricName, value: number, rawLabels?: AiMetricLabels): boolean {
    if (!Number.isFinite(value) || value < 0) {
      return false;
    }
    const entry = this.metrics.get(name);
    if (!entry || entry.definition.type !== 'histogram') {
      return false;
    }

    const buckets = entry.definition.buckets ?? [];
    const labels = this.sanitizeLabels(entry.definition.allowedLabels, rawLabels);
    const key = formatLabelsKey(labels);
    let series = entry.histograms.get(key);
    if (!series) {
      if (entry.histograms.size >= this.maxSeriesPerMetric) {
        return false;
      }
      series = {
        labels,
        count: 0,
        sum: 0,
        bucketCounts: new Array(buckets.length).fill(0),
      };
      entry.histograms.set(key, series);
    }

    series.count += 1;
    series.sum += value;
    for (let i = 0; i < buckets.length; i++) {
      if (value <= buckets[i]!) {
        series.bucketCounts[i] = (series.bucketCounts[i] ?? 0) + 1;
      }
    }
    return true;
  }

  public getMetricSnapshot(name: AiMetricName): AiMetricSnapshot | undefined {
    const entry = this.metrics.get(name);
    if (!entry) return undefined;

    const buckets = entry.definition.buckets ?? [];
    return {
      definition: entry.definition,
      scalarSeries: Array.from(entry.scalars.values()).map((s) => ({
        labels: { ...s.labels },
        value: s.value,
      })),
      histogramSeries: Array.from(entry.histograms.values()).map((h) => {
        const bucketMap: Record<string, number> = {};
        for (let i = 0; i < buckets.length; i++) {
          bucketMap[String(buckets[i]!)] = h.bucketCounts[i] ?? 0;
        }
        bucketMap['+Inf'] = h.count;
        return {
          labels: { ...h.labels },
          count: h.count,
          sum: Math.round(h.sum * 1000) / 1000,
          buckets: bucketMap,
        };
      }),
    };
  }

  public renderPrometheusText(): string {
    const lines: string[] = [];

    for (const entry of this.metrics.values()) {
      const { definition } = entry;
      lines.push(`# HELP ${definition.name} ${definition.description}`);
      lines.push(`# TYPE ${definition.name} ${definition.type}`);

      if (definition.type === 'histogram') {
        const buckets = definition.buckets ?? [];
        for (const series of entry.histograms.values()) {
          for (let i = 0; i < buckets.length; i++) {
            const bucketLabels = formatPrometheusLabels({
              ...series.labels,
              le: String(buckets[i]!),
            });
            lines.push(`${definition.name}_bucket${bucketLabels} ${series.bucketCounts[i] ?? 0}`);
          }
          const infLabels = formatPrometheusLabels({ ...series.labels, le: '+Inf' });
          lines.push(`${definition.name}_bucket${infLabels} ${series.count}`);
          const baseLabels = formatPrometheusLabels(series.labels);
          lines.push(`${definition.name}_sum${baseLabels} ${series.sum}`);
          lines.push(`${definition.name}_count${baseLabels} ${series.count}`);
        }
      } else {
        for (const series of entry.scalars.values()) {
          const baseLabels = formatPrometheusLabels(series.labels);
          lines.push(`${definition.name}${baseLabels} ${series.value}`);
        }
      }
    }

    return `${lines.join('\n')}\n`;
  }

  /**
   * Resets all recorded time-series values while preserving registered metric definitions.
   */
  public resetValues(): void {
    for (const entry of this.metrics.values()) {
      entry.scalars.clear();
      entry.histograms.clear();
    }
  }

  /**
   * Clears all registered metrics and recorded values (intended for unit test teardown).
   */
  public clear(): void {
    this.metrics.clear();
  }
}
