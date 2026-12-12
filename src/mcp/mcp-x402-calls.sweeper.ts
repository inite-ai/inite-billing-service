import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Settlements } from '../adapters/crypto/x402/settlements';
import { PrismaService } from '../common/services/prisma.service';
import { UPSTREAM_TIMEOUT_MS } from './mcp-proxy.service';

/**
 * How long a claim may sit unfinished before it is looked at: longer than a
 * call and the wait for its transaction together, so a call still running is
 * never touched.
 */
export const STALE_CLAIM_MS = 6 * UPSTREAM_TIMEOUT_MS;

/**
 * Finishes the x402 payments of tool calls that the gateway left half-done:
 * its process died between the claim and the settlement, the RPC did not
 * answer after the transaction went out, or the transaction took longer than
 * the gateway waits. Without this such a claim stays as it fell: a key that
 * says "in progress" for ever, or a payment that reached the chain and is
 * recorded as failed.
 *
 * Reads the chain and changes rows; sends nothing. Two instances at once do
 * the same reads and the row updates are conditional on the status they saw.
 */
@Injectable()
export class McpX402CallsSweeper {
  private readonly logger = new Logger(McpX402CallsSweeper.name);
  private readonly settlements: Settlements;

  constructor(
    prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.settlements = new Settlements(prisma);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    if (this.config.get('MCP_X402_CALLS_ENABLED') !== 'true') return;
    try {
      const relayer = await this.settlements.relayer();
      if (!relayer) return;
      const changed = await this.settlements.reconcileCalls(relayer, STALE_CLAIM_MS);
      if (changed > 0) this.logger.log(`Reconciled ${changed} x402 call payment(s) with the chain`);
    } catch (error: any) {
      this.logger.error(`Could not reconcile x402 call payments: ${error.message}`);
    }
  }
}
