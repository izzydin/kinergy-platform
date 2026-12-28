import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type E2eExecutionProfile = 'FAST_ACCEPTANCE' | 'FULL_INTEGRATION' | 'MODEL_BACKED';

export interface ProfileRequirements {
  readonly profile: E2eExecutionProfile;
  readonly requiresDatabase: boolean;
  readonly requiresOllama: boolean;
  readonly requiresLangSmith: boolean;
}

export interface CapturedOutboundTelemetry {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
  readonly parsedBody?: unknown;
}

export interface E2eTestEnvironment {
  readonly testRunId: string;
  readonly tenantId: string;
  readonly facilityId: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly tempDir: string;
  readonly profile: ProfileRequirements;
  readonly envConfig: Readonly<Record<string, string>>;
  readonly checkpoints: Map<string, Record<string, unknown>>;
  readonly toolCalls: Array<{ toolName: string; args: Record<string, unknown>; status: string }>;
  readonly outboundTelemetry: CapturedOutboundTelemetry[];
  readonly metricsCounters: Map<string, number>;
  readonly fetchCapture: (
    url: string,
    init?: { headers?: Record<string, string>; body?: BodyInit | null },
  ) => Promise<Response>;
  cleanup(): void;
}

export function resolveProfileRequirements(profile: E2eExecutionProfile): ProfileRequirements {
  switch (profile) {
    case 'FAST_ACCEPTANCE':
      return {
        profile,
        requiresDatabase: false,
        requiresOllama: false,
        requiresLangSmith: false,
      };
    case 'FULL_INTEGRATION':
      return {
        profile,
        requiresDatabase: true,
        requiresOllama: false,
        requiresLangSmith: false,
      };
    case 'MODEL_BACKED':
      return {
        profile,
        requiresDatabase: true,
        requiresOllama: true,
        requiresLangSmith: false,
      };
  }
}

export function createE2eTestEnvironment(options?: {
  profile?: E2eExecutionProfile;
  langSmithEnabled?: boolean;
  langSmithStatusCode?: number;
  throwNetworkError?: boolean;
}): E2eTestEnvironment {
  const testRunId = randomUUID().slice(0, 8);
  const profile = resolveProfileRequirements(options?.profile ?? 'FAST_ACCEPTANCE');
  const tempDir = mkdtempSync(join(tmpdir(), `kinergy-e2e-${testRunId}-`));
  const checkpoints = new Map<string, Record<string, unknown>>();
  const toolCalls: Array<{ toolName: string; args: Record<string, unknown>; status: string }> = [];
  const outboundTelemetry: CapturedOutboundTelemetry[] = [];
  const metricsCounters = new Map<string, number>();

  const envConfig: Record<string, string> = {
    NODE_ENV: 'test',
    AI_LANGSMITH_ENABLED: options?.langSmithEnabled ? 'true' : 'false',
    AI_LANGSMITH_INPUTS_ENABLED: 'false',
    AI_LANGSMITH_OUTPUTS_ENABLED: 'false',
    AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS: 'false',
  };

  const fetchCapture = async (
    url: string,
    init?: { headers?: Record<string, string>; body?: BodyInit | null },
  ): Promise<Response> => {
    if (options?.throwNetworkError) {
      throw new Error('ECONNREFUSED: Simulated LangSmith network failure');
    }
    const bodyText = init?.body
      ? typeof init.body === 'string'
        ? init.body
        : await new Response(init.body).text()
      : '';
    let parsedBody: unknown;
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : undefined;
    } catch {
      parsedBody = undefined;
    }
    outboundTelemetry.push({
      url,
      headers: { ...(init?.headers ?? {}) },
      bodyText,
      parsedBody,
    });
    const status = options?.langSmithStatusCode ?? 202;
    return new Response(JSON.stringify({ ok: status >= 200 && status < 300 }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };

  return {
    testRunId,
    tenantId: `syn-tenant-${testRunId}`,
    facilityId: `syn-facility-${testRunId}`,
    conversationId: `syn-conv-${testRunId}`,
    threadId: `syn-thread-${testRunId}`,
    tempDir,
    profile,
    envConfig: Object.freeze(envConfig),
    checkpoints,
    toolCalls,
    outboundTelemetry,
    metricsCounters,
    fetchCapture,
    cleanup(): void {
      checkpoints.clear();
      toolCalls.length = 0;
      outboundTelemetry.length = 0;
      metricsCounters.clear();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}
