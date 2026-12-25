import { Module } from '@nestjs/common';
import { CheckoutModule } from '../checkout/checkout.module';
import { WalletModule } from '../wallet/wallet.module';
import { ServiceTokenGuard } from './service-token.guard';
import { SessionLinksService } from './session-links';
import { ServiceCheckoutController } from './service-checkout.controller';

/** Billing's service API: INITE Auth service tokens with scopes, no static keys. */
@Module({
  imports: [CheckoutModule, WalletModule],
  controllers: [ServiceCheckoutController],
  providers: [ServiceTokenGuard, SessionLinksService],
  exports: [ServiceTokenGuard, SessionLinksService],
})
export class ServiceApiModule {}
