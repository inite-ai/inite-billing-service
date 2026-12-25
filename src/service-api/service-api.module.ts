import { Module } from '@nestjs/common';
import { CheckoutModule } from '../checkout/checkout.module';
import { WalletModule } from '../wallet/wallet.module';
import { ServiceTokenModule } from './service-token.module';
import { SessionLinksService } from './session-links';
import { ServiceCheckoutController } from './service-checkout.controller';

/** Billing's service API: INITE Auth service tokens with scopes, no static keys. */
@Module({
  imports: [ServiceTokenModule, CheckoutModule, WalletModule],
  controllers: [ServiceCheckoutController],
  providers: [SessionLinksService],
  exports: [ServiceTokenModule, SessionLinksService],
})
export class ServiceApiModule {}
