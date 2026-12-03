import * as fs from 'fs';
import * as path from 'path';
import { Logger, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import {
  InvalidSecurityAuditEventException,
  ISecurityAuditEventRepositoryPort,
  SecurityAuditEvent,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
} from '@kinergy-platform/core';
import { AuthenticationGuard } from '../../identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../identity/authorization/authorization.guard';
import { ROLES_KEY } from '../../identity/authorization/decorators/roles.decorator';
import { PERMISSIONS_KEY } from '../../identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../identity/authorization/permissions';
import { AuthenticatedUserPayload } from '../../identity/decorators/current-user.decorator';
import { LoggerSecurityEventPublisher } from '../../identity/events/logger-security-event-publisher';
import { SecurityAuditController } from '../security-audit.controller';
import { SecurityAuditService } from '../security-audit.service';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

describe('AI-10.7-08: Audit Integrity, Privacy, Access Control, & Retention', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('SecurityAuditController enforces Owner + ai.conversations.audit guards and exposes only GET routes', () => {
    const reflector = new Reflector();
    const guards = reflector.get<unknown[]>(GUARDS_METADATA, SecurityAuditController) ?? [];
    expect(guards).toContain(AuthenticationGuard);
    expect(guards).toContain(AuthorizationGuard);

    const roles = reflector.get<string[]>(ROLES_KEY, SecurityAuditController) ?? [];
    expect(roles).toContain('Owner');

    const perms = reflector.get<string[]>(PERMISSIONS_KEY, SecurityAuditController) ?? [];
    expect(perms).toContain(PERMISSIONS.AI.CONVERSATIONS_AUDIT);

    // Verify no POST, PUT, PATCH, or DELETE handlers exist on SecurityAuditController
    const proto = SecurityAuditController.prototype;
    for (const methodName of Object.getOwnPropertyNames(proto)) {
      if (methodName === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, methodName);
      if (typeof descriptor?.value !== 'function') continue;
      const httpMethod = reflector.get<RequestMethod>(METHOD_METADATA, descriptor.value);
      if (httpMethod !== undefined) {
        expect(httpMethod).toBe(RequestMethod.GET);
      }
    }
  });

  it('listEvents scopes queries strictly to authenticated tenantId and emits exactly one non-recursive meta-audit event', async () => {
    const appended: SecurityAuditEvent[] = [];
    const repo: jest.Mocked<ISecurityAuditEventRepositoryPort> = {
      append: jest.fn<Promise<SecurityAuditEvent>, [SecurityAuditEvent]>(async (ev) => {
        appended.push(ev);
        return ev;
      }),
      findById: jest.fn<Promise<SecurityAuditEvent | null>, [string, string]>(async () => null),
      query: jest.fn<Promise<SecurityAuditEventPage>, [SecurityAuditEventQuery]>(async () => ({
        items: [],
        nextCursor: null,
        hasMore: false,
      })),
    };

    const service = new SecurityAuditService(repo);
    const controller = new SecurityAuditController(service);
    const ownerUser: AuthenticatedUserPayload = {
      id: 'usr_owner_1',
      userId: 'usr_owner_1',
      email: 'owner@kinergy.local',
      status: 'ACTIVE',
      roles: ['Owner'],
      permissions: [PERMISSIONS.AI.CONVERSATIONS_AUDIT],
      tenantId: 'ten_alpha',
    };

    const res = await controller.listEvents(
      ownerUser,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'corr_1',
    );
    expect(res.items).toEqual([]);
    expect(repo.query).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'ten_alpha' }));
    expect(appended).toHaveLength(1);
    expect(appended[0]?.eventType).toBe('SECURITY_AUDIT_EVENTS_QUERIED');
  });

  it('LoggerSecurityEventPublisher redacts raw email PII from stdout logs', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const publisher = new LoggerSecurityEventPublisher();

    await publisher.publish({
      eventId: 'evt_1',
      eventType: 'LoginSucceeded',
      timestamp: new Date('2026-12-03T12:00:00.000Z'),
      userId: 'usr_1',
      email: 'sensitive.patient@example.com',
      tenantId: 'ten_1',
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const loggedMessage = String(logSpy.mock.calls[0]?.[0]);
    expect(loggedMessage).not.toContain('sensitive.patient@example.com');
    expect(loggedMessage).toContain('[REDACTED_EMAIL]');
  });

  it('rejects sensitive metadata fields and migration revokes UPDATE/DELETE from kinergy_app', () => {
    for (const forbiddenKey of [
      'prompt',
      'content',
      'response',
      'token',
      'password',
      'stackTrace',
    ]) {
      expect(() =>
        SecurityAuditEvent.create({
          eventType: 'DOCUMENT_UPLOAD_COMPLETED',
          category: 'DOCUMENT_LIFECYCLE',
          actorType: 'USER',
          actorId: 'usr_1',
          tenantId: 'ten_1',
          resourceType: 'KnowledgeDocument',
          resourceId: 'doc_1',
          outcome: 'SUCCESS',
          reasonCode: 'OK',
          correlationId: 'corr_1',
          sourceChannel: 'API',
          metadata: { [forbiddenKey]: 'sensitive' },
        }),
      ).toThrow(InvalidSecurityAuditEventException);
    }

    const migrationSql = fs.readFileSync(
      path.join(
        REPO_ROOT,
        'prisma/migrations/20261203160000_add_security_audit_events/migration.sql',
      ),
      'utf8',
    );
    expect(migrationSql).toContain(
      'REVOKE UPDATE, DELETE ON "security_audit_events" FROM kinergy_app;',
    );
  });
});
