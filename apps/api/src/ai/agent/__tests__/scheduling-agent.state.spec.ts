import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { END, START, StateGraph } from '@langchain/langgraph';
import {
  InMemoryLangGraphCheckpointerAdapter,
  PROHIBITED_STATE_AUTH_FIELDS,
  SCHEDULING_AGENT_STATE_VERSION,
  SCHEDULING_AGENT_WORKFLOW_ID,
  SchedulingAgentAnnotation,
  createInitialSchedulingAgentState,
  resolveEffectiveProfessionalPreference,
  validateSchedulingAgentState,
} from '../index';

describe('SchedulingAgentState Contract & LangGraph Annotation (AI-13.2.1)', () => {
  it('constructs a valid initial state with schema version and conversation references', () => {
    const initial = createInitialSchedulingAgentState({
      conversationId: 'conv-uuid-1',
      lastTurnId: 'turn-uuid-1',
      lastUserMessageId: 'msg-uuid-1',
      correlationId: 'corr-123',
      updatedAtIso: '2026-12-17T20:00:00.000Z',
    });

    expect(initial.phase).toBe('INITIALIZING');
    expect(initial.intent).toBe('UNKNOWN');
    expect(initial.conversationRef).toEqual({
      conversationId: 'conv-uuid-1',
      lastTurnId: 'turn-uuid-1',
      lastUserMessageId: 'msg-uuid-1',
    });
    expect(initial.metadata).toEqual({
      stateSchemaVersion: SCHEDULING_AGENT_STATE_VERSION,
      workflowId: SCHEDULING_AGENT_WORKFLOW_ID,
      correlationId: 'corr-123',
      updatedAtIso: '2026-12-17T20:00:00.000Z',
    });
    expect(initial.error).toBeNull();
  });

  it('rejects prohibited trusted authorization fields and unknown keys in runtime validation', () => {
    const valid = createInitialSchedulingAgentState({ conversationId: 'conv-1' });

    for (const authField of PROHIBITED_STATE_AUTH_FIELDS) {
      expect(() =>
        validateSchedulingAgentState({
          ...valid,
          [authField]: 'forged-value',
        }),
      ).toThrow(`must not contain trusted authorization field '${authField}'`);
    }

    expect(() =>
      validateSchedulingAgentState({
        ...valid,
        unexpectedExtraField: 'not-allowed',
      }),
    ).toThrow();
  });

  it('rejects invalid schema version, phase, intent, or malformed validated references', () => {
    const valid = createInitialSchedulingAgentState({ conversationId: 'conv-1' });

    expect(() =>
      validateSchedulingAgentState({
        ...valid,
        metadata: { ...valid.metadata, stateSchemaVersion: 99 },
      }),
    ).toThrow();

    expect(() =>
      validateSchedulingAgentState({
        ...valid,
        phase: 'NON_EXISTENT_PHASE',
      }),
    ).toThrow();

    expect(() =>
      validateSchedulingAgentState({
        ...valid,
        validatedState: {
          ...valid.validatedState,
          appointmentRef: {
            appointmentId: 'appt-1',
            expectedVersion: 0,
            validatedAtIso: '2026-12-17T20:00:00.000Z',
          },
        },
      }),
    ).toThrow();
  });

  it('supports deterministic reducer merges, clearing with null, and LangGraph checkpoint round-trip', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();

    const graph = new StateGraph(SchedulingAgentAnnotation)
      .addNode('extract', () => ({
        phase: 'GATHERING_INFO' as const,
        intent: 'CREATE_APPOINTMENT' as const,
        untrustedExtraction: {
          rawClientQuery: 'Carlos',
          rawProfessionalQuery: 'Maria',
          rawDateText: 'tomorrow',
          rawTimeText: '10:00',
          rawServiceTypeText: 'kinesiology',
          rawReasonText: null,
        },
      }))
      .addNode('validate_and_clear', (state) => ({
        phase: 'AWAITING_CONFIRMATION' as const,
        validatedState: {
          ...state.validatedState,
          clientRef: {
            id: 'client-uuid-1',
            displayLabel: 'Carlos Ruiz',
            validatedAtIso: '2026-12-17T20:01:00.000Z',
          },
          requestedSlot: {
            startTimeIso: '2026-12-18T10:00:00.000Z',
            endTimeIso: '2026-12-18T11:00:00.000Z',
            serviceType: AppointmentTypeEnum.TREATMENT,
            roomId: 'room-1',
          },
          clarification: null,
          pendingOperation: {
            proposalHash: 'hash-abc',
            operationType: 'BOOK',
            expiresAtIso: '2026-12-18T09:00:00.000Z',
          },
        },
      }))
      .addEdge(START, 'extract')
      .addEdge('extract', 'validate_and_clear')
      .addEdge('validate_and_clear', END)
      .compile({ checkpointer: checkpointer.getCheckpointer() });

    const initial = createInitialSchedulingAgentState({ conversationId: 'conv-roundtrip-1' });
    const result = await graph.invoke(initial, {
      configurable: { thread_id: 'conv-roundtrip-1' },
    });

    const validatedResult = validateSchedulingAgentState(result);
    expect(validatedResult.phase).toBe('AWAITING_CONFIRMATION');
    expect(validatedResult.intent).toBe('CREATE_APPOINTMENT');
    expect(validatedResult.untrustedExtraction.rawClientQuery).toBe('Carlos');
    expect(validatedResult.validatedState.clientRef?.id).toBe('client-uuid-1');
    expect(validatedResult.validatedState.requestedSlot?.serviceType).toBe(
      AppointmentTypeEnum.TREATMENT,
    );
    expect(validatedResult.validatedState.clarification).toBeNull();

    // Second turn clearing pendingOperation and error
    const cleared = await graph.invoke(
      {
        ...validatedResult,
        validatedState: {
          ...validatedResult.validatedState,
          pendingOperation: null,
        },
        error: null,
      },
      { configurable: { thread_id: 'conv-roundtrip-1' } },
    );

    const validatedCleared = validateSchedulingAgentState(cleared);
    expect(validatedCleared.metadata.stateSchemaVersion).toBe(SCHEDULING_AGENT_STATE_VERSION);

    // Verify checkpoint persistence round-trip
    const tuple = await checkpointer.getCheckpointer().getTuple({
      configurable: { thread_id: 'conv-roundtrip-1' },
    });
    expect(tuple).toBeDefined();
    const persistedValues = {
      ...((tuple?.checkpoint.channel_values ?? {}) as Record<string, unknown>),
    };
    delete persistedValues['__pregel_tasks'];
    expect(validateSchedulingAgentState(persistedValues).phase).toBe('AWAITING_CONFIRMATION');
  });

  it('deserializes legacy checkpoints without professionalPreference and supports all preference modes (AI-OPTIONAL-PRO-02)', () => {
    const legacyState = createInitialSchedulingAgentState({ conversationId: 'conv-legacy-1' });
    expect('professionalPreference' in legacyState.untrustedExtraction).toBe(false);
    expect('professionalPreference' in legacyState.validatedState).toBe(false);
    expect(validateSchedulingAgentState(legacyState)).toEqual(legacyState);
    expect(resolveEffectiveProfessionalPreference(legacyState)).toEqual({
      mode: 'UNSPECIFIED',
      requestedRole: null,
    });

    const legacyNamed = {
      ...legacyState,
      untrustedExtraction: {
        ...legacyState.untrustedExtraction,
        rawProfessionalQuery: 'Gio',
      },
    };
    expect(
      resolveEffectiveProfessionalPreference(validateSchedulingAgentState(legacyNamed)),
    ).toEqual({
      mode: 'SPECIFIC_PROFESSIONAL',
      requestedRole: null,
    });

    const roleState = validateSchedulingAgentState({
      ...legacyState,
      untrustedExtraction: {
        ...legacyState.untrustedExtraction,
        professionalPreference: {
          mode: 'ROLE_PREFERENCE',
          requestedRole: 'THERAPIST',
          rawMention: 'a therapist',
        },
      },
      validatedState: {
        ...legacyState.validatedState,
        professionalPreference: {
          mode: 'ROLE_PREFERENCE',
          requestedRole: 'THERAPIST',
        },
      },
    });
    expect(resolveEffectiveProfessionalPreference(roleState)).toEqual({
      mode: 'ROLE_PREFERENCE',
      requestedRole: 'THERAPIST',
    });

    const noPrefState = validateSchedulingAgentState({
      ...legacyState,
      validatedState: {
        ...legacyState.validatedState,
        professionalPreference: {
          mode: 'NO_PREFERENCE',
          requestedRole: null,
        },
      },
    });
    expect(resolveEffectiveProfessionalPreference(noPrefState)).toEqual({
      mode: 'NO_PREFERENCE',
      requestedRole: null,
    });
  });
});
