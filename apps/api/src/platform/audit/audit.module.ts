import { Module } from '@nestjs/common';
import { SECURITY_AUDIT_EVENT_REPOSITORY_PORT } from '@kinergy-platform/core';
import { PrismaSecurityAuditEventRepository } from '@kinergy-platform/core/server';
import { IdentityModule } from '../identity';
import { LoggingModule } from '../logging';
import { PrismaModule } from '../persistence';
import { PrismaService } from '../persistence/prisma/prisma.service';
import { AUDIT_EVENT_PUBLISHER } from './audit-event-publisher.interface';
import { AUDIT_SERVICE } from './audit-service.interface';
import { CorrelationContextMiddleware } from './correlation-context';
import { LoggerAuditEventPublisher } from './logger-audit-event-publisher';
import { PlaceholderAuditService } from './placeholder-audit.service';
import { SecurityAuditHookService } from './hooks/security-audit-hook.service';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from './security-audit.service';
import { SecurityAuditController } from './security-audit.controller';

@Module({
  imports: [LoggingModule, PrismaModule, IdentityModule],
  controllers: [SecurityAuditController],
  providers: [
    PlaceholderAuditService,
    LoggerAuditEventPublisher,
    SecurityAuditHookService,
    CorrelationContextMiddleware,
    {
      provide: SECURITY_AUDIT_EVENT_REPOSITORY_PORT,
      useFactory: (prisma: PrismaService) => new PrismaSecurityAuditEventRepository(prisma),
      inject: [PrismaService],
    },
    SecurityAuditService,
    {
      provide: SECURITY_AUDIT_SERVICE,
      useExisting: SecurityAuditService,
    },
    {
      provide: AUDIT_SERVICE,
      useExisting: PlaceholderAuditService,
    },
    {
      provide: AUDIT_EVENT_PUBLISHER,
      useClass: LoggerAuditEventPublisher,
    },
  ],
  exports: [
    PlaceholderAuditService,
    LoggerAuditEventPublisher,
    SecurityAuditHookService,
    CorrelationContextMiddleware,
    SecurityAuditService,
    SECURITY_AUDIT_SERVICE,
    SECURITY_AUDIT_EVENT_REPOSITORY_PORT,
    AUDIT_SERVICE,
    AUDIT_EVENT_PUBLISHER,
  ],
})
export class AuditModule {}
