import { Module } from '@nestjs/common';
import { CreditsService } from './credits.service';
import { MeteringService } from './metering.service';
import { CreditsController } from './credits.controller';
import { ServiceCreditsController } from './service-credits.controller';
import { CreditHoldsController } from './credit-holds.controller';
import { CreditHoldsService } from './credit-holds.service';
import { CreditHoldsSweeper } from './credit-holds.sweeper';
import { ServiceCallerGuard } from './service-caller.guard';
import { ServiceAuthGuard } from '../auth/guards/service-auth.guard';
import { ServiceCreditGrantsService } from './service-credit-grants.service';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { OutboxModule } from '../outbox/outbox.module';
// Provided here, not imported with ServiceApiModule: that module reaches the
// payment orchestrator through checkout, and the orchestrator imports this one.
import { ServiceTokenGuard } from '../service-api/service-token.guard';

@Module({
  imports: [NotificationsModule, OutboxModule],
  // CreditHoldsController first: its GET balance and usage must be matched
  // before CreditsController's GET :userId.
  controllers: [CreditHoldsController, CreditsController, ServiceCreditsController],
  providers: [
    CreditsService,
    MeteringService,
    ServiceCreditGrantsService,
    ServiceTokenGuard,
    ServiceAuthGuard,
    ServiceCallerGuard,
    CreditHoldsService,
    CreditHoldsSweeper,
    PrismaService,
  ],
  exports: [CreditsService, MeteringService, CreditHoldsService],
})
export class CreditsModule {}
