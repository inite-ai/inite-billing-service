import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../common/services/prisma.service';
import { KeptAnswers } from './kept-answers';

/**
 * Deletes kept answers past their time. Runs whether or not keeping is
 * switched on, so switching it off still empties the table within a key's
 * lifetime. Two instances at once delete the same rows once.
 */
@Injectable()
export class McpKeptAnswersSweeper {
  private readonly logger = new Logger(McpKeptAnswersSweeper.name);
  private readonly kept: KeptAnswers;

  constructor(prisma: PrismaService) {
    this.kept = new KeptAnswers(prisma as any);
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async sweep(): Promise<void> {
    try {
      await this.kept.sweep();
    } catch (error: any) {
      this.logger.error(`Could not sweep kept answers: ${error.message}`);
    }
  }
}
