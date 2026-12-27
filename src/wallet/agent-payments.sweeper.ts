import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Relayer } from '../adapters/crypto/x402/relayer';
import { DistributedLockService } from '../common/locks/distributed-lock.service';
import { PrismaService } from '../common/services/prisma.service';
import { AgentPaymentChainCheck } from './agent-payment-chain-check';
import { AgentPaymentsService } from './agent-payments.service';
import { walletChainClient } from './wallet-chain';

/**
 * Compares the ledgers of agent payments with the chain every minute, the
 * way `X402SendsSweeper` does for what the relayer sends and
 * `McpX402CallsSweeper` for tool calls (see `AgentPaymentChainCheck`).
 *
 * It reads the chain and changes rows. It signs and sends nothing: the
 * relayer it reads logs through is built with no signer.
 */
@Injectable()
export class AgentPaymentsSweeper {
  private readonly logger = new Logger(AgentPaymentsSweeper.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: AgentPaymentsService,
    private readonly lock: DistributedLockService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    // One instance per tick: every update is conditional on what was read,
    // so two would be safe, and twice the calls to the node.
    await this.lock.runWithLock('agent-payments-sweep', 60_000, () => this.check());
  }

  private async check(): Promise<void> {
    try {
      const reader = new Relayer(undefined as never, await walletChainClient(this.prisma));
      const done = await new AgentPaymentChainCheck(this.prisma, {
        nonceState: (wallet, nonce) => this.payments.nonceState(wallet, nonce),
        settleLapsed: (wallet) => this.payments.settleLapsed(wallet),
        landedTransfer: (authorization) => reader.landedTransfer(authorization),
        exactUsed: (payer, nonce) => reader.exactUsed(payer, nonce),
      }).run();
      if (done.settled + done.mismatched > 0) {
        this.logger.warn(
          `Agent payments compared with the chain: ${done.settled} brought to an end, ` +
            `${done.verified} agree, ${done.mismatched} handed to an operator`,
        );
      }
    } catch (error: any) {
      this.logger.error(`Could not compare agent payments with the chain: ${error?.message}`);
    }
  }
}
