import { Module, Global } from '@nestjs/common';
import { PaymentOrchestratorService } from './payment-orchestrator.service';
import { OutboxModule } from '../outbox/outbox.module';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { FunnelModule } from '../funnel/funnel.module';
import { CreditsModule } from '../credits/credits.module';
import { ConnectorsModule } from '../common/connectors/connectors.module';

@Global()
@Module({
  imports: [OutboxModule, ConnectorsModule, AffiliatesModule, FunnelModule, CreditsModule],
  providers: [PaymentOrchestratorService],
  exports: [PaymentOrchestratorService],
})
export class PaymentOrchestratorModule {}
