import { Test } from '@nestjs/testing';
import { AiConversation, IAiConversationRepositoryPort } from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import {
  AgentRuntimeModule,
  ILangGraphDefinition,
  ISchedulingIntentExtractorPort,
  SCHEDULING_CLARIFICATION_GRAPH_ID,
  SCHEDULING_EXTRACTION_PORT,
  SchedulingClarificationGraph,
  SchedulingConversationContinuityService,
  SchedulingExtractionException,
  SchedulingExtractionOutcome,
  SchedulingExtractionResult,
  createEmptySchedulingExtractionResult,
} from '../index';

describe('SchedulingClarificationGraph (AI-13.3.4)', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    roles: ['Receptionist'],
    permissions: ['appointments.read', 'appointments.create'],
  };

  const makeConv = (id: string): AiConversation =>
    AiConversation.reconstitute({
      id,
      tenantId: 'tenant-1',
      userId: 'staff-1',
      title: 'Scheduling Chat',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });

  const makeExtraction = (
    overrides: Partial<SchedulingExtractionResult> = {},
  ): SchedulingExtractionResult => ({
    ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
    intentClassification: {
      intent: 'CREATE_APPOINTMENT',
      isClear: true,
      ambiguityReason: null,
    },
    ...overrides,
  });

  const setup = async (extractMock: jest.Mock<Promise<SchedulingExtractionOutcome>>) => {
    const mockExtractor: ISchedulingIntentExtractorPort = {
      extract: extractMock,
    };

    const mockRepo: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) => {
        if (tenantId !== 'tenant-1') {
          return null;
        }
        return makeConv(id);
      }),
    };

    const graphDef = new SchedulingClarificationGraph(mockExtractor);

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          {
            ...DEFAULT_AI_CONFIG,
            enabled: true,
            langgraphEnabled: true,
            langgraphCheckpointerProvider: 'memory',
          },
          undefined,
          [graphDef as unknown as ILangGraphDefinition<unknown, unknown>],
          mockRepo as IAiConversationRepositoryPort,
        ),
      ],
    })
      .overrideProvider(SCHEDULING_EXTRACTION_PORT)
      .useValue(mockExtractor)
      .compile();

    return {
      moduleRef,
      continuity: moduleRef.get(SchedulingConversationContinuityService),
    };
  };

  const fixedNow = '2026-12-18T14:00:00.000Z';

  it('routes a complete CREATE_APPOINTMENT request to READY_FOR_ACTION without executing any booking', async () => {
    const extractMock = jest.fn().mockResolvedValue({
      modelIdentifier: 'qwen3:4b',
      promptVersion: 'v1',
      attempts: 1,
      durationMs: 25,
      extraction: makeExtraction({
        entities: {
          ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
          beneficiary: {
            rawMention: 'Carlos',
            normalizedName: 'Carlos',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'María',
            normalizedName: 'María',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: 'tomorrow',
            normalizedIsoDate: '2026-12-19',
            status: 'PRESENT',
            ambiguityNote: null,
          },
          requestedTime: {
            rawMention: '10 AM',
            normalizedTime24h: '10:00',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      }),
    });

    const { moduleRef, continuity } = await setup(extractMock);

    const res = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-ready',
      turnId: 'turn-1',
      userMessageId: 'msg-1',
      executionId: 'exec-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule Carlos tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });

    expect(res.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(res.executionResult.output?.intent).toBe('CREATE_APPOINTMENT');
    expect(res.executionResult.output?.validatedState.clarification).toBeNull();
    // Canonical entity resolution has NOT occurred yet
    expect(res.executionResult.output?.validatedState.clientRef).toBeNull();
    expect(res.executionResult.output?.validatedState.professionalRef).toBeNull();
    expect(res.executionResult.output?.validatedState.pendingOperation).toBeNull();

    await moduleRef.close();
  });

  it('requests clarification for missing beneficiary, ambiguous time, ambiguous beneficiary, and UNKNOWN intent', async () => {
    const extractMock = jest
      .fn()
      // 1. Missing beneficiary
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            assignedProfessional: {
              rawMention: 'María',
              normalizedName: 'María',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedDate: {
              rawMention: 'tomorrow',
              normalizedIsoDate: '2026-12-19',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedTime: {
              rawMention: '10 AM',
              normalizedTime24h: '10:00',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      })
      // 2. Ambiguous time ("10")
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            beneficiary: {
              rawMention: 'Carlos',
              normalizedName: 'Carlos',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            assignedProfessional: {
              rawMention: 'María',
              normalizedName: 'María',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedDate: {
              rawMention: 'tomorrow',
              normalizedIsoDate: '2026-12-19',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedTime: {
              rawMention: '10',
              normalizedTime24h: null,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      })
      // 3. Ambiguous beneficiary
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            beneficiary: {
              rawMention: 'Carlos',
              normalizedName: 'Carlos',
              status: 'AMBIGUOUS',
              ambiguityNote: 'Which Carlos do you mean?',
            },
          },
        }),
      })
      // 4. UNKNOWN intent
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
      });

    const { moduleRef, continuity } = await setup(extractMock);

    const missingBenef = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-miss-benef',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule tomorrow at 10 AM with María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(missingBenef.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(missingBenef.executionResult.output?.validatedState.clarification?.prompt).toContain(
      'client/beneficiary name',
    );

    const ambigTime = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-ambig-time',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule Carlos with María tomorrow at 10',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(ambigTime.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(ambigTime.executionResult.output?.validatedState.clarification?.prompt).toContain(
      'AM or PM',
    );

    const ambigBenef = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-ambig-benef',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e3',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Schedule Carlos',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(ambigBenef.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(ambigBenef.executionResult.output?.validatedState.clarification?.prompt).toContain(
      'Which Carlos',
    );

    const unknownRes = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-unknown',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e4',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Can you help me with something?',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(unknownRes.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(unknownRes.executionResult.output?.intent).toBe('UNKNOWN');

    await moduleRef.close();
  });

  it('supports consecutive clarification turns, explicit user corrections, and conversation isolation', async () => {
    const extractMock = jest
      .fn()
      // Turn 1: Carlos tomorrow (missing professional & time)
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            beneficiary: {
              rawMention: 'Carlos',
              normalizedName: 'Carlos',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedDate: {
              rawMention: 'tomorrow',
              normalizedIsoDate: '2026-12-19',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      })
      // Turn 2: With María (still missing time, preserves Carlos + tomorrow)
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            assignedProfessional: {
              rawMention: 'María',
              normalizedName: 'María',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      })
      // Turn 3: Actually for Ana at 10 AM (explicitly corrects Carlos -> Ana, adds 10 AM)
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction({
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            beneficiary: {
              rawMention: 'Ana',
              normalizedName: 'Ana',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedTime: {
              rawMention: '10 AM',
              normalizedTime24h: '10:00',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      })
      // Separate conversation B
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: createEmptySchedulingExtractionResult('CHECK_AVAILABILITY'),
      });

    const { moduleRef, continuity } = await setup(extractMock);

    const turn1 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-multi',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-m1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos tomorrow',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(turn1.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');

    const turn2 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-multi',
      turnId: 't2',
      userMessageId: 'm2',
      executionId: 'e-m2',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'With María',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(turn2.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(turn2.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Carlos');
    expect(turn2.executionResult.output?.untrustedExtraction.rawProfessionalQuery).toBe('María');

    const turn3 = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-multi',
      turnId: 't3',
      userMessageId: 'm3',
      executionId: 'e-m3',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Actually for Ana at 10 AM',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(turn3.executionResult.output?.phase).toBe('READY_FOR_ACTION');
    expect(turn3.executionResult.output?.untrustedExtraction.rawClientQuery).toBe('Ana');
    expect(turn3.executionResult.output?.untrustedExtraction.rawProfessionalQuery).toBe('María');
    expect(turn3.executionResult.output?.untrustedExtraction.rawDateText).toBe('tomorrow');
    expect(turn3.executionResult.output?.untrustedExtraction.rawTimeText).toBe('10 AM');
    expect(turn3.executionResult.output?.validatedState.clarification).toBeNull();

    // Isolated conversation B does not inherit Ana/María
    const convB = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-other',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-b1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Check availability',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(convB.executionResult.output?.untrustedExtraction.rawClientQuery).toBeNull();
    expect(convB.executionResult.output?.intent).toBe('CHECK_AVAILABILITY');

    await moduleRef.close();
  });

  it('handles extraction provider failure and invalid facility timezone gracefully', async () => {
    const extractMock = jest
      .fn()
      .mockRejectedValueOnce(
        new SchedulingExtractionException('EXTRACTION_PROVIDER_UNAVAILABLE', 'Ollama down'),
      )
      .mockResolvedValueOnce({
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        attempts: 1,
        durationMs: 10,
        extraction: makeExtraction(),
      });

    const { moduleRef, continuity } = await setup(extractMock);

    const failRes = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-fail',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-f1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });
    expect(failRes.executionResult.output?.phase).toBe('FAILED');
    expect(failRes.executionResult.output?.error?.code).toBe('EXTRACTION_PROVIDER_UNAVAILABLE');

    const badTzRes = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-bad-tz',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-tz1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos',
        facilityTimeZone: '',
        referenceInstantIso: fixedNow,
      },
    });
    expect(badTzRes.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(badTzRes.executionResult.output?.validatedState.clarification?.field).toBe(
      'facilityTimeZone',
    );

    await moduleRef.close();
  });

  it('handles ROLE_PREFERENCE and NO_PREFERENCE without invoking name lookup or assigning an arbitrary professional (AI-OPTIONAL-PRO-02)', async () => {
    const extractMock = jest.fn<Promise<SchedulingExtractionOutcome>, []>();
    const base = makeExtraction();

    extractMock
      .mockResolvedValueOnce({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: 'Carlos Ruiz',
              normalizedName: 'Carlos Ruiz',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            professionalPreference: {
              mode: 'ROLE_PREFERENCE',
              requestedRole: 'THERAPIST',
              rawMention: 'a therapist',
              ambiguityNote: null,
            },
            requestedDate: {
              rawMention: '2026-12-22',
              normalizedIsoDate: '2026-12-22',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedTime: {
              rawMention: '10:00',
              normalizedTime24h: '10:00',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        },
        modelIdentifier: 'mock',
        promptVersion: '1',
        attempts: 1,
        durationMs: 5,
      })
      .mockResolvedValueOnce({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: 'Carlos Ruiz',
              normalizedName: 'Carlos Ruiz',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            professionalPreference: {
              mode: 'NO_PREFERENCE',
              requestedRole: null,
              rawMention: 'anyone available',
              ambiguityNote: null,
            },
            requestedDate: {
              rawMention: '2026-12-22',
              normalizedIsoDate: '2026-12-22',
              status: 'PRESENT',
              ambiguityNote: null,
            },
            requestedTime: {
              rawMention: '10:00',
              normalizedTime24h: '10:00',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        },
        modelIdentifier: 'mock',
        promptVersion: '1',
        attempts: 1,
        durationMs: 5,
      });

    const { moduleRef, continuity } = await setup(extractMock);
    const fixedNow = '2026-12-20T12:00:00.000Z';

    const roleRes = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-role-pref',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-role-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos Ruiz with a therapist on 2026-12-22 at 10:00',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });

    expect(roleRes.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(roleRes.executionResult.output?.validatedState.professionalRef).toBeNull();
    expect(roleRes.executionResult.output?.validatedState.professionalPreference).toEqual({
      mode: 'ROLE_PREFERENCE',
      requestedRole: 'THERAPIST',
    });
    expect(roleRes.executionResult.output?.validatedState.clarification?.prompt).toContain(
      'therapist',
    );

    const noPrefRes = await continuity.continueOrStartWorkflow({
      trustedAuth: receptionistAuth,
      graphId: SCHEDULING_CLARIFICATION_GRAPH_ID,
      conversationId: 'conv-no-pref',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'e-nopref-1',
      requiredPermissions: ['appointments.create'],
      turnInput: {
        currentMessage: 'Book Carlos Ruiz with anyone available on 2026-12-22 at 10:00',
        facilityTimeZone: 'America/La_Paz',
        referenceInstantIso: fixedNow,
      },
    });

    expect(noPrefRes.executionResult.output?.phase).toBe('NEEDS_CLARIFICATION');
    expect(noPrefRes.executionResult.output?.validatedState.professionalRef).toBeNull();
    expect(noPrefRes.executionResult.output?.validatedState.professionalPreference).toEqual({
      mode: 'NO_PREFERENCE',
      requestedRole: null,
    });
    expect(noPrefRes.executionResult.output?.validatedState.clarification?.prompt).toContain(
      'no professional preference',
    );

    await moduleRef.close();
  });
});
