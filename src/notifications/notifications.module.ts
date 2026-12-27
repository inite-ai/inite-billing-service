import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { NotificationsController } from './notifications.controller';
import { ResendWebhookController } from './resend-webhook.controller';
import { NotificationsService } from './notifications.service';
import { EmailService } from './email.service';
import { UserContactService } from './user-contact.service';
import { ContactCaptureInterceptor } from './contact-capture.interceptor';
import { SendingSettingsService } from './sending-settings.service';
import { SendingAdminController } from './sending-admin.controller';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [
    // AccessStore: the sending switches live in the shared store. AuthModule: the admin route's guards.
    AccessModule,
    AuthModule,
    BullModule.registerQueue({
      name: 'notifications',
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 30000,
        },
      },
    }),
  ],
  controllers: [NotificationsController, ResendWebhookController, SendingAdminController],
  providers: [
    NotificationsService,
    EmailService,
    SendingSettingsService,
    UserContactService,
    {
      provide: APP_INTERCEPTOR,
      useClass: ContactCaptureInterceptor,
    },
  ],
  exports: [
    NotificationsService,
    EmailService,
    SendingSettingsService,
    UserContactService,
    BullModule,
  ],
})
export class NotificationsModule {}
