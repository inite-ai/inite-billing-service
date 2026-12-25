import { Module } from '@nestjs/common';
import { WebhookQueueModule } from './webhook-queue.module';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [WebhookQueueModule],
  controllers: [WebhooksController],
  providers: [WebhooksService],
  exports: [WebhooksService],
})
// The controller resolves each rail's connector via the global
// PaymentOrchestratorService (fed by the ConnectorRegistry) — no per-rail
// adapter wiring here anymore.
export class WebhooksModule {}
