import { Module } from '@nestjs/common';
import { CheckoutModule } from '../checkout/checkout.module';
import { PaymentOrchestratorModule } from '../payment-orchestrator/payment-orchestrator.module';
import { InvoicingService } from './invoicing.service';
import { ServiceInvoicesController } from './service-invoices.controller';
import { AdminInvoicesController } from './admin-invoices.controller';

@Module({
  imports: [CheckoutModule, PaymentOrchestratorModule],
  controllers: [ServiceInvoicesController, AdminInvoicesController],
  providers: [InvoicingService],
  exports: [InvoicingService],
})
export class InvoicingModule {}
