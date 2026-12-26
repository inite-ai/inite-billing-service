import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../common/services/prisma.service';
import { DistributedLockService } from '../common/locks/distributed-lock.service';
import { WebhookQueue } from '../webhooks/webhook-queue';

/** How long a webhook may sit unqueued before this sweep assumes it was lost. */
const STRANDED_AFTER_MS = 2 * 60 * 1000;

/** Matches the processor's claim lease: past this, a holder is presumed dead. */
const PROCESSING_LEASE_MS = 5 * 60 * 1000;

/**
 * A `failed` event is queued again this long after its last attempt began, for
 * as long as it is younger than `FAILED_RETRY_FOR_MS`. The queue's own
 * attempts (WEBHOOK_JOB_OPTIONS) are over in half a minute; a provider whose
 * status endpoint is down for an hour outlasts them, and the provider was
 * answered 200 at intake, so it sends nothing again. Half an hour apart for
 * six hours is at most twelve more rounds per event. After that the event
 * stays failed and the operator item is what is left. The bound by age also
 * keeps the first sweep after this ships from running years of old failures.
 */
const FAILED_RETRY_AFTER_MS = 30 * 60 * 1000;
const FAILED_RETRY_FOR_MS = 6 * 60 * 60 * 1000;

/** Bounded so one sweep cannot flood the queue after a long outage. */
const BATCH = 200;

/**
 * Re-queues webhooks the queue lost or gave up on.
 *
 * Storing the event and enqueuing it are two steps, and the second one can fail
 * or evaporate: Redis restarts, the queue is flushed, a worker dies holding a
 * claim. When that happens nothing brings the event back — the provider had
 * already been answered with a 200, so there is no retry coming, and a paid
 * order's webhook sits at `received` forever.
 *
 * It also gives a `failed` event further rounds of attempts, see
 * `FAILED_RETRY_AFTER_MS`.
 *
 * This is the backstop for exactly that: rows nobody is working on, re-queued
 * through `WebhookQueue` under the same deterministic job id, so a sweep that
 * overlaps a live job collapses onto it rather than duplicating work.
 */
@Injectable()
export class WebhookRecoveryScheduler {
  private readonly logger = new Logger(WebhookRecoveryScheduler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lock: DistributedLockService,
    private readonly queue: WebhookQueue,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    // One instance per tick: several replicas re-queueing the same rows is
    // harmless (the job id dedupes) but the queries are not free.
    await this.lock.runWithLock('webhook-recovery', 60_000, () => this.requeueStranded());
  }

  private async requeueStranded(): Promise<void> {
    const now = Date.now();
    const strandedBefore = new Date(now - STRANDED_AFTER_MS);
    const leaseExpiry = new Date(now - PROCESSING_LEASE_MS);
    const failedBefore = new Date(now - FAILED_RETRY_AFTER_MS);
    const failedSince = new Date(now - FAILED_RETRY_FOR_MS);

    const stranded = await this.prisma.webhookEvent.findMany({
      where: {
        OR: [
          // Stored, never queued — or queued into a Redis that then lost it.
          { status: 'received', receivedAt: { lt: strandedBefore } },
          // Claimed by a worker that never finished. The processor knows how to
          // take these over; it just needs a job to do it from.
          { status: 'processing', processedAt: { lt: leaseExpiry } },
          { status: 'processing', processedAt: null, receivedAt: { lt: leaseExpiry } },
          // Given up on by the queue. `processedAt` is the stamp of the claim,
          // so it is when the last attempt began.
          {
            status: 'failed',
            processedAt: { lt: failedBefore },
            receivedAt: { gt: failedSince },
          },
        ],
      },
      select: { rail: true, webhookId: true, status: true },
      orderBy: { receivedAt: 'asc' },
      take: BATCH,
    });

    if (stranded.length === 0) return;

    // Each row on its own: one that cannot be queued (Redis refused this add,
    // an id the queue will not take) must not keep the rows after it from
    // being queued. It is still stranded, so the next sweep takes it up again.
    let lost = 0;
    let failed = 0;
    let notQueued = 0;
    for (const event of stranded) {
      try {
        await this.queue.enqueue(event.rail, event.webhookId);
        if (event.status === 'failed') failed++;
        else lost++;
      } catch (error: any) {
        notQueued++;
        this.logger.error(
          `Could not re-queue webhook ${event.rail}/${event.webhookId} (${event.status}): ${error?.message}`,
          error?.stack,
        );
      }
    }

    if (lost > 0) {
      this.logger.warn(
        `Re-queued ${lost} stranded webhook(s) — the queue lost them after they were stored`,
      );
    }
    if (failed > 0) {
      this.logger.warn(`Re-queued ${failed} failed webhook(s) for another round of attempts`);
    }
    if (notQueued > 0) {
      this.logger.error(
        `${notQueued} of ${stranded.length} webhook(s) could not be re-queued in this sweep; the next one tries them again`,
      );
    }
  }
}
