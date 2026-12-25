import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SecurityEventsSettingsService } from './security-events-settings.service';
import { SecurityEventsStore } from './security-events.store';

const DAY_MS = 86_400_000;

/**
 * Removes security events past their retention, once a day. Two instances at
 * once remove the same old rows once. A pass that cannot read the settings
 * removes nothing: it never falls back to a shorter period than the one set.
 */
@Injectable()
export class SecurityEventsRetention {
  private readonly logger = new Logger(SecurityEventsRetention.name);

  constructor(
    private readonly store: SecurityEventsStore,
    private readonly settings: SecurityEventsSettingsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async run(now: Date = new Date()): Promise<{ change: number; volume: number } | null> {
    try {
      const settings = await this.settings.current();
      const removed = await this.store.prune({
        change: new Date(now.getTime() - settings.retentionDays * DAY_MS),
        volume: new Date(now.getTime() - settings.volumeRetentionDays * DAY_MS),
      });
      if (removed.change + removed.volume > 0) {
        this.logger.log(`security events past retention removed: ${JSON.stringify(removed)}`);
      }
      return removed;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message.split('\n')[0] : 'unknown';
      this.logger.warn(`security event retention pass failed: ${message}`);
      return null;
    }
  }
}
