import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { ServiceCatalogController } from './service-catalog.controller';
import { CatalogService } from './catalog.service';
import { ConnectorsModule } from '../common/connectors/connectors.module';
import { PayabilityService } from '../checkout/payability.service';
import { RagModule } from '../rag/rag.module';

@Module({
  imports: [RagModule, ConnectorsModule],
  controllers: [CatalogController, ServiceCatalogController],
  providers: [CatalogService, PayabilityService],
  // PayabilityService: the admin module asks it too, and importing
  // CheckoutModule there closes a module cycle.
  exports: [CatalogService, PayabilityService],
})
export class CatalogModule {}
