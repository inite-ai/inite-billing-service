import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { BacklogService, QueueBacklog } from '../health/backlog.service';
import { metrics, registry, startProcessMetrics, stopProcessMetrics } from './metrics';
import type { GaugeSample } from './registry';

/**
 * What the scrape reads: the process-wide registry (metrics.ts), with the
 * backlog gauges answered from the counts `/health/backlog` already makes.
 * One report per scrape serves both gauges.
 */
@Injectable()
export class MetricsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private report: Promise<Record<'outbox' | 'webhooks', QueueBacklog>> | null = null;

  constructor(private readonly backlog: BacklogService) {
    metrics.backlog.from(async () => {
      const queues = await this.backlogOnce();
      return (['outbox', 'webhooks'] as const).flatMap((queue): GaugeSample[] => [
        { labels: { queue, state: 'pending' }, value: queues[queue].pending },
        { labels: { queue, state: 'failed' }, value: queues[queue].failed },
      ]);
    });
    metrics.backlogOldest.from(async () => {
      const queues = await this.backlogOnce();
      return (['outbox', 'webhooks'] as const).map((queue) => ({
        labels: { queue },
        value: queues[queue].oldestPendingSeconds ?? 0,
      }));
    });
  }

  onApplicationBootstrap(): void {
    startProcessMetrics();
  }

  onApplicationShutdown(): void {
    stopProcessMetrics();
    metrics.backlog.from(() => []);
    metrics.backlogOldest.from(() => []);
  }

  async expose(): Promise<string> {
    try {
      return await registry.expose();
    } finally {
      this.report = null;
    }
  }

  private backlogOnce() {
    this.report ??= this.backlog.report();
    return this.report;
  }
}
