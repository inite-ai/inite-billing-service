import { Module } from '@nestjs/common';
import { AdaptersModule } from '../adapters/adapters.module';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { WalletController } from './wallet.controller';
import { WalletService } from './wallet.service';
import { WalletAgentsService } from './wallet-agents.service';
import { AgentPaymentsService } from './agent-payments.service';
import { AgentPaymentsSweeper } from './agent-payments.sweeper';
import { AgentTokenGuard } from './agent-token.guard';
import { WalletMcpController } from './wallet-mcp.controller';
import { WalletMerchantsService } from './wallet-merchants.service';
import { PayFromWalletController } from './pay-from-wallet.controller';
import { CheckoutModule } from '../checkout/checkout.module';
import {
  AgentPaymentAddressesController,
  SelfAgentWalletController,
} from './self-agent-wallet.controller';
import { SelfAgentWalletService } from './self-agent-wallet.service';
import { SelfAgentGuard } from './self-agent.guard';
import { WalletFundController } from './wallet-fund.controller';
import { TreasuryService } from './treasury.service';
import { TreasuryAdminController } from './treasury-admin.controller';
import { KeySealBackfill } from './key-seal-backfill';
import { FundAddressLimitGuard } from './fund-address-limit.guard';

/**
 * INITE wallets: a person's own USDC on Base, held under their passkey in
 * Turnkey, and the AI agents they let pay from it (`/mcp/wallet`); and the
 * wallets of agents with their own identity, owned by their key (`/v1/agent-wallet`).
 */
@Module({
  imports: [AuthModule, AdaptersModule, CheckoutModule, AccessModule],
  controllers: [
    WalletController,
    WalletMcpController,
    PayFromWalletController,
    SelfAgentWalletController,
    AgentPaymentAddressesController,
    WalletFundController,
    TreasuryAdminController,
  ],
  providers: [
    WalletService,
    WalletAgentsService,
    AgentPaymentsService,
    AgentPaymentsSweeper,
    WalletMerchantsService,
    AgentTokenGuard,
    FundAddressLimitGuard,
    SelfAgentWalletService,
    SelfAgentGuard,
    TreasuryService,
    KeySealBackfill,
  ],
  exports: [TreasuryService, WalletMerchantsService],
})
export class WalletModule {}
