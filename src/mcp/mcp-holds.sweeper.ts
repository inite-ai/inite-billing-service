import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CreditsService } from '../credits/credits.service';
import { UPSTREAM_TIMEOUT_MS } from './mcp-proxy.service';

/**
 * How old a hold has to be before it is given back. A held call lives at
 * most as long as the upstream may take; four times that leaves room for a
 * slow settle without ever releasing a call that is still running.
 */
export const STALE_HOLD_MS = 4 * UPSTREAM_TIMEOUT_MS;

/**
 * Gives back credit holds the gateway took and never settled: its process
 * died between the hold and the answer. Without this those credits would be
 * gone from the customer's balance with no call to show for them.
 *
 * No lock across instances: releasing a hold is one transaction that deletes
 * the row it undoes, so two instances sweeping at once release each hold once.
 */
@Injectable()
export class McpHoldsSweeper {
  private readonly logger = new Logger(McpHoldsSweeper.name);

  constructor(private readonly credits: CreditsService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    try {
      await this.credits.releaseStaleHolds(STALE_HOLD_MS);
    } catch (error: any) {
      this.logger.error(`Could not sweep credit holds: ${error.message}`);
    }
  }
}
