import { z } from 'zod';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  AiRunOutcome,
  IAiRunTracerPort,
  StartAiRunOptions,
  generateRunId,
} from '../../observability/ai-run-tracer.port';
import { LangSmithPayloadSanitizer } from '../../observability/langsmith-payload-sanitizer';
import { NoopRunTracerAdapter } from '../../observability/noop-run-tracer.adapter';
import { ISchedulingToolHandler } from '../contracts/scheduling-tool.contract';
import { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';

interface CapturedSpan {
  readonly name: string;
  readonly runType: StartAiRunOptions['runType'];
  readonly parentRunId?: string;
  readonly metadata: Record<string, unknown>;
  readonly outputs: Record<string, unknown>;
  outcome?: AiRunOutcome;
}

class RecordingRunTracer implements IAiRunTracerPort {
  public readonly spans: CapturedSpan[] = [];
  private readonly throwOnRecord: boolean;

  constructor(options?: { throwOnRecord?: boolean }) {
    this.throwOnRecord = options?.throwOnRecord === true;
  }

  public isEnabled(): boolean {
    return true;
  }

  public getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  public startSpan(options: StartAiRunOptions): AiRunHandle {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const runId = generateRunId();
    const traceId = parent?.traceId ?? generateRunId();
    const captured: CapturedSpan = {
      name: options.name,
      runType: options.runType,
      parentRunId: parent?.runId,
      metadata: { ...(options.metadata ?? {}) },
      outputs: {},
    };
    this.spans.push(captured);

    const throwIfConfigured = () => {
      if (this.throwOnRecord) {
        throw new Error('Simulated telemetry exporter failure');
      }
    };

    return {
      runId,
      traceId,
      isRecording: true,
      setMetadata: (meta) => {
        throwIfConfigured();
        Object.assign(captured.metadata, meta);
      },
      addTags: () => undefined,
      setInputs: () => undefined,
      setOutputs: (out) => {
        throwIfConfigured();
        Object.assign(captured.outputs, out);
      },
      setOutcome: (outcome) => {
        throwIfConfigured();
        captured.outcome = outcome;
      },
      recordSafeError: () => undefined,
      end: async () => undefined,
    };
  }

  public async runInSpan<T>(
    options: StartAiRunOptions,
    fn: (run: AiRunHandle) => Promise<T>,
  ): Promise<T> {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const handle = this.startSpan(options);
    const nextCtx: AiRunContext = {
      traceId: handle.traceId,
      runId: handle.runId,
      parentRunId: parent?.runId,
      sampled: true,
    };
    return AiRunContextStore.run(nextCtx, () => fn(handle));
  }

  public async flush(): Promise<void> {
    return undefined;
  }

  public async shutdown(): Promise<void> {
    return undefined;
  }
}

function makeTrustedContext(
  overrides?: Partial<TrustedGraphExecutionContext>,
): TrustedGraphExecutionContext {
  return {
    actorId: 'actor-therapist-1',
    roles: ['Therapist'],
    tenantId: 'tenant-kinergy-1',
    facilityId: 'facility-1',
    permissions: ['appointments.read', 'appointments.create', 'appointments.update'],
    conversationId: 'conv-secret-123',
    executionId: 'exec-123',
    correlationId: 'corr-123',
    requestId: 'req-123',
    ...overrides,
  };
}

describe('AI-15.5.5 Scheduling Tools & Appointment Operations Tracing', () => {
  const trustedContextService = new TrustedExecutionContextService({
    isEnabled: () => true,
    listRegisteredGraphIds: () => [],
    execute: jest.fn(),
    getState: jest.fn(),
  });

  function createBoundary(tracer: IAiRunTracerPort): SchedulingToolBoundaryService {
    return new SchedulingToolBoundaryService(trustedContextService, undefined, undefined, tracer);
  }

  it('traces check_appointment_availability with safe candidate_count and no raw slots or dates', async () => {
    const tracer = new RecordingRunTracer();
    const boundary = createBoundary(tracer);

    const availabilityHandler: ISchedulingToolHandler<
      { professionalId: string },
      { slots: Array<{ startIso: string; professionalName: string }> }
    > = {
      definition: {
        name: 'check_appointment_availability',
        description: 'Check availability',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['appointments.read'],
        requiresConfirmation: false,
        inputSchema: z.object({ professionalId: z.string() }),
        outputSchema: z.object({
          slots: z.array(z.object({ startIso: z.string(), professionalName: z.string() })),
        }),
      },
      execute: async () => ({
        slots: [
          { startIso: '2026-06-01T10:00:00Z', professionalName: 'Dr. Secret Name' },
          { startIso: '2026-06-01T11:00:00Z', professionalName: 'Dr. Secret Name' },
        ],
      }),
    };
    boundary.registerTool(availabilityHandler);

    const result = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: { professionalId: 'prof-secret-1' },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: true },
    });

    expect(result.ok).toBe(true);
    expect(tracer.spans).toHaveLength(1);
    const span = tracer.spans[0]!;
    expect(span.name).toBe('scheduling.tool.check_appointment_availability');
    expect(span.runType).toBe('tool');
    expect(span.outcome).toBe('SUCCESS');
    expect(span.metadata).toMatchObject({
      subsystem: 'scheduling',
      tool_name: 'check_appointment_availability',
      tool_category: 'availability',
      operation_category: 'CHECK_AVAILABILITY',
      access_mode: 'READ_ONLY',
      permission_outcome: 'ALLOWED',
      candidate_count: 2,
      availability_outcome: 'AVAILABLE',
      retry_count: 0,
    });
    const serialized = JSON.stringify(span);
    expect(serialized).not.toContain('2026-06-01');
    expect(serialized).not.toContain('Dr. Secret Name');
    expect(serialized).not.toContain('prof-secret-1');
  });

  it('traces empty availability as EMPTY with NO_AVAILABILITY', async () => {
    const tracer = new RecordingRunTracer();
    const boundary = createBoundary(tracer);

    boundary.registerTool({
      definition: {
        name: 'check_appointment_availability',
        description: 'Check availability',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['appointments.read'],
        requiresConfirmation: false,
        inputSchema: z.object({ professionalId: z.string() }),
        outputSchema: z.object({ slots: z.array(z.unknown()) }),
      },
      execute: async () => ({ slots: [] }),
    });

    const result = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: { professionalId: 'prof-1' },
      trustedContext: makeTrustedContext(),
    });

    expect(result.ok).toBe(true);
    const span = tracer.spans[0]!;
    expect(span.outcome).toBe('EMPTY');
    expect(span.metadata['candidate_count']).toBe(0);
    expect(span.metadata['availability_outcome']).toBe('NO_AVAILABILITY');
  });

  it('traces tool timeout as TIMEOUT and authorization failure as DENIED', async () => {
    const tracer = new RecordingRunTracer();
    const boundary = createBoundary(tracer);

    boundary.registerTool({
      definition: {
        name: 'check_appointment_availability',
        description: 'Check availability',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['appointments.read'],
        requiresConfirmation: false,
        inputSchema: z.object({ professionalId: z.string() }),
        outputSchema: z.object({ slots: z.array(z.unknown()) }),
      },
      execute: async () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ slots: [] }), 200);
        }),
    });

    const timeoutRes = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: { professionalId: 'prof-1' },
      trustedContext: makeTrustedContext(),
      governance: { timeoutMs: 50, maxTransientRetries: 0 },
    });

    expect(timeoutRes.ok).toBe(false);
    expect(tracer.spans[0]!.outcome).toBe('TIMEOUT');
    expect(tracer.spans[0]!.metadata['error_code']).toBe('TOOL_TIMEOUT');

    const unauthRes = await boundary.invoke({
      toolName: 'check_appointment_availability',
      rawArguments: { professionalId: 'prof-1' },
      trustedContext: makeTrustedContext({ permissions: [] }),
    });

    expect(unauthRes.ok).toBe(false);
    expect(tracer.spans[1]!.outcome).toBe('FAILED');
    expect(tracer.spans[1]!.metadata['error_code']).toBe('TOOL_UNAUTHORIZED');
    expect(tracer.spans[1]!.metadata['permission_outcome']).toBe('DENIED');
  });

  it('traces create_appointment and idempotent ALREADY_COMPLETED without leaking appointment/client IDs', async () => {
    const tracer = new RecordingRunTracer();
    const boundary = createBoundary(tracer);
    let callCount = 0;

    boundary.registerTool({
      definition: {
        name: 'create_appointment',
        description: 'Create appointment',
        accessMode: 'MUTATING',
        requiredPermissions: ['appointments.create'],
        requiresConfirmation: true,
        inputSchema: z.object({ operationId: z.string() }),
        outputSchema: z.object({
          status: z.enum(['CREATED', 'ALREADY_COMPLETED']),
          appointmentId: z.string(),
          appointmentType: z.string(),
          clientName: z.string(),
        }),
      },
      execute: async () => {
        callCount += 1;
        return {
          status: callCount === 1 ? 'CREATED' : 'ALREADY_COMPLETED',
          appointmentId: 'appt-secret-999',
          appointmentType: 'FOLLOW_UP',
          clientName: 'Patient Secret Maria',
        };
      },
    });

    const first = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operationId: 'op-1' },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });
    const second = await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operationId: 'op-1' },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(tracer.spans).toHaveLength(2);

    expect(tracer.spans[0]!.name).toBe('scheduling.tool.create_appointment');
    expect(tracer.spans[0]!.metadata).toMatchObject({
      tool_category: 'appointment_mutation',
      operation_category: 'CREATE',
      access_mode: 'MUTATING',
      idempotency_outcome: 'EXECUTED',
      appointment_type: 'FOLLOW_UP',
    });
    expect(tracer.spans[1]!.metadata['idempotency_outcome']).toBe('ALREADY_COMPLETED');

    const serialized = JSON.stringify(tracer.spans);
    expect(serialized).not.toContain('appt-secret-999');
    expect(serialized).not.toContain('Patient Secret Maria');
    expect(serialized).not.toContain('tenant-kinergy-1');
  });

  it('isolates telemetry failures so mutating tools execute once and succeed', async () => {
    const tracer = new RecordingRunTracer({ throwOnRecord: true });
    const boundary = createBoundary(tracer);
    let executions = 0;

    boundary.registerTool({
      definition: {
        name: 'cancel_appointment',
        description: 'Cancel appointment',
        accessMode: 'MUTATING',
        requiredPermissions: ['appointments.update'],
        requiresConfirmation: true,
        inputSchema: z.object({ operationId: z.string() }),
        outputSchema: z.object({ status: z.literal('CANCELLED') }),
      },
      execute: async () => {
        executions += 1;
        return { status: 'CANCELLED' };
      },
    });

    const result = await boundary.invoke({
      toolName: 'cancel_appointment',
      rawArguments: { operationId: 'op-cancel-1' },
      trustedContext: makeTrustedContext(),
      governance: { readOnlyOnly: false },
    });

    expect(result.ok).toBe(true);
    expect(executions).toBe(1);
  });

  it('preserves zero-overhead behavior when NoopRunTracerAdapter is active', async () => {
    const boundary = createBoundary(new NoopRunTracerAdapter());
    boundary.registerTool({
      definition: {
        name: 'find_appointments',
        description: 'Find appointments',
        accessMode: 'READ_ONLY',
        requiredPermissions: ['appointments.read'],
        requiresConfirmation: false,
        inputSchema: z.object({}),
        outputSchema: z.object({ appointments: z.array(z.unknown()) }),
      },
      execute: async () => ({ appointments: [{ id: 'a1' }] }),
    });

    const result = await boundary.invoke({
      toolName: 'find_appointments',
      rawArguments: {},
      trustedContext: makeTrustedContext(),
    });

    expect(result.ok).toBe(true);
  });

  it('sanitizer allows AI-15.5.5 operational keys while blocking sensitive keys', () => {
    const sanitizer = new LangSmithPayloadSanitizer();
    const res = sanitizer.sanitizeMetadata({
      tool_category: 'appointment_mutation',
      permission_outcome: 'ALLOWED',
      operation_category: 'CREATE',
      appointment_type: 'FOLLOW_UP',
      idempotency_outcome: 'EXECUTED',
      availability_outcome: 'AVAILABLE',
      client_id: 'secret-client',
      appointment_id: 'secret-appt',
      authorization_outcome: 'ALLOWED',
    } as Record<string, string>);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        tool_category: 'appointment_mutation',
        permission_outcome: 'ALLOWED',
        operation_category: 'CREATE',
        appointment_type: 'FOLLOW_UP',
        idempotency_outcome: 'EXECUTED',
        availability_outcome: 'AVAILABLE',
      });
    }
  });
});
