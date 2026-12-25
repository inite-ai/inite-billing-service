import { Module } from '@nestjs/common';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { ActionRegistryService } from './actions/action-registry';
import { AssistantActionsService } from './actions/assistant-actions.service';
import { AssistantActionsController } from './actions/assistant-actions.controller';
import { PrismaService } from '../common/services/prisma.service';
import { ConversationsModule } from '../conversations/conversations.module';
import { FunnelModule } from '../funnel/funnel.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { PromoCodesModule } from '../promo-codes/promo-codes.module';
import { CreditsModule } from '../credits/credits.module';
import { AdminModule } from '../admin/admin.module';
import { RagModule } from '../rag/rag.module';
import { RecommendationsModule } from '../recommendations/recommendations.module';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantBudgetService } from './assistant-budget.service';
import { AssistantBudgetSettingsService } from './assistant-budget-settings.service';
import { AssistantBudgetAdminController } from './assistant-budget-admin.controller';

@Module({
  imports: [
    ConversationsModule,
    FunnelModule,
    SubscriptionsModule,
    PromoCodesModule,
    CreditsModule,
    AdminModule,
    RagModule,
    RecommendationsModule,
    // AccessStore: the chat budget's counters and limits live in the shared store.
    AccessModule,
    AuthModule,
  ],
  controllers: [AssistantController, AssistantActionsController, AssistantBudgetAdminController],
  providers: [
    AssistantService,
    ActionRegistryService,
    AssistantActionsService,
    AssistantBudgetService,
    AssistantBudgetSettingsService,
    PrismaService,
  ],
  exports: [AssistantService],
})
export class AssistantModule {}
