import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CreditHoldsService } from './credit-holds.service';

/**
 * Gives back holds taken through /v1/credits/holds whose TTL passed: the
 * service died between the hold and the settle. Reads also release a
 * customer's expired holds as they go; this catches the ones nobody reads.
 *
 * No lock across instances: a release is one transaction that changes the
 * row it undoes only while it is still a hold, so each is released once.
 */
@Injectable()
export class CreditHoldsSweeper {
  private readonly logger = new Logger(CreditHoldsSweeper.name);

  constructor(private readonly holds: CreditHoldsService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    try {
      await this.holds.releaseExpired();
    } catch (error: any) {
      this.logger.error(`Could not sweep expired credit holds: ${error.message}`);
    }
  }
}
