import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { AccessAdminController } from './access-admin.controller';
import { AccessObservationsService } from './access-observations.service';
import { AccessPolicyInterceptor } from './access-policy.interceptor';
import { AccessSettingsService } from './access-settings.service';
import { AccessStore } from './access-store';

/**
 * The declared access policy at work: one interceptor for every route, the
 * runtime setting that says what it does (observe by default), and the
 * operator's read of what it saw.
 */
@Module({
  imports: [AuthModule, DiscoveryModule],
  controllers: [AccessAdminController],
  providers: [
    AccessStore,
    AccessSettingsService,
    AccessObservationsService,
    { provide: APP_INTERCEPTOR, useClass: AccessPolicyInterceptor },
  ],
  // AccessStore: the problem filter's setting lives in the same store.
  exports: [AccessSettingsService, AccessObservationsService, AccessStore],
})
export class AccessModule {}
