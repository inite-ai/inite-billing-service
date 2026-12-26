import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { DatabaseModule } from './common/database/database.module';
import { RedisModule } from './common/redis/redis.module';
import { LockModule } from './common/locks/lock.module';
import { ShutdownModule } from './common/shutdown/shutdown.module';
import { ProblemDetailsFilter } from './common/problem/problem.filter';
import { bullConnectionFromUrl } from './common/redis-connection';
import { AnthropicModule } from './common/anthropic/anthropic.module';
import { AuthModule } from './auth/auth.module';
import { PaymentOrchestratorModule } from './payment-orchestrator/payment-orchestrator.module';
import { AdaptersModule } from './adapters/adapters.module';
import { CatalogModule } from './catalog/catalog.module';
import { CheckoutModule } from './checkout/checkout.module';
import { InvoicingModule } from './invoicing/invoicing.module';
import { OrdersModule } from './orders/orders.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { EntitlementsModule } from './entitlements/entitlements.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { OutboxModule } from './outbox/outbox.module';
import { WorkersModule } from './workers/workers.module';
import { CryptoAdminModule } from './crypto/crypto-admin.module';
import { WalletModule } from './wallet/wallet.module';
import { AffiliatesModule } from './affiliates/affiliates.module';
import { AdminModule } from './admin/admin.module';
import { PromoCodesModule } from './promo-codes/promo-codes.module';
import { HealthModule } from './health/health.module';
import { FunnelModule } from './funnel/funnel.module';
import { ConversationsModule } from './conversations/conversations.module';
import { AssistantModule } from './assistant/assistant.module';
import { CreditsModule } from './credits/credits.module';
import { McpModule } from './mcp/mcp.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OutreachModule } from './outreach/outreach.module';
import { RagModule } from './rag/rag.module';
import { RecommendationsModule } from './recommendations/recommendations.module';
import { RiskModule } from './risk/risk.module';
import { InsightsModule } from './insights/insights.module';
import { SubscriptionLifecycleModule } from './subscription-lifecycle/subscription-lifecycle.module';
import { CommitmentsModule } from './commitments/commitments.module';
import { ServiceApiModule } from './service-api/service-api.module';
import { AccessModule } from './access/access.module';
import { ProblemModule } from './common/problem/problem.module';
import { SecurityEventsModule } from './security-events/security-events.module';
import { MetricsModule } from './metrics/metrics.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    // First of the modules that hold a client: closed last (database.module.ts).
    DatabaseModule,
    // The one Redis client: closed after everything but the database (redis.module.ts).
    RedisModule,
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60000, limit: 60 }],
    }),
    ScheduleModule.forRoot(),
    LockModule,
    ShutdownModule,
    BullModule.forRootAsync({
      useFactory: () => ({ connection: bullConnectionFromUrl(process.env.REDIS_URL) }),
    }),
    AnthropicModule,
    AuthModule,
    PaymentOrchestratorModule,
    AdaptersModule,
    CatalogModule,
    CheckoutModule,
    InvoicingModule,
    OrdersModule,
    SubscriptionsModule,
    EntitlementsModule,
    WebhooksModule,
    OutboxModule,
    WorkersModule,
    CryptoAdminModule,
    WalletModule,
    AffiliatesModule,
    AdminModule,
    PromoCodesModule,
    HealthModule,
    FunnelModule,
    ConversationsModule,
    AssistantModule,
    CreditsModule,
    McpModule,
    NotificationsModule,
    OutreachModule,
    RagModule,
    RecommendationsModule,
    RiskModule,
    InsightsModule,
    ServiceApiModule,
    SubscriptionLifecycleModule,
    CommitmentsModule,
    AccessModule,
    ProblemModule,
    SecurityEventsModule,
    MetricsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // Every error of the REST API as an RFC 9457 problem document, the old
    // members kept: src/common/problem.
    {
      provide: APP_FILTER,
      useClass: ProblemDetailsFilter,
    },
  ],
})
export class AppModule implements OnModuleInit {
  onModuleInit() {
    // Adapters are registered in main.ts after app initialization
  }
}
