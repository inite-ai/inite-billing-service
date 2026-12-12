import { Module } from '@nestjs/common';
import { McpController } from './mcp.controller';
import { McpToolsService } from './mcp-tools.service';
import { PreparedCharges } from './prepared-charges';
import { McpDidController } from './mcp-did.controller';
import { McpProxyController } from './mcp-proxy.controller';
import { McpProxyService } from './mcp-proxy.service';
import { McpHoldsSweeper } from './mcp-holds.sweeper';
import { McpX402CallsSweeper } from './mcp-x402-calls.sweeper';
import { McpKeptAnswersSweeper } from './mcp-kept-answers.sweeper';
import { McpX402Calls } from './mcp-x402-calls';
import { McpServersController } from './mcp-servers.controller';
import { McpServersService } from './mcp-servers.service';
import { McpAdminController } from './mcp-admin.controller';
import { McpMetadataController } from './mcp-resource';
import { McpGatewayMetadataController } from './mcp-gateway-resource';
import { PrismaService } from '../common/services/prisma.service';
import { AuthModule } from '../auth/auth.module';
import { CreditsModule } from '../credits/credits.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { CatalogModule } from '../catalog/catalog.module';
import { CheckoutModule } from '../checkout/checkout.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

/**
 * The MCP surface over this service.
 *
 * It owns no data and no business rules: every tool is a thin call into the
 * module that already implements it, so an agent and an HTTP client get the
 * same answers, the same tenant scoping and the same ledger.
 */
@Module({
  imports: [
    AuthModule,
    CreditsModule,
    EntitlementsModule,
    CatalogModule,
    CheckoutModule,
    SubscriptionsModule,
  ],
  controllers: [
    McpController,
    McpMetadataController,
    McpGatewayMetadataController,
    McpDidController,
    McpProxyController,
    McpServersController,
    McpAdminController,
  ],
  providers: [
    McpToolsService,
    PreparedCharges,
    McpProxyService,
    McpServersService,
    McpHoldsSweeper,
    McpX402CallsSweeper,
    McpKeptAnswersSweeper,
    McpX402Calls,
    PrismaService,
  ],
  exports: [McpToolsService, McpProxyService, McpServersService],
})
export class McpModule {}
