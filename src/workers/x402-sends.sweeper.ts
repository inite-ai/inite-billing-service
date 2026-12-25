import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Settlements } from '../adapters/crypto/x402/settlements';
import { DistributedLockService } from '../common/locks/distributed-lock.service';
import { PrismaService } from '../common/services/prisma.service';

/**
 * Finishes what a send through the relayer left unfinished, for everything
 * that is not a tool call: an order paid over x402 or from an INITE wallet, a
 * wallet withdrawal, a treasury payout. (`McpX402CallsSweeper` does the tool
 * calls.)
 *
 * A send is three steps: the claim becomes `sending`, the transaction goes
 * out, its hash is recorded. A process that stops in between leaves a claim
 * that says `sending`, or `failed` once another send has taken the turn from
 * it, with or without a transaction on the network. Nothing came back for
 * such a claim: a withdrawal that did reach the chain stayed "failed" to its
 * owner, and the fee of a transaction nobody recorded was missing from the
 * day's budget.
 *
 * This asks the chain. It sends nothing, a claim is marked paid only with the
 * transaction that paid it, and what the chain cannot answer goes to a person
 * as an operator item (`x402_claim_undecided`), see `Settlements.reconcileSends`.
 */
@Injectable()
export class X402SendsSweeper {
  private readonly logger = new Logger(X402SendsSweeper.name);
  private readonly settlements: Settlements;

  constructor(
    prisma: PrismaService,
    private readonly lock: DistributedLockService,
  ) {
    this.settlements = new Settlements(prisma);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    // One instance per tick. Two at once would be safe (every update is
    // conditional on the status it read) and twice the calls to the node.
    await this.lock.runWithLock('x402-sends-sweep', 60_000, () => this.reconcile());
  }

  private async reconcile(): Promise<void> {
    try {
      // Null until the rail is on and Turnkey is filled in: nothing can have been sent.
      const relayer = await this.settlements.relayer();
      if (!relayer) return;
      const done = await this.settlements.reconcileSends(relayer);
      if (done.settled + done.dead + done.undecided > 0) {
        this.logger.warn(
          `x402 sends left unfinished: ${done.settled} found paid on chain, ` +
            `${done.dead} never sent, ${done.undecided} handed to an operator`,
        );
      }
    } catch (error: any) {
      this.logger.error(`Could not reconcile x402 sends: ${error?.message}`);
    }
  }
}
