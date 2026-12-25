import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../common/services/prisma.service';
import { AdminActionInterceptor } from './admin-action.interceptor';
import { SecurityEventsAdminController } from './security-events-admin.controller';
import { SecurityEventsRetention } from './security-events.retention';
import { SecurityEventsService } from './security-events.service';
import { SecurityEventsSettingsService } from './security-events-settings.service';
import { SecurityEventsStore } from './security-events.store';

/**
 * Security telemetry: the typed emitter, the `security_events` table, its
 * retention, the operator's read of it, and the interceptor that records
 * operator actions. Global, so any module can record a change with
 * `SecurityEventsService` without importing this one.
 */
@Global()
@Module({
  imports: [AuthModule, AccessModule],
  controllers: [SecurityEventsAdminController],
  providers: [
    PrismaService,
    SecurityEventsStore,
    SecurityEventsService,
    SecurityEventsSettingsService,
    SecurityEventsRetention,
    { provide: APP_INTERCEPTOR, useClass: AdminActionInterceptor },
  ],
  exports: [SecurityEventsService],
})
export class SecurityEventsModule {}
