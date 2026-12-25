import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { WEBHOOKS_QUEUE, WEBHOOK_JOB_OPTIONS, WebhookQueue } from './webhook-queue';

/**
 * The `webhooks` queue, registered here and nowhere else
 * (`test/single-queue-registration.spec.ts`). The raw queue is not exported:
 * whoever queues a webhook does it through `WebhookQueue`.
 */
@Module({
  imports: [
    BullModule.registerQueue({
      name: WEBHOOKS_QUEUE,
      defaultJobOptions: WEBHOOK_JOB_OPTIONS,
    }),
  ],
  providers: [WebhookQueue],
  exports: [WebhookQueue],
})
export class WebhookQueueModule {}
