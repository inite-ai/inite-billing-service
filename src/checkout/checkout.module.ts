import { Module } from '@nestjs/common';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { X402Controller } from './x402.controller';
import { X402Service } from './x402.service';
import { OpenSalePolicy } from './open-sale.policy';
import { CatalogModule } from '../catalog/catalog.module';
import { PaymentOrchestratorModule } from '../payment-orchestrator/payment-orchestrator.module';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { PromoCodesModule } from '../promo-codes/promo-codes.module';
import { FunnelModule } from '../funnel/funnel.module';
import { RiskModule } from '../risk/risk.module';
import { AuthModule } from '../auth/auth.module';
import { CheckoutLinkOrJwtGuard, CheckoutLinkOrJwtOrServiceGuard } from './checkout-link.guard';

@Module({
  imports: [
    // The checkout link guards hand everything without a link to its guards.
    AuthModule,
    CatalogModule,
    PaymentOrchestratorModule,
    AffiliatesModule,
    PromoCodesModule,
    FunnelModule,
    RiskModule,
  ],
  controllers: [CheckoutController, X402Controller],
  providers: [
    CheckoutService,
    X402Service,
    OpenSalePolicy,
    CheckoutLinkOrJwtGuard,
    CheckoutLinkOrJwtOrServiceGuard,
  ],
  exports: [CheckoutService, X402Service],
})
export class CheckoutModule {}
