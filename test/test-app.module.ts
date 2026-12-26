import { Module, OnModuleInit } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ScheduleModule } from '@nestjs/schedule';
import { DatabaseModule } from '../src/common/database/database.module';
import { RedisModule } from '../src/common/redis/redis.module';
import { LockModule } from '../src/common/locks/lock.module';
import { AnthropicModule } from '../src/common/anthropic/anthropic.module';
import { AuthModule } from '../src/auth/auth.module';
import { PaymentOrchestratorModule } from '../src/payment-orchestrator/payment-orchestrator.module';
import { AdaptersModule } from '../src/adapters/adapters.module';
import { CatalogModule } from '../src/catalog/catalog.module';
import { CheckoutModule } from '../src/checkout/checkout.module';
import { OrdersModule } from '../src/orders/orders.module';
import { SubscriptionsModule } from '../src/subscriptions/subscriptions.module';
import { EntitlementsModule } from '../src/entitlements/entitlements.module';
import { WebhooksModule } from '../src/webhooks/webhooks.module';
import { OutboxModule } from '../src/outbox/outbox.module';
import { WorkersModule } from '../src/workers/workers.module';
import { CryptoAdminModule } from '../src/crypto/crypto-admin.module';
import { WalletModule } from '../src/wallet/wallet.module';
import { AffiliatesModule } from '../src/affiliates/affiliates.module';
import { McpModule } from '../src/mcp/mcp.module';
import { ServiceApiModule } from '../src/service-api/service-api.module';
import { AdminModule } from '../src/admin/admin.module';
import { SubscriptionLifecycleModule } from '../src/subscription-lifecycle/subscription-lifecycle.module';
import { CommitmentsModule } from '../src/commitments/commitments.module';
import { AccessModule } from '../src/access/access.module';
import { SecurityEventsModule } from '../src/security-events/security-events.module';
import { MetricsModule } from '../src/metrics/metrics.module';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { bullConnectionFromUrl } from '../src/common/redis-connection';
import { MockOneAdapter } from './mocks/one-adapter.mock';
import { DEFAULT_TEST_REDIS_URL, workerBullPrefix } from './helpers/isolation';
import { PaymentOrchestratorService } from '../src/payment-orchestrator/payment-orchestrator.service';

import { CryptoAdapter } from '../src/adapters/crypto/crypto.adapter';
import { OneAdapter } from '../src/adapters/one/one.adapter';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env.test',
    }),
    // First of the modules that hold a client: closed last (database.module.ts).
    DatabaseModule,
    RedisModule,
    ScheduleModule.forRoot(),
    LockModule,
    BullModule.forRootAsync({
      // The connection the application builds (database index included), under
      // a key prefix of this jest worker: see workerBullPrefix.
      useFactory: () => ({
        connection: bullConnectionFromUrl(process.env.REDIS_URL || DEFAULT_TEST_REDIS_URL),
        prefix: workerBullPrefix(),
      }),
    }),
    AnthropicModule,
    AuthModule,
    PaymentOrchestratorModule,
    AdaptersModule,
    CatalogModule,
    CheckoutModule,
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
    McpModule,
    ServiceApiModule,
    SubscriptionLifecycleModule,
    CommitmentsModule,
    // Observe by default: every e2e suite also runs with the policy comparison on.
    AccessModule,
    // Global, as in AppModule: the admin services record their changes through it.
    SecurityEventsModule,
    MetricsModule,
  ],
  providers: [
    // As in AppModule: every e2e suite also runs with errors as problem documents.
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    MockOneAdapter,
    {
      provide: OneAdapter,
      useClass: MockOneAdapter, // Replace real ONE adapter with mock
    },
  ],
  exports: [MockOneAdapter],
})
export class TestAppModule implements OnModuleInit {
  constructor(
    private readonly orchestrator: PaymentOrchestratorService,
    private readonly mockOneAdapter: MockOneAdapter,
    private readonly cryptoAdapter: CryptoAdapter,
  ) {}

  async onModuleInit() {
    await new Promise((resolve) => setTimeout(resolve, 100));

    this.orchestrator.registerAdapter(this.mockOneAdapter);
    this.orchestrator.registerAdapter(this.cryptoAdapter);
  }
}
