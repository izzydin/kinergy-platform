import {
  InvalidSecurityAuditEventException,
  SecurityAuditEvent,
} from '../models/security-audit-event.entity';

describe('AI-10.7-03: SecurityAuditEvent Domain Entity', () => {
  it('creates an immutable SecurityAuditEvent with default UUID, UTC timestamp, and schemaVersion 1.0', () => {
    const event = SecurityAuditEvent.create({
      eventType: 'DOCUMENT_UPLOAD_COMPLETED',
      category: 'DOCUMENT_LIFECYCLE',
      actorType: 'USER',
      actorId: 'usr_123',
      actorRoles: ['Trainer'],
      tenantId: 'ten_abc',
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_456',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_789',
      sourceChannel: 'API',
      metadata: {
        fileSizeBytes: 1024,
        mimeType: 'application/pdf',
      },
    });

    expect(event.eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(event.schemaVersion).toBe('1.0');
    expect(event.timestamp).toBeInstanceOf(Date);
    expect(event.actorId).toBe('usr_123');
    expect(event.metadata).toEqual({ fileSizeBytes: 1024, mimeType: 'application/pdf' });
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.metadata)).toBe(true);
    expect(Object.isFrozen(event.actorRoles)).toBe(true);

    // Defensive copy of timestamp
    const ts = event.timestamp;
    ts.setFullYear(1999);
    expect(event.timestamp.getFullYear()).not.toBe(1999);
  });

  it('allows ANONYMOUS actor with null actorId and rejects ANONYMOUS with non-null actorId', () => {
    const anonEvent = SecurityAuditEvent.create({
      eventType: 'AUTHORIZATION_DENIED',
      category: 'AUTHORIZATION_ACCESS',
      actorType: 'ANONYMOUS',
      actorId: null,
      tenantId: null,
      resourceType: 'Endpoint',
      resourceId: '/api/v1/ai/knowledge/documents',
      outcome: 'DENIED',
      reasonCode: 'MISSING_TOKEN',
      correlationId: 'corr_anon',
      sourceChannel: 'API',
    });
    expect(anonEvent.actorId).toBeNull();

    expect(() =>
      SecurityAuditEvent.create({
        eventType: 'AUTHORIZATION_DENIED',
        category: 'AUTHORIZATION_ACCESS',
        actorType: 'ANONYMOUS',
        actorId: 'usr_spoofed',
        resourceType: 'Endpoint',
        resourceId: '/api/v1/ai/knowledge/documents',
        outcome: 'DENIED',
        reasonCode: 'MISSING_TOKEN',
        correlationId: 'corr_anon',
        sourceChannel: 'API',
      }),
    ).toThrow(InvalidSecurityAuditEventException);
  });

  it('rejects USER or ADMIN actors without actorId and rejects empty required fields', () => {
    expect(() =>
      SecurityAuditEvent.create({
        eventType: 'DOCUMENT_DELETED',
        category: 'DOCUMENT_LIFECYCLE',
        actorType: 'USER',
        actorId: '   ',
        tenantId: 'ten_abc',
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        correlationId: 'corr_1',
        sourceChannel: 'API',
      }),
    ).toThrow(InvalidSecurityAuditEventException);

    expect(() =>
      SecurityAuditEvent.create({
        eventType: 'DOCUMENT_DELETED',
        category: 'DOCUMENT_LIFECYCLE',
        actorType: 'ADMIN',
        actorId: 'admin_1',
        tenantId: 'ten_abc',
        resourceType: 'KnowledgeDocument',
        resourceId: '',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        correlationId: 'corr_1',
        sourceChannel: 'API',
      }),
    ).toThrow(InvalidSecurityAuditEventException);
  });

  it('rejects non-allowlisted or nested metadata fields on create()', () => {
    expect(() =>
      SecurityAuditEvent.create({
        eventType: 'DOCUMENT_UPLOAD_COMPLETED',
        category: 'DOCUMENT_LIFECYCLE',
        actorType: 'USER',
        actorId: 'usr_1',
        tenantId: 'ten_abc',
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        correlationId: 'corr_1',
        sourceChannel: 'API',
        metadata: { prompt: 'secret user prompt' },
      }),
    ).toThrow(InvalidSecurityAuditEventException);

    expect(() =>
      SecurityAuditEvent.create({
        eventType: 'DOCUMENT_UPLOAD_COMPLETED',
        category: 'DOCUMENT_LIFECYCLE',
        actorType: 'USER',
        actorId: 'usr_1',
        tenantId: 'ten_abc',
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        correlationId: 'corr_1',
        sourceChannel: 'API',
        metadata: { mimeType: { nested: true } },
      }),
    ).toThrow(InvalidSecurityAuditEventException);
  });

  it('preserves historical schemaVersion on reconstitute() for forward/backward compatibility', () => {
    const legacy = SecurityAuditEvent.reconstitute({
      eventId: '11111111-1111-4111-8111-111111111111',
      eventType: 'DOCUMENT_DELETED',
      schemaVersion: '0.9',
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      category: 'DOCUMENT_LIFECYCLE',
      actorType: 'ADMIN',
      actorId: 'admin_1',
      actorRoles: ['Owner'],
      tenantId: 'ten_abc',
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_legacy',
      requestId: null,
      sourceChannel: 'API',
      ipAddress: null,
      userAgent: null,
      metadata: { adminActionType: 'DELETE' },
    });

    expect(legacy.schemaVersion).toBe('0.9');
    expect(legacy.timestamp.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
