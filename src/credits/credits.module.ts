import { Module } from '@nestjs/common';
import { CreditsService } from './credits.service';
import { MeteringService } from './metering.service';
import { CreditsController } from './credits.controller';
import { ServiceCreditsController } from './service-credits.controller';
import { CreditHoldsController } from './credit-holds.controller';
import { CreditHoldsService } from './credit-holds.service';
import { CreditHoldsSweeper } from './credit-holds.sweeper';
import { ServiceCallerGuard } from './service-caller.guard';
import { AuthModule } from '../auth/auth.module';
import { ServiceCreditGrantsService } from './service-credit-grants.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { OutboxModule } from '../outbox/outbox.module';
// Provided here, not imported with ServiceApiModule: that module reaches the
// payment orchestrator through checkout, and the orchestrator imports this one.
import { ServiceTokenModule } from '../service-api/service-token.module';

@Module({
  imports: [AuthModule, ServiceTokenModule, NotificationsModule, OutboxModule],
  // CreditHoldsController first: its GET balance and usage must be matched
  // before CreditsController's GET :userId.
  controllers: [CreditHoldsController, CreditsController, ServiceCreditsController],
  providers: [
    CreditsService,
    MeteringService,
    ServiceCreditGrantsService,
    ServiceCallerGuard,
    CreditHoldsService,
    CreditHoldsSweeper,
  ],
  exports: [CreditsService, MeteringService, CreditHoldsService],
})
export class CreditsModule {}
