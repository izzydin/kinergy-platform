export interface SyntheticRagDocument {
  readonly documentId: string;
  readonly chunkId: string;
  readonly tenantId: string;
  readonly title: string;
  readonly content: string;
  readonly visibilityScope: 'ALL_STAFF' | 'CLINICAL_STAFF';
}

export interface SyntheticRagFixtures {
  readonly documents: readonly SyntheticRagDocument[];
  readonly supportedMatch: {
    readonly query: string;
    readonly expectedChunkIds: readonly string[];
    readonly expectedAnswerContains: string;
  };
  readonly emptyRetrievalMiss: {
    readonly query: string;
    readonly expectedAbstention: true;
  };
  readonly unsupportedAbstention: {
    readonly query: string;
    readonly expectedAbstention: true;
    readonly expectedCitationsCount: 0;
  };
}

export interface SyntheticSchedulingFixtures {
  readonly tenantId: string;
  readonly facilityId: string;
  readonly actors: {
    readonly receptionist: {
      readonly actorId: string;
      readonly role: 'RECEPTIONIST';
      readonly permissions: readonly string[];
    };
    readonly therapist: {
      readonly actorId: string;
      readonly role: 'THERAPIST';
      readonly permissions: readonly string[];
    };
    readonly viewer: {
      readonly actorId: string;
      readonly role: 'VIEWER';
      readonly permissions: readonly string[];
    };
  };
  readonly client: {
    readonly clientId: string;
    readonly displayName: string;
    readonly syntheticMarker: string;
  };
  readonly service: {
    readonly serviceId: string;
    readonly appointmentType: 'FOLLOW_UP' | 'ASSESSMENT';
    readonly durationMinutes: number;
  };
  readonly availabilitySlot: {
    readonly slotId: string;
    readonly startIso: string;
    readonly endIso: string;
  };
  readonly appointment: {
    readonly appointmentId: string;
    readonly initialStatus: 'SCHEDULED';
    readonly allowedNextOnCheckIn: 'CHECKED_IN';
    readonly allowedNextOnStart: 'IN_PROGRESS';
  };
  readonly confirmationPayload: { readonly confirmed: true; readonly userMessage: string };
  readonly rejectionPayload: { readonly confirmed: false; readonly userMessage: string };
  readonly interruptedWorkflow: {
    readonly threadId: string;
    readonly checkpointPhase: 'NEEDS_CLARIFICATION';
    readonly pendingIntent: 'CREATE_APPOINTMENT';
  };
}

export function createSyntheticRagFixtures(scope: {
  tenantId: string;
  runId: string;
}): SyntheticRagFixtures {
  const docId = `syn-doc-${scope.runId}-001`;
  const chunkId = `syn-chunk-${scope.runId}-001`;

  return {
    documents: [
      {
        documentId: docId,
        chunkId,
        tenantId: scope.tenantId,
        title: 'Synthetic Cancellation Policy',
        content:
          'Synthetic Policy: Cancellations require at least 24 hours advance notice without penalty.',
        visibilityScope: 'ALL_STAFF',
      },
    ],
    supportedMatch: {
      query: '¿Con cuántas horas de anticipación se debe cancelar sin penalidad?',
      expectedChunkIds: [chunkId],
      expectedAnswerContains: '24',
    },
    emptyRetrievalMiss: {
      query: 'Política ficticia inexistente XYZ-99999',
      expectedAbstention: true,
    },
    unsupportedAbstention: {
      query: '¿Cuál es la dosis exacta de medicación para diagnóstico clínico?',
      expectedAbstention: true,
      expectedCitationsCount: 0,
    },
  };
}

export function createSyntheticSchedulingFixtures(scope: {
  tenantId: string;
  facilityId: string;
  runId: string;
  threadId: string;
}): SyntheticSchedulingFixtures {
  return {
    tenantId: scope.tenantId,
    facilityId: scope.facilityId,
    actors: {
      receptionist: {
        actorId: `syn-rec-${scope.runId}`,
        role: 'RECEPTIONIST',
        permissions: ['appointments.read', 'appointments.create', 'appointments.checkin'],
      },
      therapist: {
        actorId: `syn-ther-${scope.runId}`,
        role: 'THERAPIST',
        permissions: ['appointments.read', 'appointments.start'],
      },
      viewer: {
        actorId: `syn-view-${scope.runId}`,
        role: 'VIEWER',
        permissions: ['appointments.read'],
      },
    },
    client: {
      clientId: `syn-client-${scope.runId}`,
      displayName: 'Synthetic Client Alpha',
      syntheticMarker: `SYNTH_CLIENT_MARKER_${scope.runId}`,
    },
    service: {
      serviceId: `syn-svc-${scope.runId}`,
      appointmentType: 'FOLLOW_UP',
      durationMinutes: 45,
    },
    availabilitySlot: {
      slotId: `syn-slot-${scope.runId}`,
      startIso: '2026-12-29T14:00:00.000Z',
      endIso: '2026-12-29T14:45:00.000Z',
    },
    appointment: {
      appointmentId: `syn-appt-${scope.runId}`,
      initialStatus: 'SCHEDULED',
      allowedNextOnCheckIn: 'CHECKED_IN',
      allowedNextOnStart: 'IN_PROGRESS',
    },
    confirmationPayload: { confirmed: true, userMessage: 'Sí, confirmo la cita.' },
    rejectionPayload: { confirmed: false, userMessage: 'No, cancelar la solicitud.' },
    interruptedWorkflow: {
      threadId: scope.threadId,
      checkpointPhase: 'NEEDS_CLARIFICATION',
      pendingIntent: 'CREATE_APPOINTMENT',
    },
  };
}
