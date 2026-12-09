import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';

export interface TraceContextData {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly sampled: boolean;
  readonly tracestate?: string;
}

export interface ParsedTraceparent {
  readonly version: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
  readonly sampled: boolean;
}

const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const SAFE_TRACESTATE_REGEX = /^[\x20-\x7e]{1,512}$/;

/**
 * AsyncLocalStorage-backed W3C Trace Context store.
 * Immutable per execution scope to prevent cross-request contamination.
 */
export class TraceContext {
  private static readonly storage = new AsyncLocalStorage<TraceContextData>();

  public static run<R>(data: TraceContextData, callback: () => R): R {
    return this.storage.run(Object.freeze({ ...data }), callback);
  }

  public static current(): TraceContextData | null {
    return this.storage.getStore() ?? null;
  }
}

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function parseTraceparent(header: string | string[] | undefined): ParsedTraceparent | null {
  const raw =
    typeof header === 'string'
      ? header
      : Array.isArray(header) && typeof header[0] === 'string'
        ? header[0]
        : null;
  if (!raw) return null;

  const trimmed = raw.trim().toLowerCase();
  const match = TRACEPARENT_REGEX.exec(trimmed);
  if (!match) return null;

  const [, version, traceId, spanId, traceFlags] = match;
  if (!version || !traceId || !spanId || !traceFlags) return null;
  if (version === 'ff') return null;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;

  const flagsByte = Number.parseInt(traceFlags, 16);
  const sampled = (flagsByte & 0x01) === 0x01;

  return {
    version,
    traceId,
    spanId,
    traceFlags,
    sampled,
  };
}

export function formatTraceparent(
  ctx: Pick<TraceContextData, 'traceId' | 'spanId' | 'sampled'>,
): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled ? '01' : '00'}`;
}

export function normalizeTracestate(header: string | string[] | undefined): string | undefined {
  const raw =
    typeof header === 'string'
      ? header
      : Array.isArray(header) && typeof header[0] === 'string'
        ? header[0]
        : null;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!SAFE_TRACESTATE_REGEX.test(trimmed)) return undefined;
  return trimmed;
}
