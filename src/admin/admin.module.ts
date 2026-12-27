import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminAffiliatesController } from './admin-affiliates.controller';
import { AdminCatalogController } from './admin-catalog.controller';
import { AdminCustomersController } from './admin-customers.controller';
import { AdminCreditsService } from './services/admin-credits.service';
import { MeteringAdminController } from './metering-admin.controller';
import { ServiceWebhookSecretController } from './service-webhook-secret.controller';
import { AdminService } from './admin.service';
import { AdminCatalogService } from './services/admin-catalog.service';
import { AdminOrdersService } from './services/admin-orders.service';
import { AdminUsersService } from './services/admin-users.service';
import { AdminAffiliatesService } from './services/admin-affiliates.service';
import { AdminProvidersService } from './services/admin-providers.service';
import { AdminStatsService } from './services/admin-stats.service';
import { AdminExportService } from './services/admin-export.service';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { PaymentOrchestratorModule } from '../payment-orchestrator/payment-orchestrator.module';
import { PromoCodesModule } from '../promo-codes/promo-codes.module';
import { FunnelModule } from '../funnel/funnel.module';
import { CreditsModule } from '../credits/credits.module';
import { UnappliedPaymentsController } from './unapplied-payments.controller';
import { ConnectorsModule } from '../common/connectors/connectors.module';
import { CatalogModule } from '../catalog/catalog.module';
import { PayablePricesController } from './payable-prices.controller';
import { OperatorItemsController } from './operator-items.controller';
import { RagModule } from '../rag/rag.module';

@Module({
  imports: [
    // ReferralLevelsService and PayabilityService, from the modules that own them.
    AffiliatesModule,
    CatalogModule,
    ConnectorsModule,
    PaymentOrchestratorModule,
    PromoCodesModule,
    FunnelModule,
    CreditsModule,
    RagModule,
  ],
  controllers: [
    AdminCatalogController,
    AdminCustomersController,
    AdminAffiliatesController,
    AdminController,
    MeteringAdminController,
    ServiceWebhookSecretController,
    UnappliedPaymentsController,
    PayablePricesController,
    OperatorItemsController,
  ],
  providers: [
    AdminService,
    AdminCatalogService,
    AdminOrdersService,
    AdminCreditsService,
    AdminUsersService,
    AdminAffiliatesService,
    AdminProvidersService,
    AdminStatsService,
    AdminExportService,
  ],
  // What the assistant's confirmed actions run: the same use cases as the admin routes.
  exports: [AdminOrdersService, AdminCreditsService],
})
export class AdminModule {}
